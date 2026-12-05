import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { makeGraph } from '../src/code-graph.js';
import { makeOverlay } from '../src/graph-query.js';
import { createOntologyPort } from '../src/inference.js';
import { ONTOLOGY } from '../src/ontology.js';
import {
  POLICY_RANK,
  POLICY_RULES,
  POLICY_VERSION,
  evaluatePolicyRules,
  forbiddenMembers,
  orderPolicyResults,
  scopeMembers,
  validatePolicyRules,
} from '../src/policy-rules.js';

// U14 policy rules (spec 8.4; spec 10.6 bullets 2, 5 and 9). Fixtures only: graphs are built with makeGraph and overlays with makeOverlay.
// No I/O, no clock, no model call. Each rule of spec 8.4 that U14 ships has one closed test below.
const SOURCE = 'fixture';
const facts = (triples = []) => makeGraph({ name: 'facts', kind: 'fact', source: SOURCE, triples });
const task = (changes, caseId = 'task-1') => makeOverlay(caseId, changes);
const MIGRATION = 'db/migrations/001_users.sql';
const FORBIDDEN = 'src/billing/ledger.js';
const ORDINARY = 'src/app.js';
const scope = { forbidden: [FORBIDDEN], migrations: [MIGRATION] };
const rule = (id) => POLICY_RULES.find((r) => r.id === id);

describe('policy rules: the closed rule set and its loader (spec 8.4; decision d)', () => {
  it('each rule has an identifier, a version, a kind from the rank table and a text, and the shipped set validates', () => {
    const ids = POLICY_RULES.map((r) => r.id);
    assert.equal(new Set(ids).size, ids.length);
    for (const r of POLICY_RULES) {
      assert.ok(Number.isInteger(r.version) && r.version >= 1, r.id);
      assert.ok(Object.hasOwn(POLICY_RANK, r.kind), r.id);
      assert.ok(r.text.length > 0, r.id);
    }
    assert.equal(validatePolicyRules(POLICY_RULES, ONTOLOGY), POLICY_RULES);
    assert.equal(typeof POLICY_VERSION, 'string');
    assert.ok(POLICY_VERSION.length > 0);
  });

  it('decision (b): no rule derives HighImpactFile; the OWL axiom is its only source', () => {
    assert.ok(POLICY_RULES.every((r) => r.head.class !== 'HighImpactFile' && r.head.prop !== 'HighImpactFile'));
  });

  it('the loader refuses an atom outside the closed set, with a TypeError', () => {
    const base = rule('policy.mandatory-rollback');
    const withFanIn = { ...base, body: [...base.body, { prop: 'fanIn', subj: '?t', obj: '?n' }] };
    assert.throws(() => validatePolicyRules([withFanIn], ONTOLOGY), /closed set/);
  });

  it('the loader refuses an unsafe head: a head variable that is not in the body would make a new individual', () => {
    const base = rule('policy.violation-forbidden-file');
    const unsafe = { ...base, head: { prop: 'violates', subj: '?z', obj: 'ScopePolicy' } };
    assert.throws(() => validatePolicyRules([unsafe], ONTOLOGY), /unsafe head/);
  });

  it('the loader refuses a head individual that the ontology does not declare (decision e)', () => {
    const base = rule('policy.mandatory-rollback');
    const undeclared = { ...base, head: { prop: 'requiresTask', subj: '?t', obj: 'NoSuchPolicy' } };
    assert.throws(() => validatePolicyRules([undeclared], ONTOLOGY), /does not declare/);
  });

  it('the loader refuses a head class other than BlockedWorkItem, so no rule can derive HighImpactFile', () => {
    const base = rule('policy.block-open-dependency');
    assert.throws(() => validatePolicyRules([{ ...base, head: { class: 'HighImpactFile', var: '?w' } }], ONTOLOGY), /head class outside the closed set/);
    assert.throws(() => validatePolicyRules([{ ...base, head: { class: 'InScopeFile', var: '?w' } }], ONTOLOGY), /head class outside the closed set/);
  });

  it('the loader refuses a kind that does not match the head (a block result must not rank as a violation)', () => {
    const block = rule('policy.block-open-dependency');
    const mandatory = rule('policy.mandatory-rollback');
    assert.throws(() => validatePolicyRules([{ ...block, kind: 'violation' }], ONTOLOGY), /kind that does not match/);
    assert.throws(() => validatePolicyRules([{ ...mandatory, kind: 'violation' }], ONTOLOGY), /kind that does not match/);
  });

  it('the loader refuses a duplicate id, a bad version and an unknown kind', () => {
    const base = rule('policy.block-open-dependency');
    assert.throws(() => validatePolicyRules([base, base], ONTOLOGY), /used twice/);
    assert.throws(() => validatePolicyRules([{ ...base, version: 0 }], ONTOLOGY), /version/);
    assert.throws(() => validatePolicyRules([{ ...base, kind: 'limit' }], ONTOLOGY), /kind/);
  });
});

describe('policy rules: each shipped rule is a closed test (spec 8.4)', () => {
  it('a mandatory task for a migration file: a task case that changes a migration file gets requiresTask WriteRollback', () => {
    const results = evaluatePolicyRules({ facts: facts(), overlay: task([{ path: MIGRATION, content: 'create table u;' }]), scope });
    assert.equal(results.length, 1);
    const [r] = results;
    assert.deepEqual([r.s, r.p, r.o, r.trust, r.rule, r.version, r.kind], [
      'task-1', 'requiresTask', 'WriteRollback', 'evidence', 'policy.mandatory-rollback', 1, 'mandatory',
    ]);
    assert.ok(r.justification.startsWith(`policy ${POLICY_VERSION} policy.mandatory-rollback v1: ?f is ${MIGRATION}, ?t is task-1`), r.justification);
  });

  it('the migration rule gives nothing for an ordinary file, for a migration file that is not in the list, or without an overlay', () => {
    assert.deepEqual(evaluatePolicyRules({ facts: facts(), overlay: task([{ path: ORDINARY, content: 'x' }]), scope }), []);
    assert.deepEqual(evaluatePolicyRules({ facts: facts(), overlay: task([{ path: MIGRATION, content: 'x' }]), scope: {} }), []);
    assert.deepEqual(evaluatePolicyRules({ facts: facts(), scope }), []);
  });

  it('a violation against an existing policy: a task case that changes a forbidden file violates ScopePolicy', () => {
    const results = evaluatePolicyRules({ facts: facts(), overlay: task([{ path: FORBIDDEN, content: 'x' }]), scope });
    assert.equal(results.length, 1);
    const [r] = results;
    assert.deepEqual([r.s, r.p, r.o, r.trust, r.rule, r.kind], [
      'task-1', 'violates', 'ScopePolicy', 'evidence', 'policy.violation-forbidden-file', 'violation',
    ]);
  });

  it('a block, in the positive direction: a work item that depends on an open work item is a BlockedWorkItem (fixture facts)', () => {
    const triples = [{ s: 'work:w1', p: 'dependsOn', o: 'work:p1' }, { s: 'work:p1', p: 'isA', o: 'OpenWorkItem' }];
    const results = evaluatePolicyRules({ facts: facts(triples), scope: {} });
    assert.equal(results.length, 1);
    const [r] = results;
    assert.deepEqual([r.s, r.p, r.o, r.trust, r.rule, r.kind], [
      'work:w1', 'isA', 'BlockedWorkItem', 'evidence', 'policy.block-open-dependency', 'block',
    ]);
  });

  it('the block rule gives nothing when the dependency is not an open work item', () => {
    const triples = [{ s: 'work:w1', p: 'dependsOn', o: 'work:p1' }];
    assert.deepEqual(evaluatePolicyRules({ facts: facts(triples), scope: {} }), []);
  });
});

describe('policy rules: the overlay of the task case (spec 8.3; spec 10.6 bullet 4)', () => {
  it('an overlay without a caseId, or with a changes list that is not an array, is refused', () => {
    assert.throws(() => evaluatePolicyRules({ facts: facts(), overlay: { changes: [{ path: FORBIDDEN }] }, scope }), /caseId/);
    assert.throws(() => evaluatePolicyRules({ facts: facts(), overlay: { caseId: 't', changes: 'x' }, scope }), /caseId/);
  });

  it('a plain overlay graph, not an overlay made by makeOverlay, is refused', () => {
    const plain = makeGraph({ name: 'overlay:t', kind: 'overlay', source: SOURCE, triples: [] });
    assert.throws(() => evaluatePolicyRules({ facts: facts(), overlay: plain, scope }), /makeOverlay/);
  });

  it('a change path that is not normalized is refused, so it cannot silently miss a scope list', () => {
    assert.throws(() => evaluatePolicyRules({ facts: facts(), overlay: { caseId: 't', changes: [{ path: './src/billing/ledger.js' }] }, scope }), TypeError);
  });

  it('an overlay whose graph is a hint graph is refused (spec 10.6 bullet 4)', () => {
    const overlay = { caseId: 't', changes: [], graph: { kind: 'hint', triples: [] } };
    assert.throws(() => evaluatePolicyRules({ facts: facts(), overlay, scope }), /overlay\.graph is an 'overlay' graph/);
  });

  it('an overlay graph of kind overlay that carries a triple with a hint is refused (spec 10.6 bullet 4)', () => {
    const overlay = { caseId: 't', changes: [], graph: { kind: 'overlay', triples: [{ s: 'file:a.js', p: 'changed', o: 'written', hint: true }] } };
    assert.throws(() => evaluatePolicyRules({ facts: facts(), overlay, scope }), /hint/);
  });
});

describe('policy rules: the priority between results (decision c; spec 10.6 bullet 9)', () => {
  it('the rank table puts a violation first, then a block, then a mandatory task (lower number is higher priority)', () => {
    assert.deepEqual(POLICY_RANK, { violation: 1, block: 2, mandatory: 3 });
  });

  it('one case with a migration change and a forbidden change gives two results, the violation first', () => {
    const overlay = task([{ path: MIGRATION, content: 'x' }, { path: FORBIDDEN, content: 'y' }]);
    const results = evaluatePolicyRules({ facts: facts(), overlay, scope });
    assert.deepEqual(results.map((r) => r.kind), ['violation', 'mandatory']);
  });

  it('the order of the overlay changes does not change the results, including the kept justification when two changes share a result key', () => {
    // Both migration files give the same (rule, task, requiresTask, WriteRollback) key, so the kept row is the one with the smaller justification.
    const two = { migrations: [MIGRATION, 'db/migrations/000_roles.sql'] };
    const a = { path: 'db/migrations/000_roles.sql', content: 'x' };
    const b = { path: MIGRATION, content: 'y' };
    const forward = evaluatePolicyRules({ facts: facts(), overlay: task([b, a]), scope: two });
    const reversed = evaluatePolicyRules({ facts: facts(), overlay: task([a, b]), scope: two });
    assert.equal(forward.length, 1);
    assert.ok(forward[0].justification.includes('?f is db/migrations/000_roles.sql'), forward[0].justification);
    assert.deepEqual(reversed, forward);
  });

  it('orderPolicyResults sorts a copy: the input is not changed, and every kind comes out in rank order from any input order', () => {
    const block = { kind: 'block', rule: 'policy.block-open-dependency', s: 'work:w1', p: 'isA', o: 'BlockedWorkItem', justification: 'j' };
    const violation = { kind: 'violation', rule: 'policy.violation-forbidden-file', s: 'task-1', p: 'violates', o: 'ScopePolicy', justification: 'j' };
    const mandatory = { kind: 'mandatory', rule: 'policy.mandatory-rollback', s: 'task-1', p: 'requiresTask', o: 'WriteRollback', justification: 'j' };
    const orders = [[block, violation, mandatory], [violation, mandatory, block], [mandatory, block, violation], [block, mandatory, violation]];
    for (const items of orders) {
      const before = structuredClone(items);
      assert.deepEqual(orderPolicyResults(items).map((r) => r.kind), ['violation', 'block', 'mandatory']);
      assert.deepEqual(items, before);
    }
  });

  it('a tie within one kind breaks by rule id, then subject, then property, then object, then justification', () => {
    const items = [
      { kind: 'block', rule: 'policy.z', s: 'a', p: 'isA', o: 'BlockedWorkItem', justification: 'j' },
      { kind: 'block', rule: 'policy.a', s: 'z', p: 'isA', o: 'BlockedWorkItem', justification: 'j' },
      { kind: 'block', rule: 'policy.a', s: 'b', p: 'isA', o: 'BlockedWorkItem', justification: 'j' },
    ];
    assert.deepEqual(orderPolicyResults(items).map((r) => `${r.rule}/${r.s}`), ['policy.a/b', 'policy.a/z', 'policy.z/a']);
  });

  it('items that tie up to the justification, the property and the object are ordered by those fields, in either input order', () => {
    const base = { kind: 'block', rule: 'policy.a', s: 'w1' };
    const byJustification = [
      { ...base, p: 'isA', o: 'BlockedWorkItem', justification: 'j2' },
      { ...base, p: 'isA', o: 'BlockedWorkItem', justification: 'j1' },
    ];
    const byProperty = [
      { ...base, p: 'z', o: 'BlockedWorkItem', justification: 'j' },
      { ...base, p: 'a', o: 'BlockedWorkItem', justification: 'j' },
    ];
    const byObject = [
      { ...base, p: 'isA', o: 'Y', justification: 'j' },
      { ...base, p: 'isA', o: 'X', justification: 'j' },
    ];
    const sequence = (items) => orderPolicyResults(items).map((r) => `${r.p}/${r.o}/${r.justification}`);
    assert.deepEqual(sequence(byJustification), ['isA/BlockedWorkItem/j1', 'isA/BlockedWorkItem/j2']);
    assert.deepEqual(sequence([...byJustification].reverse()), ['isA/BlockedWorkItem/j1', 'isA/BlockedWorkItem/j2']);
    assert.deepEqual(sequence(byProperty), ['a/BlockedWorkItem/j', 'z/BlockedWorkItem/j']);
    assert.deepEqual(sequence([...byProperty].reverse()), ['a/BlockedWorkItem/j', 'z/BlockedWorkItem/j']);
    assert.deepEqual(sequence(byObject), ['isA/X/j', 'isA/Y/j']);
    assert.deepEqual(sequence([...byObject].reverse()), ['isA/X/j', 'isA/Y/j']);
  });

  it('orderPolicyResults refuses a result whose kind is not in the rank table', () => {
    assert.throws(() => orderPolicyResults([{ kind: 'limit', rule: 'x', s: 'a', p: 'p', o: 'o' }]), TypeError);
    assert.throws(() => orderPolicyResults('not an array'), TypeError);
  });
});

describe('policy rules: trust, versions and inputs (spec 10.6 bullets 2, 5 and 9)', () => {
  it('every result has the trust class evidence and a justification that names the policy version and rule', () => {
    const results = evaluatePolicyRules({ facts: facts(), overlay: task([{ path: MIGRATION, content: 'x' }, { path: FORBIDDEN, content: 'y' }]), scope });
    assert.ok(results.length > 0);
    for (const r of results) {
      assert.equal(r.trust, 'evidence');
      assert.ok(r.justification.includes(`policy ${POLICY_VERSION} ${r.rule} v${r.version}`), r.justification);
    }
  });

  it('the order of the fact triples does not change the results, including the kept justification when two dependencies share a result key', () => {
    // w1 depends on two open work items, so two rows share the (block rule, w1, isA, BlockedWorkItem) key. Raw triple arrays keep the order.
    const triples = [
      { s: 'work:w1', p: 'dependsOn', o: 'work:p2' },
      { s: 'work:w1', p: 'dependsOn', o: 'work:p1' },
      { s: 'work:p1', p: 'isA', o: 'OpenWorkItem' },
      { s: 'work:p2', p: 'isA', o: 'OpenWorkItem' },
    ];
    const first = evaluatePolicyRules({ facts: { kind: 'fact', triples }, scope: {} });
    const reversed = evaluatePolicyRules({ facts: { kind: 'fact', triples: [...triples].reverse() }, scope: {} });
    assert.equal(first.length, 1);
    assert.ok(first[0].justification.includes('?p is work:p1'), first[0].justification);
    assert.deepEqual(reversed, first);
  });

  it('the inputs are not changed by an evaluation', () => {
    const graph = facts([{ s: 'work:w1', p: 'dependsOn', o: 'work:p1' }, { s: 'work:p1', p: 'isA', o: 'OpenWorkItem' }]);
    const overlay = task([{ path: FORBIDDEN, content: 'x' }]);
    const sc = { forbidden: [FORBIDDEN], migrations: [MIGRATION] };
    const before = structuredClone({ graph, overlay, sc });
    evaluatePolicyRules({ facts: graph, overlay, scope: sc });
    assert.deepEqual({ graph, overlay, sc }, before);
  });

  it('a hint graph is refused, and so is a triple with a hint: hints are not an input (spec 10.6 bullet 4)', () => {
    assert.throws(() => evaluatePolicyRules({ facts: { kind: 'hint', triples: [] }, scope }), /hint graph/);
    assert.throws(() => evaluatePolicyRules({ facts: { kind: 'fact', triples: [{ s: 'a', p: 'isA', o: 'OpenWorkItem', hint: true }] }, scope }), /hint/);
  });

  it('a graph that is not a fact graph is refused', () => {
    assert.throws(() => evaluatePolicyRules({ facts: { kind: 'overlay', triples: [] }, scope }), /'fact' graph/);
  });
});

describe('policy rules: scope membership (decision a; the scope challenge)', () => {
  it('scopeMembers gives normalized sets of the forbidden and migration lists, and ignores an unknown key', () => {
    const members = scopeMembers({ forbidden: ['src/a.js'], migrations: ['db/m.sql'], inScope: ['not/read.js'] });
    assert.deepEqual([...members.forbidden], ['src/a.js']);
    assert.deepEqual([...members.migrations], ['db/m.sql']);
  });

  it('scopeMembers refuses a non-object scope, a list that is not an array, and a path that normalizePath rejects', () => {
    assert.throws(() => scopeMembers(null), /scope is an object/);
    assert.throws(() => scopeMembers({ forbidden: 'src/a.js' }), /scope\.forbidden is an array of paths/);
    assert.throws(() => scopeMembers({ migrations: 'db/m.sql' }), /scope\.migrations is an array of paths/);
    assert.throws(() => scopeMembers({ forbidden: ['../escape.js'] }), TypeError);
  });

  it('forbiddenMembers reads only scope.forbidden, so the contradiction check does not validate migrations', () => {
    assert.deepEqual([...forbiddenMembers({ forbidden: ['src/a.js'], migrations: '/abs' })], ['src/a.js']);
    const port = createOntologyPort({
      sliceFor: () => ({ facts: makeGraph({ name: 'facts', kind: 'fact', source: SOURCE, triples: [] }), scope: { forbidden: ['src/a.js'], migrations: 'not checked here' } }),
    });
    assert.equal(port.check({ workItems: [{ files: ['src/b.js'] }] }, 'c1'), null);
  });

  it('a file in both lists gets both results, because the two rules read the same helper', () => {
    const overlay = task([{ path: MIGRATION, content: 'x' }]);
    const both = { forbidden: [MIGRATION], migrations: [MIGRATION] };
    const results = evaluatePolicyRules({ facts: facts(), overlay, scope: both });
    assert.deepEqual(results.map((r) => r.kind), ['violation', 'mandatory']);
  });
});
