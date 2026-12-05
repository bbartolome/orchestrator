import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { applyChanges, createIndex, indexFiles, isIdentifierName, normalizePath } from '../src/indexer.js';

// U12 indexer (spec 8.2, 8.3, 10.5). Fixture repos are built in a temp dir that each test removes; nothing else is read or written.

const SOURCE = 'fixture';

// Every file under dir as [{ path, content }], with POSIX relative paths.
function readTree(dir, rel = '') {
  return fs.readdirSync(path.join(dir, rel), { withFileTypes: true }).flatMap((entry) => {
    const childRel = rel === '' ? entry.name : `${rel}/${entry.name}`;
    if (entry.isDirectory()) return readTree(dir, childRel);
    return [{ path: childRel, content: fs.readFileSync(path.join(dir, childRel), 'utf8') }];
  });
}

// Writes files (path -> content) into a fresh temp dir, removed after the test, and returns them as [{ path, content }].
function fixture(t, files) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'u12-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  for (const [rel, content] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
    fs.writeFileSync(path.join(dir, rel), content);
  }
  return readTree(dir);
}

const REPO = {
  'src/lib.js': [
    '// comment with function hidden() {}',
    'export function f() { return 1; }',
    "function g() { return 'function ghost() {}'; }",
    'export { g as h };',
    'const k = 1;',
    'export default class D {}',
    '',
  ].join('\n'),
  'src/app.js': "import { f } from './lib';\nimport fs from 'node:fs';\nexport const run = () => f();\n",
  'src/lonely.js': 'export function solo() {}\n',
  'test/lib.test.js': "import { test } from 'node:test';\nimport { f, h } from '../src/lib.js';\ntest('f', () => f());\n",
  'README.md': '# readme\n',
  'data.json': '{ "function": 1 }\n',
};

// True when the graph holds the triple s p o.
const has = (graph, s, p, o) => graph.triples.some((t) => t.s === s && t.p === p && t.o === o);
// The sorted objects of the triples with subject s and predicate p.
const objects = (graph, s, p) => graph.triples.filter((t) => t.s === s && t.p === p).map((t) => t.o).sort();
// The graph of a set of in-memory files.
const graphOf = (files) => indexFiles(files, { source: SOURCE });
// The files of an index state as [{ path, content }].
const filesOf = (index) => [...index.files].map(([p, content]) => ({ path: p, content }));

describe('indexFiles revision (U12)', () => {
  it('gives the same revision for the same files in two orders, and the same again when run twice', (t) => {
    const files = fixture(t, REPO);
    const first = graphOf(files).revision;
    assert.equal(graphOf([...files].reverse()).revision, first);
    assert.equal(graphOf(files).revision, first);
  });
});

describe('declarations and exports (U12)', () => {
  it('declares f, g, k and D, exports f, g and D, and maps h to the symbol of g', (t) => {
    const graph = graphOf(fixture(t, REPO));
    const file = 'file:src/lib.js';
    const sym = (name) => `symbol:src/lib.js#${name}`;
    assert.deepEqual(objects(graph, file, 'declares'), [sym('D'), sym('f'), sym('g'), sym('k')].sort());
    for (const name of ['f', 'g', 'D']) {
      assert.ok(has(graph, file, 'exports', sym(name)), `exports ${name}`);
      assert.ok(has(graph, sym(name), 'isA', 'Symbol'), `isA Symbol ${name}`);
    }
    assert.equal(has(graph, file, 'exports', sym('k')), false);
    assert.ok(has(graph, file, 'exports', sym('g')), 'export { g as h } exports the symbol of g');
    assert.equal(graph.triples.some((t2) => t2.o === sym('h') || t2.s === sym('h')), false, 'no symbol named h');
  });

  it('does not declare a name that appears only in a comment or a string literal', (t) => {
    const content = [
      '// function ghost() {}',
      '/* class Phantom {} */',
      "const note = 'const phantom = 1';",
      'export const msg = `let spectre = 2`;',
    ].join('\n');
    const graph = graphOf(fixture(t, { 'src/strings.js': content }));
    assert.deepEqual(objects(graph, 'file:src/strings.js', 'declares'), [
      'symbol:src/strings.js#msg',
      'symbol:src/strings.js#note',
    ]);
  });

  it('declares every name of a const list, and a named function expression declares nothing', () => {
    const graph = graphOf([
      { path: 'src/a.js', content: 'const a = 1, b = [x, y], c = 3;\nexport const d = 4, e = 5;\nconst q = function inner() {};\n' },
    ]);
    assert.deepEqual(objects(graph, 'file:src/a.js', 'declares'), [
      'symbol:src/a.js#a',
      'symbol:src/a.js#b',
      'symbol:src/a.js#c',
      'symbol:src/a.js#d',
      'symbol:src/a.js#e',
      'symbol:src/a.js#q',
    ]);
    assert.ok(has(graph, 'file:src/a.js', 'exports', 'symbol:src/a.js#d'));
    assert.ok(has(graph, 'file:src/a.js', 'exports', 'symbol:src/a.js#e'));
  });
});

describe('import resolution (U12)', () => {
  it('resolves ./lib to lib.js when it exists, and to lib/index.js when only that exists', () => {
    const importer = { path: 'src/a.js', content: "import { x } from './lib';\n" };
    const withFile = graphOf([importer, { path: 'src/lib.js', content: 'export const x = 1;\n' }]);
    assert.ok(has(withFile, 'file:src/a.js', 'imports', 'file:src/lib.js'));
    const withIndex = graphOf([importer, { path: 'src/lib/index.js', content: 'export const x = 1;\n' }]);
    assert.ok(has(withIndex, 'file:src/a.js', 'imports', 'file:src/lib/index.js'));
  });

  it('gives importsExternal for node:test and for a bare name, and no imports link for them', (t) => {
    const graph = graphOf(fixture(t, REPO));
    assert.ok(has(graph, 'file:test/lib.test.js', 'importsExternal', 'node:test'));
    assert.ok(has(graph, 'file:src/app.js', 'importsExternal', 'node:fs'));
    assert.deepEqual(objects(graph, 'file:test/lib.test.js', 'imports'), ['file:src/lib.js']);
    assert.deepEqual(objects(graph, 'file:src/app.js', 'imports'), ['file:src/lib.js']);
  });

  it('gives importsUnresolved for a relative import that matches no file', () => {
    const graph = graphOf([{ path: 'src/a.js', content: "import './missing';\n" }]);
    assert.ok(has(graph, 'file:src/a.js', 'importsUnresolved', './missing'));
    assert.deepEqual(objects(graph, 'file:src/a.js', 'imports'), []);
  });
});

describe('counts (U12)', () => {
  it('writes fanIn and testCount for every file, 0 included, and a symbol testCount, 0 included', (t) => {
    const graph = graphOf(fixture(t, REPO));
    assert.ok(has(graph, 'file:src/lonely.js', 'fanIn', 0));
    assert.ok(has(graph, 'file:src/lonely.js', 'testCount', 0));
    assert.ok(has(graph, 'symbol:src/lonely.js#solo', 'testCount', 0));
    assert.ok(has(graph, 'file:README.md', 'fanIn', 0));
    assert.ok(has(graph, 'file:README.md', 'testCount', 0));
    assert.ok(has(graph, 'file:src/app.js', 'fanIn', 0));
    // lib.js is imported by app.js and by the test file, so two other files.
    assert.ok(has(graph, 'file:src/lib.js', 'fanIn', 2));
    assert.ok(has(graph, 'symbol:src/app.js#run', 'testCount', 0));
  });
});

describe('test files (U12)', () => {
  it('a file that imports node:test is a TestFile whose tests link reaches the file it imports, which has testCount 1', (t) => {
    const graph = graphOf(fixture(t, REPO));
    assert.ok(has(graph, 'file:test/lib.test.js', 'isA', 'TestFile'));
    assert.ok(has(graph, 'file:test/lib.test.js', 'tests', 'file:src/lib.js'));
    assert.ok(has(graph, 'file:src/lib.js', 'testCount', 1));
    assert.ok(has(graph, 'symbol:src/lib.js#f', 'testCount', 1), 'f is named in the test file');
    assert.ok(has(graph, 'symbol:src/lib.js#k', 'testCount', 0), 'k is not named in the test file');
    assert.equal(has(graph, 'file:src/app.js', 'isA', 'TestFile'), false);
  });
});

describe('non-JavaScript files (U12)', () => {
  it('a README and a JSON file are File only: no declares or imports facts, and fanIn 0', (t) => {
    const graph = graphOf(fixture(t, REPO));
    for (const file of ['file:README.md', 'file:data.json']) {
      assert.ok(has(graph, file, 'isA', 'File'), `${file} isA File`);
      assert.ok(has(graph, file, 'fanIn', 0), `${file} fanIn 0`);
      assert.equal(graph.triples.some((t2) => t2.s === file && ['declares', 'imports', 'importsExternal', 'importsUnresolved', 'exports'].includes(t2.p)), false, file);
    }
  });
});

describe('applyChanges (U12)', () => {
  const BASE = [
    { path: 'src/a.js', content: 'export const a = 1;\n' },
    { path: 'src/b.js', content: "import { a } from './a';\n" },
  ];
  const based = () => applyChanges(createIndex(SOURCE), BASE);

  it('modifying a file gives the revision of indexFiles over the final set', () => {
    const edited = { path: 'src/a.js', content: 'export const a = 2;\nexport function z() {}\n' };
    const next = applyChanges(based(), [edited]);
    assert.equal(next.graph.revision, graphOf([edited, BASE[1]]).revision);
    assert.notEqual(next.graph.revision, based().graph.revision);
  });

  it('a content edit that changes no fact keeps the revision (the graph holds facts, not text)', () => {
    const next = applyChanges(based(), [{ path: 'src/a.js', content: 'export const a = 2;\n' }]);
    assert.equal(next.graph.revision, based().graph.revision);
  });

  it('deleting a file gives the revision of indexFiles over the final set', () => {
    const next = applyChanges(based(), [{ path: 'src/b.js', content: null }]);
    assert.equal(next.graph.revision, graphOf([BASE[0]]).revision);
  });

  it('adding a file gives the revision of indexFiles over the final set', () => {
    const next = applyChanges(based(), [{ path: 'src/c.js', content: "import './a.js';\n" }]);
    assert.equal(next.graph.revision, graphOf([...BASE, { path: 'src/c.js', content: "import './a.js';\n" }]).revision);
  });

  it('a sequence of three changes gives the revision of indexFiles over the final set at each step', () => {
    let index = based();
    index = applyChanges(index, [{ path: 'src/a.js', content: 'export const a = 2;\nexport function z() {}\n' }]);
    assert.equal(index.graph.revision, graphOf(filesOf(index)).revision);
    index = applyChanges(index, [{ path: 'src/b.js', content: null }]);
    assert.equal(index.graph.revision, graphOf(filesOf(index)).revision);
    index = applyChanges(index, [{ path: 'src/c.js', content: "import { z } from './a';\n" }]);
    assert.equal(index.graph.revision, graphOf([
      { path: 'src/a.js', content: 'export const a = 2;\nexport function z() {}\n' },
      { path: 'src/c.js', content: "import { z } from './a';\n" },
    ]).revision);
  });

  it('does not mutate the old index: its graph revision and file count are unchanged', () => {
    const old = based();
    const revision = old.graph.revision;
    const size = old.files.size;
    const next = applyChanges(old, [{ path: 'src/a.js', content: 'export const a = 9;\n' }, { path: 'src/d.js', content: '' }]);
    assert.equal(old.graph.revision, revision);
    assert.equal(old.files.size, size);
    assert.equal(old.files.get('src/a.js'), 'export const a = 1;\n');
    assert.notEqual(next.graph.revision, revision);
    assert.equal(next.files.size, size + 1);
  });

  it('rejects deleting an absent path, and duplicate paths in one batch, with TypeError', () => {
    assert.throws(() => applyChanges(based(), [{ path: 'src/none.js', content: null }]), TypeError);
    assert.throws(() => applyChanges(based(), [
      { path: 'src/a.js', content: 'x' },
      { path: 'src/a.js', content: 'y' },
    ]), TypeError);
  });
});

describe('normalizePath and indexFiles input (U12)', () => {
  it('rejects bad paths with TypeError and accepts a repo-relative POSIX path', () => {
    for (const bad of ['', '/a.js', '../a.js', 'a\\b.js', 'a//b.js', 'a/', './a.js', 'a/../b.js', 'a/./b.js', null]) {
      assert.throws(() => normalizePath(bad), TypeError, String(bad));
    }
    assert.equal(normalizePath('src/a.js'), 'src/a.js');
  });

  it('rejects duplicate paths in indexFiles with TypeError', () => {
    assert.throws(() => indexFiles([
      { path: 'src/a.js', content: '' },
      { path: 'src/a.js', content: 'x' },
    ], { source: SOURCE }), TypeError);
  });

  it('createIndex gives a frozen state with no files and an empty fact graph', () => {
    const index = createIndex(SOURCE);
    assert.ok(Object.isFrozen(index));
    assert.equal(index.files.size, 0);
    assert.equal(index.graph.revision, graphOf([]).revision);
    assert.equal(index.graph.triples.length, 0);
  });
});

describe('identifier names share the lexer classes (U12 review finding 4)', () => {
  it('isIdentifierName accepts a Unicode name and rejects a digit first, an empty string, and a hyphen', () => {
    assert.equal(isIdentifierName('café'), true);
    assert.equal(isIdentifierName('_x$1'), true);
    assert.equal(isIdentifierName('1x'), false);
    assert.equal(isIdentifierName(''), false);
    assert.equal(isIdentifierName('a-b'), false);
  });
});

describe('no model, no network in the indexer (U12)', () => {
  it('every import in src/indexer.js, src/code-graph.js and src/graph-query.js is a ./ path or a node: built-in', () => {
    const IMPORT = /^import\s[^;]*?\bfrom\s*['"]([^'"]+)['"]|^import\s*['"]([^'"]+)['"]/gm;
    for (const file of ['../src/indexer.js', '../src/code-graph.js', '../src/graph-query.js']) {
      const text = fs.readFileSync(new URL(file, import.meta.url), 'utf8');
      const specs = [...text.matchAll(IMPORT)].map((m) => m[1] ?? m[2]);
      assert.ok(specs.length > 0, `${file} has imports`);
      for (const spec of specs) {
        assert.ok(spec.startsWith('./') || spec.startsWith('node:'), `${file}: ${spec}`);
      }
    }
  });
});
