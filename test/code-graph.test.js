import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { GRAPH_KINDS, canonicalTriples, graphRevision, isHintGraph, makeGraph } from '../src/code-graph.js';

// U12 graph core (spec 8.2, 8.3, 10.5). Pure: checked here with no I/O, no clock, no model call.

describe('canonicalTriples (U12)', () => {
  it('sorts by [s, p, o] and removes exact duplicates', () => {
    const input = [
      { s: 'b', p: 'x', o: '1' },
      { s: 'a', p: 'y', o: 2 },
      { s: 'a', p: 'x', o: 'z' },
      { s: 'a', p: 'y', o: 2 },
    ];
    assert.deepEqual(canonicalTriples(input), [
      { s: 'a', p: 'x', o: 'z' },
      { s: 'a', p: 'y', o: 2 },
      { s: 'b', p: 'x', o: '1' },
    ]);
  });

  it('does not mutate its input', () => {
    const input = [
      { s: 'b', p: 'x', o: 1 },
      { s: 'a', p: 'x', o: 1 },
      { s: 'a', p: 'x', o: 1 },
    ];
    const before = JSON.stringify(input);
    const out = canonicalTriples(input);
    assert.equal(JSON.stringify(input), before);
    assert.notEqual(out, input);
    assert.equal(out.length, 2);
  });

  it('keeps the hint flag: a hint triple is not a duplicate of the same triple without it', () => {
    const out = canonicalTriples([
      { s: 'a', p: 'x', o: 1 },
      { s: 'a', p: 'x', o: 1, hint: true },
      { s: 'a', p: 'x', o: 1, hint: true },
    ]);
    assert.deepEqual(out, [
      { s: 'a', p: 'x', o: 1, hint: true },
      { s: 'a', p: 'x', o: 1 },
    ]);
  });

  it('throws TypeError for an empty s or p, a non-finite number o, or a non-triple', () => {
    const bad = [
      { s: '', p: 'x', o: 1 },
      { s: 'a', p: '', o: 1 },
      { s: 'a', p: 'x', o: NaN },
      { s: 'a', p: 'x', o: Infinity },
      { s: 'a', p: 'x', o: true },
      null,
    ];
    for (const triple of bad) {
      assert.throws(() => canonicalTriples([triple]), TypeError);
    }
  });
});

describe('makeGraph (U12)', () => {
  const base = { name: 'g', source: 'fixture' };

  it('throws TypeError for a bad triple and for an unknown kind', () => {
    for (const triple of [{ s: '', p: 'x', o: 1 }, { s: 'a', p: '', o: 1 }, { s: 'a', p: 'x', o: NaN }]) {
      assert.throws(() => makeGraph({ ...base, kind: 'fact', triples: [triple] }), TypeError);
    }
    assert.throws(() => makeGraph({ ...base, kind: 'nope' }), TypeError);
  });

  it('throws TypeError for a source that starts with "/" or contains "/Users/" or "/home/", and for an empty name', () => {
    for (const source of ['/abs/path', 'repo/Users/x', 'repo/home/y', '']) {
      assert.throws(() => makeGraph({ ...base, kind: 'fact', source }), TypeError, source);
    }
    assert.throws(() => makeGraph({ ...base, name: '', kind: 'fact' }), TypeError);
  });

  it('kind hint: every stored triple has hint: true, and the input array is unchanged', () => {
    const input = [{ s: 'a', p: 'x', o: 1 }];
    const before = JSON.stringify(input);
    const graph = makeGraph({ ...base, kind: 'hint', triples: input });
    assert.equal(JSON.stringify(input), before);
    assert.deepEqual(graph.triples, [{ s: 'a', p: 'x', o: 1, hint: true }]);
    assert.ok(graph.triples.every((t) => t.hint === true));
  });

  it('kind fact: no stored triple carries a hint key, and the input is unchanged', () => {
    const input = [{ s: 'a', p: 'x', o: 1, hint: true }];
    const graph = makeGraph({ ...base, kind: 'fact', triples: input });
    assert.equal(input[0].hint, true);
    for (const triple of graph.triples) assert.equal(Object.hasOwn(triple, 'hint'), false);
  });

  it('returns a frozen graph whose revision is graphRevision of its triples, in canonical order', () => {
    const graph = makeGraph({ ...base, kind: 'fact', triples: [{ s: 'b', p: 'x', o: 1 }, { s: 'a', p: 'x', o: 1 }] });
    assert.ok(Object.isFrozen(graph));
    assert.ok(Object.isFrozen(graph.triples));
    assert.equal(graph.revision, graphRevision(graph.triples));
    assert.deepEqual(graph.triples.map((t) => t.s), ['a', 'b']);
  });
});

describe('graphRevision (U12)', () => {
  it('is the same for the same triples in another order, and differs when one object changes', () => {
    const a = [{ s: 'a', p: 'x', o: 1 }, { s: 'b', p: 'y', o: 'two' }];
    const changed = [{ s: 'a', p: 'x', o: 1 }, { s: 'b', p: 'y', o: 'three' }];
    assert.equal(graphRevision(a), graphRevision([...a].reverse()));
    assert.notEqual(graphRevision(a), graphRevision(changed));
    assert.match(graphRevision(a), /^[0-9a-f]{64}$/);
  });
});

describe('isHintGraph (U12)', () => {
  it('is true only for kind hint', () => {
    for (const kind of GRAPH_KINDS) {
      assert.equal(isHintGraph(makeGraph({ name: 'g', kind, source: 'fixture' })), kind === 'hint');
    }
  });
});
