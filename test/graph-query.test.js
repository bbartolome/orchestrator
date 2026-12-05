import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { makeGraph } from '../src/code-graph.js';
import { applyChanges, createIndex } from '../src/indexer.js';
import { GRAPH_QUERY_TOOLS, caseView, createGraphPort, integrateOverlay, makeOverlay } from '../src/graph-query.js';

// U12 graph query port (spec 8.3, 10.5). Fixture repos are built in a temp dir that each test removes; nothing else is read or written.

const SOURCE = 'fixture';
const KEYS = 'the arguments must hold exactly one key, named by the subject kind';
const SYMBOL = 'the symbol argument is not an identifier';
const FILE = 'the file argument is not a repo-relative path';
const PRECEDENT_REASON = 'change-case history is not in the code graph (U12 limit)';
const CONSTRAINT_REASON = 'task-case scope is not in the code graph (U12 limit)';

// Every file under dir as [{ path, content }], with POSIX relative paths.
function readTree(dir, rel = '') {
  return fs.readdirSync(path.join(dir, rel), { withFileTypes: true }).flatMap((entry) => {
    const childRel = rel === '' ? entry.name : `${rel}/${entry.name}`;
    if (entry.isDirectory()) return readTree(dir, childRel);
    return [{ path: childRel, content: fs.readFileSync(path.join(dir, childRel), 'utf8') }];
  });
}

// Writes the files (path -> content) into a fresh temp dir, removed after the test, and returns the fact index of that repo.
function indexOf(t, files) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'u12-q-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  for (const [rel, content] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
    fs.writeFileSync(path.join(dir, rel), content);
  }
  return applyChanges(createIndex(SOURCE), readTree(dir));
}

describe('graph query port: identifiers and overlay deletes (U12 review findings 4 and 5)', () => {
  it('a Unicode symbol the indexer declares can be located, because the argument check uses the lexer classes', () => {
    const index = applyChanges(createIndex(SOURCE), [{ path: 'src/u.js', content: 'export function café() {}' }]);
    const result = createGraphPort({ index }).query('c1', 'graph_locate', { symbol: 'café' });
    assert.equal(result.status, 'answered');
    assert.equal(result.items.length, 1);
  });

  it('an overlay that deletes a path the base does not hold is refused when the port is built, not on a query (TypeError)', () => {
    const index = applyChanges(createIndex(SOURCE), [{ path: 'src/a.js', content: 'export const a = 1;' }]);
    const overlay = makeOverlay('A', [{ path: 'src/none.js', content: null }]);
    assert.throws(() => createGraphPort({ index, overlays: new Map([['A', overlay]]) }), TypeError);
  });
});

describe('graph query port (U12)', () => {
  it('GRAPH_QUERY_TOOLS has exactly the six query names', () => {
    assert.deepStrictEqual(Object.keys(GRAPH_QUERY_TOOLS).sort(), [
      'graph_constraint', 'graph_impact', 'graph_locate', 'graph_precedent', 'graph_risk', 'graph_verify',
    ]);
    assert.ok(Object.isFrozen(GRAPH_QUERY_TOOLS));
  });

  it('Locate finds a declared symbol in each file that declares it; an unknown name is a miss', (t) => {
    const port = createGraphPort({
      index: indexOf(t, {
        'src/a.js': 'export function alpha() {}\nexport const beta = 1;\n',
        'src/b.js': 'export function alpha() {}\n',
      }),
    });
    const hit = port.query('case-1', 'graph_locate', { symbol: 'alpha' });
    assert.equal(hit.status, 'answered');
    assert.equal(hit.query, 'Locate');
    assert.deepStrictEqual(hit.items, [{ file: 'src/a.js', symbol: 'alpha' }, { file: 'src/b.js', symbol: 'alpha' }]);
    assert.deepStrictEqual(port.query('case-1', 'graph_locate', { symbol: 'beta' }).items, [{ file: 'src/a.js', symbol: 'beta' }]);
    const miss = port.query('case-1', 'graph_locate', { symbol: 'gamma' });
    assert.equal(miss.status, 'answered');
    assert.deepStrictEqual(miss.items, []);
  });

  it('Impact follows imports at any depth and never lists the subject', (t) => {
    const port = createGraphPort({
      index: indexOf(t, {
        'src/a.js': "import { b } from './b.js';\nexport const a = b;\n",
        'src/b.js': "import { c } from './c.js';\nexport const b = c;\n",
        'src/c.js': 'export const c = 1;\n',
      }),
    });
    const end = port.query('case-1', 'graph_impact', { file: 'src/c.js' });
    assert.equal(end.status, 'answered');
    assert.deepStrictEqual(end.items, ['src/a.js', 'src/b.js']);
    assert.deepStrictEqual(port.query('case-1', 'graph_impact', { file: 'src/b.js' }).items, ['src/a.js']);
    assert.deepStrictEqual(port.query('case-1', 'graph_impact', { file: 'src/a.js' }).items, []);
  });

  it('Impact terminates on a two-file cycle and does not list the subject', (t) => {
    const port = createGraphPort({
      index: indexOf(t, {
        'src/a.js': "import { b } from './b.js';\nexport const a = 1;\n",
        'src/b.js': "import { a } from './a.js';\nexport const b = 2;\n",
      }),
    });
    assert.deepStrictEqual(port.query('case-1', 'graph_impact', { file: 'src/a.js' }).items, ['src/b.js']);
    assert.deepStrictEqual(port.query('case-1', 'graph_impact', { file: 'src/b.js' }).items, ['src/a.js']);
  });

  it('Verify lists the test files that import a file, with its testCount; an untested file has 0', (t) => {
    const port = createGraphPort({
      index: indexOf(t, {
        'src/lib.js': 'export function f() { return 1; }\n',
        'src/plain.js': 'export const p = 2;\n',
        'test/lib.test.js': "import { test } from 'node:test';\nimport { f } from '../src/lib.js';\ntest('f', () => f());\n",
      }),
    });
    const tested = port.query('case-1', 'graph_verify', { file: 'src/lib.js' });
    assert.equal(tested.status, 'answered');
    assert.deepStrictEqual(tested.items, ['test/lib.test.js']);
    assert.deepStrictEqual(tested.values, { testCount: 1 });
    const untested = port.query('case-1', 'graph_verify', { file: 'src/plain.js' });
    assert.deepStrictEqual(untested.items, []);
    assert.deepStrictEqual(untested.values, { testCount: 0 });
  });

  it('Risk gives the file with fanIn and testCount from the facts; a file outside the graph is a miss', (t) => {
    const port = createGraphPort({
      index: indexOf(t, {
        'src/lib.js': 'export function f() { return 1; }\n',
        'src/app.js': "import { f } from './lib.js';\nexport const run = () => f();\n",
        'test/lib.test.js': "import { test } from 'node:test';\nimport { f } from '../src/lib.js';\ntest('f', () => f());\n",
      }),
    });
    const risk = port.query('case-1', 'graph_risk', { file: 'src/lib.js' });
    assert.equal(risk.status, 'answered');
    assert.deepStrictEqual(risk.items, ['src/lib.js']);
    assert.deepStrictEqual(risk.values, { fanIn: 2, testCount: 1 });
    const absent = port.query('case-1', 'graph_risk', { file: 'src/missing.js' });
    assert.deepStrictEqual(absent.items, []);
    assert.deepStrictEqual(absent.values, { fanIn: null, testCount: null });
  });

  it('Precedent and Constraint are not_built with the fixed reasons; a bad argument is rejected first', (t) => {
    const port = createGraphPort({ index: indexOf(t, { 'src/a.js': 'export const a = 1;\n' }) });
    assert.deepStrictEqual(port.query('case-1', 'graph_precedent', { symbol: 'a' }), {
      status: 'not_built', query: 'Precedent', reason: PRECEDENT_REASON,
    });
    assert.deepStrictEqual(port.query('case-1', 'graph_constraint', { file: 'src/a.js' }), {
      status: 'not_built', query: 'Constraint', reason: CONSTRAINT_REASON,
    });
    assert.deepStrictEqual(port.query('case-1', 'graph_precedent', { symbol: 'a-b' }), {
      status: 'rejected', query: 'Precedent', reason: SYMBOL,
    });
    assert.deepStrictEqual(port.query('case-1', 'graph_constraint', { file: '../x.js' }), {
      status: 'rejected', query: 'Constraint', reason: FILE,
    });
  });

  it('rejects a bad argument before any read, with a fixed reason that does not echo the value', (t) => {
    let reads = 0;
    const overlays = new Map();
    overlays.get = (caseId) => {
      reads++;
      return Map.prototype.get.call(overlays, caseId);
    };
    const port = createGraphPort({ index: indexOf(t, { 'src/a.js': 'export const a = 1;\n' }), overlays });
    const rejected = [
      ['graph_locate', {}, KEYS],
      ['graph_locate', { file: 'src/a.js' }, KEYS],
      ['graph_locate', { symbol: 'alpha', file: 'src/a.js' }, KEYS],
      ['graph_impact', { symbol: 'alpha' }, KEYS],
      ['graph_locate', { symbol: 'a-b' }, SYMBOL],
      ['graph_locate', { symbol: 42 }, SYMBOL],
      ['graph_impact', { file: '../x.js' }, FILE],
      ['graph_impact', { file: '/abs.js' }, FILE],
      ['graph_risk', { file: '' }, FILE],
    ];
    for (const [tool, args, reason] of rejected) {
      const result = port.query('case-1', tool, args);
      assert.deepStrictEqual(result, { status: 'rejected', query: GRAPH_QUERY_TOOLS[tool].query, reason });
      for (const value of Object.values(args)) {
        if (value !== '') assert.ok(!JSON.stringify(result).includes(String(value)));
      }
    }
    assert.equal(reads, 0);
    port.query('case-1', 'graph_locate', { symbol: 'a' });
    assert.equal(reads, 1);
  });

  it('an overlay is read only by its own case; hasFile stays on the base; integrateOverlay leaves the original index unchanged', (t) => {
    const index = indexOf(t, { 'src/a.js': 'export const a = 1;\n' });
    const overlayA = makeOverlay('A', [{ path: 'src/new.js', content: 'export function fresh() {}\n' }]);
    const port = createGraphPort({ index, overlays: new Map([['A', overlayA]]) });
    assert.deepStrictEqual(port.query('A', 'graph_locate', { symbol: 'fresh' }).items, [{ file: 'src/new.js', symbol: 'fresh' }]);
    assert.deepStrictEqual(port.query('B', 'graph_locate', { symbol: 'fresh' }).items, []);
    assert.equal(port.hasFile('src/new.js'), false);
    assert.equal(port.hasFile('src/a.js'), true);

    const before = index.graph.revision;
    const integrated = integrateOverlay(index, overlayA);
    assert.notEqual(integrated.graph.revision, before);
    assert.deepStrictEqual(createGraphPort({ index: integrated }).query('B', 'graph_locate', { symbol: 'fresh' }).items, [
      { file: 'src/new.js', symbol: 'fresh' },
    ]);
    assert.equal(index.graph.revision, before);
    assert.deepStrictEqual(createGraphPort({ index }).query('A', 'graph_locate', { symbol: 'fresh' }).items, []);
  });

  it('a deletion overlay hides the file from its case only, and caseView without an overlay is the base', (t) => {
    const index = indexOf(t, { 'src/a.js': 'export function gone() {}\n', 'src/b.js': 'export const b = 1;\n' });
    const overlay = makeOverlay('D', [{ path: 'src/a.js', content: null }]);
    assert.deepStrictEqual(overlay.graph.triples, [{ s: 'file:src/a.js', p: 'changed', o: 'deleted' }]);
    assert.equal(caseView(index, undefined), index.graph);
    assert.equal(caseView(index, null), index.graph);
    const port = createGraphPort({ index, overlays: new Map([['D', overlay]]) });
    const result = port.query('D', 'graph_locate', { symbol: 'gone' });
    assert.deepStrictEqual(result.items, []);
    assert.equal(result.provenance.overlay.name, 'overlay:D');
    assert.deepStrictEqual(port.query('E', 'graph_locate', { symbol: 'gone' }).items, [{ file: 'src/a.js', symbol: 'gone' }]);
    assert.equal(port.hasFile('src/a.js'), true);
  });

  it('makeOverlay rejects an empty case id, a duplicate path, a bad content and a bad path', () => {
    assert.throws(() => makeOverlay('', []), TypeError);
    assert.throws(() => makeOverlay('A', [{ path: 'src/x.js', content: 'a' }, { path: 'src/x.js', content: 'b' }]), TypeError);
    assert.throws(() => makeOverlay('A', [{ path: 'src/x.js', content: 3 }]), TypeError);
    assert.throws(() => makeOverlay('A', [{ path: '../x.js', content: 'a' }]), TypeError);
    const overlay = makeOverlay('A', [{ path: 'src/x.js', content: 'a' }]);
    assert.equal(overlay.graph.kind, 'overlay');
    assert.deepStrictEqual(overlay.graph.triples, [{ s: 'file:src/x.js', p: 'changed', o: 'written' }]);
  });

  it('an answered result carries the base and overlay provenance', (t) => {
    const index = indexOf(t, { 'src/a.js': 'export const alpha = 1;\n' });
    const overlayA = makeOverlay('A', [{ path: 'src/new.js', content: 'export const fresh = 2;\n' }]);
    const port = createGraphPort({ index, overlays: new Map([['A', overlayA]]) });
    const withOverlay = port.query('A', 'graph_locate', { symbol: 'fresh' });
    assert.deepStrictEqual(withOverlay.provenance, {
      base: { source: SOURCE, revision: index.graph.revision },
      overlay: { name: 'overlay:A', revision: overlayA.graph.revision },
      view: caseView(index, overlayA).revision,
    });
    const baseOnly = port.query('B', 'graph_locate', { symbol: 'alpha' });
    assert.equal(baseOnly.status, 'answered');
    assert.deepStrictEqual(baseOnly.provenance, {
      base: { source: SOURCE, revision: index.graph.revision },
      overlay: null,
      view: index.graph.revision,
    });
  });

  it('the port takes no hint graph: a hinted symbol is still a miss and no result carries a hint', (t) => {
    const index = indexOf(t, { 'src/a.js': 'export const a = 1;\n' });
    const hint = makeGraph({
      name: 'hint',
      kind: 'hint',
      source: 'test hints',
      triples: [{ s: 'file:src/a.js', p: 'declares', o: 'symbol:src/a.js#Secret' }],
    });
    const port = createGraphPort({ index, overlays: new Map(), hint });
    const result = port.query('case-1', 'graph_locate', { symbol: 'Secret' });
    assert.equal(result.status, 'answered');
    assert.deepStrictEqual(result.items, []);
    assert.ok(!JSON.stringify(result).includes('Secret'));
    assert.ok(!JSON.stringify(result).includes('hint'));
  });

  it('createGraphPort rejects a non-fact index, and query rejects an unknown tool', (t) => {
    const hintIndex = {
      source: SOURCE,
      files: new Map(),
      graph: makeGraph({ name: 'hint', kind: 'hint', source: 'test hints', triples: [] }),
    };
    assert.throws(() => createGraphPort({ index: hintIndex }), TypeError);
    const port = createGraphPort({ index: indexOf(t, { 'src/a.js': 'export const a = 1;\n' }) });
    assert.throws(() => port.query('case-1', 'graph_unknown', { symbol: 'a' }), TypeError);
  });

  it('hasFile is true for a base file, false for a missing file, and false for a rejected path without throwing', (t) => {
    const port = createGraphPort({ index: indexOf(t, { 'src/a.js': 'export const a = 1;\n' }) });
    assert.equal(port.hasFile('src/a.js'), true);
    assert.equal(port.hasFile('src/missing.js'), false);
    assert.equal(port.hasFile('../x.js'), false);
  });
});
