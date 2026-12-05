import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { makeGraph } from '../src/code-graph.js';
import { makeOverlay } from '../src/graph-query.js';
import { candidates, createOntologyPort, infer } from '../src/inference.js';
import { ONTOLOGY, ONTOLOGY_VERSION } from '../src/ontology.js';

// U13 inference (spec 8.1, 8.3, 8.6, 10.6). Fixtures only: graphs are built with makeGraph; no I/O, no clock, no model call.

const SOURCE = 'fixture';
const facts = (triples, name = 'facts') => makeGraph({ name, kind: 'fact', source: SOURCE, triples });
const fileTriples = (path, fanIn) => [
  { s: `file:${path}`, p: 'isA', o: 'File' },
  { s: `file:${path}`, p: 'fanIn', o: fanIn },
];
const justificationOf = (s, n) => `ontology ${ONTOLOGY_VERSION}: ${s} has fanIn ${n}, more than 40 (HighImpactFile)`;
const highImpact = (path, n) => ({
  s: `file:${path}`,
  p: 'isA',
  o: 'HighImpactFile',
  trust: 'evidence',
  justification: justificationOf(`file:${path}`, n),
});

describe('infer: the HighImpactFile class (U13; spec 8.2, 8.4 limit)', () => {
  it('fanIn 41 gives one HighImpactFile item with trust evidence and a justification that names the file, 41, 40 and the version', () => {
    const result = infer({ facts: facts(fileTriples('src/a.js', 41)) });
    assert.deepStrictEqual(result, [highImpact('src/a.js', 41)]);
    const [item] = result;
    assert.ok(item.justification.includes('src/a.js'));
    assert.ok(item.justification.includes('41'));
    assert.ok(item.justification.includes('40'));
    assert.ok(item.justification.includes(ONTOLOGY_VERSION));
  });

  it('fanIn 40 gives nothing (the limit is exclusive) and fanIn 0 gives nothing', () => {
    assert.deepStrictEqual(infer({ facts: facts(fileTriples('src/a.js', 40)) }), []);
    assert.deepStrictEqual(infer({ facts: facts(fileTriples('src/a.js', 0)) }), []);
  });

  it('a File with no fanIn triple gives nothing', () => {
    assert.deepStrictEqual(infer({ facts: facts([{ s: 'file:src/a.js', p: 'isA', o: 'File' }]) }), []);
  });

  it('a subject that is not a File gives nothing, even with a large fanIn value', () => {
    const triples = [
      { s: 'symbol:src/a.js#f', p: 'isA', o: 'Symbol' },
      { s: 'symbol:src/a.js#f', p: 'fanIn', o: 99 },
    ];
    assert.deepStrictEqual(infer({ facts: facts(triples) }), []);
  });

  it('a fanIn that is not a number gives nothing', () => {
    assert.deepStrictEqual(infer({ facts: facts(fileTriples('src/a.js', '41')) }), []);
  });

  it('the items are sorted by subject, and only the files over the limit appear', () => {
    const triples = [...fileTriples('src/c.js', 50), ...fileTriples('src/a.js', 41), ...fileTriples('src/b.js', 40)];
    const result = infer({ facts: facts(triples) });
    assert.deepStrictEqual(result.map((item) => item.s), ['file:src/a.js', 'file:src/c.js']);
  });

  it('two values of fanIn on one file give one item, the one with the smallest justification text (41 and 100 compare as text: "fanIn 100" sorts first)', () => {
    const triples = [{ s: 'file:src/a.js', p: 'isA', o: 'File' }, { s: 'file:src/a.js', p: 'fanIn', o: 41 }, { s: 'file:src/a.js', p: 'fanIn', o: 100 }];
    assert.deepStrictEqual(infer({ facts: facts(triples) }), [highImpact('src/a.js', 100)]);
  });

  it('every item has trust evidence and a non-empty justification; the result and its items are frozen', () => {
    const result = infer({ facts: facts([...fileTriples('src/a.js', 41), ...fileTriples('src/b.js', 42)]) });
    assert.equal(result.length, 2);
    assert.ok(Object.isFrozen(result));
    for (const item of result) {
      assert.ok(Object.isFrozen(item));
      assert.equal(item.trust, 'evidence');
      assert.ok(item.justification.length > 0);
    }
  });

  it('the same triples in reverse order give the same result, also for a graph that is not canonical', () => {
    const triples = [...fileTriples('src/a.js', 41), ...fileTriples('src/b.js', 7), ...fileTriples('src/c.js', 60)];
    const forward = infer({ facts: facts(triples) });
    assert.deepStrictEqual(infer({ facts: facts([...triples].reverse()) }), forward);
    const raw = { name: 'raw', kind: 'fact', source: SOURCE, revision: 'raw', triples: [...triples].reverse() };
    assert.deepStrictEqual(infer({ facts: raw }), forward);
  });

  it('the limit comes from the ontology axiom: with a limit of 10, fanIn 11 is a HighImpactFile and fanIn 10 is not', () => {
    const ontology = {
      ...ONTOLOGY,
      version: 'test-1',
      axioms: ONTOLOGY.axioms.map((a) => (a.type === 'EquivalentClasses'
        ? { ...a, expression: { ...a.expression, operands: ['File', { type: 'DataSomeValuesFrom', property: 'fanIn', facet: { minExclusive: 10 } }] } }
        : a)),
    };
    assert.deepStrictEqual(infer({ facts: facts(fileTriples('src/a.js', 11)), ontology }), [{
      s: 'file:src/a.js',
      p: 'isA',
      o: 'HighImpactFile',
      trust: 'evidence',
      justification: 'ontology test-1: file:src/a.js has fanIn 11, more than 10 (HighImpactFile)',
    }]);
    assert.deepStrictEqual(infer({ facts: facts(fileTriples('src/a.js', 10)), ontology }), []);
  });
});

describe('infer: input guards (U13; spec 10.6)', () => {
  const hintGraph = makeGraph({
    name: 'hint',
    kind: 'hint',
    source: 'test hints',
    triples: [{ s: 'file:src/a.js', p: 'isA', o: 'File' }, { s: 'file:src/a.js', p: 'fanIn', o: 41 }],
  });
  const evidenceGraph = makeGraph({ name: 'ev', kind: 'evidence', source: SOURCE, triples: [{ s: 'file:src/a.js', p: 'coverage', o: 80 }] });
  const plainFacts = facts(fileTriples('src/a.js', 41));

  it('a hint graph as facts throws TypeError, and the check is named for hints', () => {
    assert.throws(() => infer({ facts: hintGraph }), (e) => e instanceof TypeError && /hint/.test(e.message));
  });

  it('a hint graph as evidence throws TypeError', () => {
    assert.throws(() => infer({ facts: plainFacts, evidence: hintGraph }), TypeError);
  });

  it('a hint graph as overlay throws TypeError, both as a graph and inside an overlay', () => {
    assert.throws(() => infer({ facts: plainFacts, overlay: hintGraph }), TypeError);
    assert.throws(() => infer({ facts: plainFacts, overlay: { caseId: 'A', changes: [], graph: hintGraph } }), TypeError);
  });

  it('a fact graph whose triple carries a hint throws TypeError', () => {
    const raw = { name: 'raw', kind: 'fact', source: SOURCE, revision: 'raw', triples: [{ s: 'file:src/a.js', p: 'fanIn', o: 41, hint: true }] };
    assert.throws(() => infer({ facts: raw }), TypeError);
  });

  it('an evidence graph as facts throws TypeError, and missing facts throws TypeError', () => {
    assert.throws(() => infer({ facts: evidenceGraph }), TypeError);
    assert.throws(() => infer({}), TypeError);
  });

  it('a facts value that is not a graph throws TypeError', () => {
    assert.throws(() => infer({ facts: { kind: 'fact' } }), TypeError);
    assert.throws(() => infer({ facts: 'facts' }), TypeError);
  });

  it('evidence, overlay and caseState, when valid, are accepted and do not change the result', () => {
    const overlay = makeOverlay('A', [{ path: 'src/a.js', content: 'export const a = 2;\n' }]);
    const caseState = { caseId: 'A', eventCount: 3 };
    const base = infer({ facts: plainFacts });
    assert.deepStrictEqual(infer({ facts: plainFacts, evidence: evidenceGraph, overlay, caseState }), base);
    assert.deepStrictEqual(infer({ facts: plainFacts, overlay: overlay.graph }), base);
    assert.deepStrictEqual(infer({ facts: plainFacts, evidence: null, overlay: undefined, caseState: null }), base);
  });

  it('an overlay that is a fact graph, or a value that is not a graph, throws TypeError', () => {
    assert.throws(() => infer({ facts: plainFacts, overlay: plainFacts }), TypeError);
    assert.throws(() => infer({ facts: plainFacts, overlay: 'overlay' }), TypeError);
  });

  it('caseState that is not a plain object throws TypeError', () => {
    assert.throws(() => infer({ facts: plainFacts, caseState: [] }), TypeError);
    assert.throws(() => infer({ facts: plainFacts, caseState: 'state' }), TypeError);
  });

  it('an ontology with two equal individual names throws TypeError', () => {
    const ontology = {
      ...ONTOLOGY,
      axioms: [...ONTOLOGY.axioms.slice(0, 1), { type: 'DifferentIndividuals', individuals: ['x', 'x'] }, ONTOLOGY.axioms[2]],
    };
    assert.throws(() => infer({ facts: plainFacts, ontology }), TypeError);
  });
});

describe('createOntologyPort: the consistency check (U13; spec 8.2 row 5, 8.6, 10.6)', () => {
  const SCOPE = { forbidden: ['src/secret.js', 'src/keys.js'] };
  const body = (...files) => ({
    workItems: files.map((list, i) => ({ id: `w${i + 1}`, objective: `change ${i + 1}`, files: list, dependsOn: [], covers: [] })),
  });
  const sliceWith = (scope, triples = fileTriples('src/a.js', 3)) => ({ facts: facts(triples), scope });
  const portFor = (slices) => createOntologyPort({ sliceFor: (caseId) => slices[caseId] });
  const part = (file) => `ontology ${ONTOLOGY_VERSION}: ${file} is a ForbiddenFile and an InScopeFile, since the proposal changes it; InScopeFile and ForbiddenFile are disjoint`;

  it('createOntologyPort rejects a sliceFor that is not a function (TypeError)', () => {
    assert.throws(() => createOntologyPort({}), TypeError);
    assert.throws(() => createOntologyPort({ sliceFor: 'slice' }), TypeError);
  });

  it('createOntologyPort rejects an ontology that fails validation (TypeError)', () => {
    assert.throws(() => createOntologyPort({ ontology: { ...ONTOLOGY, version: '' }, sliceFor: () => null }), TypeError);
  });

  it('a proposed path that normalizePath rejects does not throw: it gives null when no valid forbidden path is changed', () => {
    const port = portFor({ a: sliceWith(SCOPE) });
    assert.doesNotThrow(() => port.check(body(['./src/secret.js', '/etc/x', 'a//b']), 'a'));
    assert.equal(port.check(body(['./src/secret.js', '/etc/x', 'a//b']), 'a'), null);
  });

  it('a valid forbidden path still gives its contradiction next to an invalid proposed path', () => {
    const port = portFor({ a: sliceWith(SCOPE) });
    assert.equal(port.check(body(['../escape.js', 'src/secret.js']), 'a'), part('src/secret.js'));
  });

  it('the port is frozen and check is a function', () => {
    const port = portFor({ a: sliceWith(SCOPE) });
    assert.ok(Object.isFrozen(port));
    assert.equal(typeof port.check, 'function');
  });

  it('a proposal that changes a forbidden file returns a justification that names the file, InScopeFile, ForbiddenFile and the version', () => {
    const result = portFor({ a: sliceWith(SCOPE) }).check(body(['src/secret.js']), 'a');
    assert.equal(result, part('src/secret.js'));
    assert.ok(result.includes('src/secret.js'));
    assert.ok(result.includes('InScopeFile'));
    assert.ok(result.includes('ForbiddenFile'));
    assert.ok(result.includes(ONTOLOGY_VERSION));
  });

  it('a proposal with no forbidden file returns null (a pass)', () => {
    assert.equal(portFor({ a: sliceWith(SCOPE) }).check(body(['src/a.js']), 'a'), null);
  });

  it('an empty scope returns null, a vacuous pass, even for a file that a forbidden list would name', () => {
    const port = portFor({ none: sliceWith({}), absent: sliceWith(undefined), empty: sliceWith({ forbidden: [] }) });
    assert.equal(port.check(body(['src/secret.js']), 'none'), null);
    assert.equal(port.check(body(['src/secret.js']), 'absent'), null);
    assert.equal(port.check(body(['src/secret.js']), 'empty'), null);
  });

  it('a slice that is null or undefined for the case id throws TypeError', () => {
    const port = portFor({ a: sliceWith(SCOPE), nil: null });
    assert.throws(() => port.check(body(['src/a.js']), 'missing'), TypeError);
    assert.throws(() => port.check(body(['src/a.js']), 'nil'), TypeError);
  });

  it('the same input gives the same string on two calls', () => {
    const port = portFor({ a: sliceWith(SCOPE) });
    const first = port.check(body(['src/secret.js']), 'a');
    assert.equal(typeof first, 'string');
    assert.equal(port.check(body(['src/secret.js']), 'a'), first);
  });

  it('two contradictory files are joined with a semicolon and sorted by file', () => {
    const result = portFor({ a: sliceWith(SCOPE) }).check(body(['src/secret.js'], ['src/keys.js']), 'a');
    assert.equal(result, `${part('src/keys.js')}; ${part('src/secret.js')}`);
  });

  it('a file listed in two work items is reported once', () => {
    const result = portFor({ a: sliceWith(SCOPE) }).check(body(['src/secret.js'], ['src/secret.js']), 'a');
    assert.equal(result, part('src/secret.js'));
  });

  it('reversing the work items, or the files within them, gives the same result', () => {
    const port = portFor({ a: sliceWith(SCOPE) });
    const forward = port.check(body(['src/secret.js', 'src/a.js'], ['src/keys.js']), 'a');
    assert.equal(port.check(body(['src/keys.js'], ['src/a.js', 'src/secret.js']), 'a'), forward);
    assert.equal(forward, `${part('src/keys.js')}; ${part('src/secret.js')}`);
  });

  it('check is synchronous: it returns a string or null, never a promise', () => {
    const port = portFor({ a: sliceWith(SCOPE) });
    for (const result of [port.check(body(['src/secret.js']), 'a'), port.check(body(['src/a.js']), 'a')]) {
      assert.ok(!(result instanceof Promise));
      assert.ok(result === null || typeof result === 'string');
    }
  });

  it('check does not change the body, the scope or the slice', () => {
    const slice = sliceWith({ forbidden: ['src/secret.js'] });
    const proposal = body(['src/secret.js', 'src/a.js']);
    const bodyBefore = structuredClone(proposal);
    const scopeBefore = structuredClone(slice.scope);
    const revisionBefore = slice.facts.revision;
    portFor({ a: slice }).check(proposal, 'a');
    assert.deepStrictEqual(proposal, bodyBefore);
    assert.deepStrictEqual(slice.scope, scopeBefore);
    assert.equal(slice.facts.revision, revisionBefore);
  });

  it('check reads the slice of the case it is given', () => {
    const asked = [];
    const port = createOntologyPort({
      sliceFor: (caseId) => {
        asked.push(caseId);
        return sliceWith(SCOPE);
      },
    });
    port.check(body(['src/a.js']), 'case-9');
    assert.deepStrictEqual(asked, ['case-9']);
  });

  it('check throws TypeError when the slice holds a hint graph as facts', () => {
    const hint = makeGraph({ name: 'hint', kind: 'hint', source: 'test hints', triples: [{ s: 'file:src/a.js', p: 'isA', o: 'File' }] });
    const port = portFor({ a: { facts: hint, scope: SCOPE } });
    assert.throws(() => port.check(body(['src/a.js']), 'a'), TypeError);
  });

  it('check throws TypeError for a body without workItems, and for a scope whose forbidden list is not an array', () => {
    const port = portFor({ a: sliceWith(SCOPE), b: sliceWith({ forbidden: 'src/secret.js' }) });
    assert.throws(() => port.check({}, 'a'), TypeError);
    assert.throws(() => port.check(body(['src/a.js']), 'b'), TypeError);
  });

  it('check returns null for a forbidden file when the ontology has no DisjointClasses axiom for the pair', () => {
    const ontology = { ...ONTOLOGY, axioms: ONTOLOGY.axioms.slice(1) };
    const port = createOntologyPort({ ontology, sliceFor: () => sliceWith(SCOPE) });
    assert.equal(port.check(body(['src/secret.js']), 'a'), null);
  });
});

describe('candidates: the members of the evaluated candidate classes (U13 PR B; spec 8.6 find the candidates)', () => {
  const plain = (path, n) => ({ id: path, class: 'HighImpactFile', justification: justificationOf(`file:${path}`, n) });

  it('fanIn 41 gives one candidate, with the file path as id, the class and the justification', () => {
    assert.deepStrictEqual(candidates({ facts: facts(fileTriples('src/a.js', 41)) }), [plain('src/a.js', 41)]);
  });

  it('fanIn 40, fanIn 0 and no facts give no candidates', () => {
    assert.deepStrictEqual(candidates({ facts: facts(fileTriples('src/a.js', 40)) }), []);
    assert.deepStrictEqual(candidates({ facts: facts(fileTriples('src/b.js', 0)) }), []);
    assert.deepStrictEqual(candidates({ facts: facts([]) }), []);
  });

  it('the candidates are sorted by id, and the result and its items are frozen', () => {
    const triples = [...fileTriples('src/c.js', 60), ...fileTriples('src/a.js', 41), ...fileTriples('src/b.js', 7)];
    const result = candidates({ facts: facts(triples) });
    assert.deepStrictEqual(result.map((c) => c.id), ['src/a.js', 'src/c.js']);
    assert.ok(Object.isFrozen(result));
    assert.ok(result.every((c) => Object.isFrozen(c)));
  });

  it('the same triples in reverse order give the same candidates', () => {
    const triples = [...fileTriples('src/a.js', 41), ...fileTriples('src/c.js', 60)];
    assert.deepStrictEqual(candidates({ facts: facts(triples) }), candidates({ facts: facts([...triples].reverse()) }));
  });

  it('target is optional: a non-empty string or null leaves the result unchanged; an empty string or a number throws TypeError', () => {
    const f = facts(fileTriples('src/a.js', 41));
    const base = candidates({ facts: f });
    assert.deepStrictEqual(candidates({ facts: f, target: 'refund package' }), base);
    assert.deepStrictEqual(candidates({ facts: f, target: null }), base);
    assert.throws(() => candidates({ facts: f, target: '' }), TypeError);
    assert.throws(() => candidates({ facts: f, target: 7 }), TypeError);
  });

  it('a hint graph as facts is refused, as in infer', () => {
    const hint = makeGraph({ name: 'hint', kind: 'hint', source: SOURCE, triples: fileTriples('src/a.js', 41) });
    assert.throws(() => candidates({ facts: hint }), TypeError);
  });
});

describe('candidates: only the HighImpactFile class is returned, and the id guard (U13 PR B)', () => {
  it('a second evaluated class is not a candidate: only HighImpactFile members are returned', () => {
    const LARGE = {
      type: 'EquivalentClasses',
      class: 'LargeFile',
      expression: { type: 'ObjectIntersectionOf', operands: ['File', { type: 'DataSomeValuesFrom', property: 'fanIn', facet: { minExclusive: 5 } }] },
    };
    const ontology = { ...ONTOLOGY, classes: [...ONTOLOGY.classes, 'LargeFile'], axioms: [...ONTOLOGY.axioms, LARGE] };
    const inferred = infer({ facts: facts(fileTriples('src/a.js', 41)), ontology });
    assert.ok(inferred.some((item) => item.o === 'LargeFile'));
    assert.deepStrictEqual(candidates({ facts: facts(fileTriples('src/a.js', 41)), ontology }).map((c) => c.class), ['HighImpactFile']);
  });

  it('a whitespace-only target throws TypeError', () => {
    assert.throws(() => candidates({ facts: facts(fileTriples('src/a.js', 41)), target: '   ' }), TypeError);
  });

  it('a File subject without the file: prefix throws TypeError rather than giving a wrong id', () => {
    const bare = facts([{ s: 'src/a.js', p: 'isA', o: 'File' }, { s: 'src/a.js', p: 'fanIn', o: 41 }]);
    assert.throws(() => candidates({ facts: bare }), TypeError);
  });
});
