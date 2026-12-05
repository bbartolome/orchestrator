// Closed checks (U15). Spec 8.5 (one test group per row of the table) and 10.6 bullet 9. Fixtures only: no model, no engine, no I/O
// except one read of the module's own source to pin that it imports nothing from engine.js (Navigator decision Q1, option A).
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  criteriaHaveEvidence,
  mandatoryTasksDone,
  noBlockerOpen,
  noChildOpen,
  objectivesHaveTests,
  workItemReady,
} from '../src/closed-checks.js';
import * as index from '../src/index.js';

const PASS = { ok: true };
const blockFor = (s, justification = `policy orchestrator-policy-1 policy.block-open-dependency v1: w is ${s} (text)`) => ({
  s, p: 'isA', o: 'BlockedWorkItem', trust: 'evidence', justification, rule: 'policy.block-open-dependency', version: 1, kind: 'block',
});
const blockerEvent = (type, findingId) => ({ event: { type, payload: { findingId } } });

describe('U15 workItemReady (spec 8.5 row 1: release of a task case)', () => {
  it('passes when there are no block results', () => {
    assert.deepEqual(workItemReady({ workItemId: 'W1', blockResults: [] }), PASS);
  });

  it('passes when the only block result is for another item', () => {
    assert.deepEqual(workItemReady({ workItemId: 'W1', blockResults: [blockFor('W2')] }), PASS);
  });

  it('passes when the result for this item is not a block', () => {
    const mandatory = { s: 'W1', p: 'isA', o: 'WriteRollback', kind: 'mandatory', justification: 'x', rule: 'policy.mandatory-rollback' };
    assert.deepEqual(workItemReady({ workItemId: 'W1', blockResults: [mandatory] }), PASS);
  });

  it('fails with the id and the result justification quoted verbatim', () => {
    const result = workItemReady({ workItemId: 'W1', blockResults: [blockFor('W1', 'the exact text')] });
    assert.equal(result.ok, false);
    assert.equal(result.justification, 'work item W1 is blocked: the exact text');
  });

  it('lists each matching result, sorted, joined with a semicolon', () => {
    const result = workItemReady({
      workItemId: 'W1',
      blockResults: [blockFor('W1', 'zeta'), blockFor('W1', 'alpha')],
    });
    assert.equal(result.justification, 'work item W1 is blocked: alpha; zeta');
  });

  it('falls back to the rule id when a matching result has no justification', () => {
    const result = workItemReady({ workItemId: 'W1', blockResults: [{ s: 'W1', kind: 'block', rule: 'policy.block-open-dependency' }] });
    assert.equal(result.justification, 'work item W1 is blocked: policy.block-open-dependency');
  });

  it('fails closed when blockResults is not an array', () => {
    assert.deepEqual(workItemReady({ workItemId: 'W1', blockResults: undefined }), { ok: false, justification: 'blockResults not supplied' });
  });

  it('fails closed when the work item id is missing', () => {
    assert.deepEqual(workItemReady({ workItemId: '', blockResults: [] }), { ok: false, justification: 'workItemId not supplied' });
  });
});

describe('U15 criteriaHaveEvidence (spec 8.5 row 2: each acceptance criterion has evidence)', () => {
  it('passes when every criterion has evidence', () => {
    assert.deepEqual(criteriaHaveEvidence({ criteriaIds: ['R1', 'R2'], evidencedIds: ['R2', 'R1'] }), PASS);
  });

  it('fails and names each criterion without evidence', () => {
    assert.deepEqual(criteriaHaveEvidence({ criteriaIds: ['R2', 'R1', 'R3'], evidencedIds: ['R2'] }), {
      ok: false,
      justification: 'acceptance criteria without evidence: R1, R3',
    });
  });

  it('ignores evidence for ids that are not criteria', () => {
    assert.deepEqual(criteriaHaveEvidence({ criteriaIds: ['R1'], evidencedIds: ['R1', 'X9'] }), PASS);
  });

  it('fails when no criteria are defined', () => {
    assert.deepEqual(criteriaHaveEvidence({ criteriaIds: [], evidencedIds: [] }), {
      ok: false,
      justification: 'no acceptance criteria defined',
    });
  });

  it('fails closed on non-list input', () => {
    assert.equal(criteriaHaveEvidence({ criteriaIds: 'R1', evidencedIds: [] }).ok, false);
    assert.equal(criteriaHaveEvidence({ criteriaIds: ['R1'], evidencedIds: [''] }).ok, false);
  });
});

describe('U15 noBlockerOpen (spec 8.5 row 3: no blocker finding is open; set fold of engine.js:750-757, copied)', () => {
  // The fold is copied, not compared with the engine. These fixtures pin the intended set semantics only.
  it('passes with no evidence', () => {
    assert.deepEqual(noBlockerOpen({ evidence: [] }), PASS);
  });

  it('fails when a blocker is opened', () => {
    assert.deepEqual(noBlockerOpen({ evidence: [blockerEvent('evidence.blocker', 'F1')] }), {
      ok: false,
      justification: 'open blocker findings: F1',
    });
  });

  it('passes when a blocker is opened and then cleared', () => {
    const evidence = [blockerEvent('evidence.blocker', 'F1'), blockerEvent('evidence.blocker_cleared', 'F1')];
    assert.deepEqual(noBlockerOpen({ evidence }), PASS);
  });

  it('fails when a clear comes before the open, because the open is the last write', () => {
    const evidence = [blockerEvent('evidence.blocker_cleared', 'F1'), blockerEvent('evidence.blocker', 'F1')];
    assert.equal(noBlockerOpen({ evidence }).ok, false);
  });

  it('names only the finding that stays open when two are opened and one is cleared', () => {
    const evidence = [
      blockerEvent('evidence.blocker', 'F1'),
      blockerEvent('evidence.blocker', 'F2'),
      blockerEvent('evidence.blocker_cleared', 'F1'),
    ];
    assert.deepEqual(noBlockerOpen({ evidence }), { ok: false, justification: 'open blocker findings: F2' });
  });

  it('counts a repeated open of one id once, so one clear closes it', () => {
    const evidence = [
      blockerEvent('evidence.blocker', 'F1'),
      blockerEvent('evidence.blocker', 'F1'),
      blockerEvent('evidence.blocker_cleared', 'F1'),
    ];
    assert.deepEqual(noBlockerOpen({ evidence }), PASS);
  });

  it('ignores events of other types', () => {
    assert.deepEqual(noBlockerOpen({ evidence: [{ event: { type: 'evidence.acceptance', payload: { passed: true } } }] }), PASS);
  });

  it('fails closed on a blocker event with no findingId, and on non-list input', () => {
    assert.equal(noBlockerOpen({ evidence: [{ event: { type: 'evidence.blocker', payload: {} } }] }).ok, false);
    assert.deepEqual(noBlockerOpen({ evidence: undefined }), { ok: false, justification: 'evidence not supplied' });
  });
});

describe('U15 objectivesHaveTests (spec 8.5 row 4: each objective has a test or a check)', () => {
  it('passes when every objective has a test or check', () => {
    assert.deepEqual(objectivesHaveTests({ objectiveIds: ['O1', 'O2'], testedIds: ['O1', 'O2'] }), PASS);
  });

  it('fails and names each untested objective', () => {
    assert.deepEqual(objectivesHaveTests({ objectiveIds: ['O2', 'O1', 'O3'], testedIds: ['O2'] }), {
      ok: false,
      justification: 'objectives without a test or check: O1, O3',
    });
  });

  it('ignores tested ids that are not objectives', () => {
    assert.deepEqual(objectivesHaveTests({ objectiveIds: ['O1'], testedIds: ['O1', 'X9'] }), PASS);
  });

  it('fails when no objectives are defined', () => {
    assert.deepEqual(objectivesHaveTests({ objectiveIds: [], testedIds: [] }), { ok: false, justification: 'no objectives defined' });
  });

  it('fails closed on non-list tested ids', () => {
    assert.deepEqual(objectivesHaveTests({ objectiveIds: ['O1'], testedIds: undefined }), {
      ok: false,
      justification: 'testedIds not supplied as a list of ids',
    });
  });
});

describe('U15 noChildOpen (spec 8.5 row 5: no child case is open)', () => {
  it('passes when there are no children', () => {
    assert.deepEqual(noChildOpen({ children: [] }), PASS);
  });

  it('passes when every child is Closed', () => {
    assert.deepEqual(noChildOpen({ children: [{ id: 'c1', state: 'Closed' }, { id: 'c2', state: 'Closed' }] }), PASS);
  });

  it('fails and names each open child with its state', () => {
    const children = [{ id: 'c2', state: 'Verify' }, { id: 'c1', state: 'Build' }, { id: 'c3', state: 'Closed' }];
    assert.deepEqual(noChildOpen({ children }), { ok: false, justification: 'open child cases: c1 (Build), c2 (Verify)' });
  });

  it('counts a malformed child as open and names it as unknown', () => {
    assert.deepEqual(noChildOpen({ children: [null] }), { ok: false, justification: 'open child cases: unknown (unknown state)' });
    assert.deepEqual(noChildOpen({ children: [{ id: 'c1' }] }), { ok: false, justification: 'open child cases: c1 (unknown state)' });
  });

  it('fails closed on non-list input', () => {
    assert.deepEqual(noChildOpen({ children: null }), { ok: false, justification: 'children not supplied' });
  });
});

describe('U15 mandatoryTasksDone (spec 8.5 row 6: each mandatory task from a policy rule is done)', () => {
  const rollback = (s) => ({ s, p: 'requiresTask', o: 'WriteRollback', kind: 'mandatory', rule: 'policy.mandatory-rollback', justification: 'j' });

  it('passes when no mandatory result fired (a rule that does not fire creates no obligation)', () => {
    assert.deepEqual(mandatoryTasksDone({ mandatoryResults: [], donePairs: [] }), PASS);
  });

  it('passes when every mandatory result has a matching done pair', () => {
    assert.deepEqual(mandatoryTasksDone({ mandatoryResults: [rollback('T1')], donePairs: [{ s: 'T1', o: 'WriteRollback' }] }), PASS);
  });

  it('fails and names each undone pair as subject/object', () => {
    assert.deepEqual(mandatoryTasksDone({ mandatoryResults: [rollback('T1')], donePairs: [] }), {
      ok: false,
      justification: 'mandatory tasks not done: T1/WriteRollback',
    });
  });

  it('skips a result whose kind is present and not mandatory', () => {
    const block = { s: 'T1', o: 'WriteRollback', kind: 'block' };
    assert.deepEqual(mandatoryTasksDone({ mandatoryResults: [block], donePairs: [] }), PASS);
  });

  it('ignores done pairs that match no result', () => {
    assert.deepEqual(mandatoryTasksDone({ mandatoryResults: [], donePairs: [{ s: 'T9', o: 'WriteRollback' }] }), PASS);
  });

  it('fails closed on a malformed result, and on non-list input', () => {
    assert.equal(mandatoryTasksDone({ mandatoryResults: [null], donePairs: [] }).ok, false);
    assert.equal(mandatoryTasksDone({ mandatoryResults: [{ kind: 'mandatory', s: 'T1' }], donePairs: [] }).ok, false);
    assert.deepEqual(mandatoryTasksDone({ mandatoryResults: [], donePairs: undefined }), { ok: false, justification: 'donePairs not supplied' });
    assert.deepEqual(mandatoryTasksDone({ mandatoryResults: undefined, donePairs: [] }), { ok: false, justification: 'mandatoryResults not supplied' });
  });
});

describe('U15 purity and wiring (spec 10.6 bullet 9; Navigator Q1)', () => {
  it('gives the same result for the same input, and does not change the input', () => {
    const input = { objectiveIds: ['O1', 'O2'], testedIds: ['O2'] };
    const before = JSON.stringify(input);
    assert.deepEqual(objectivesHaveTests(input), objectivesHaveTests(input));
    assert.equal(JSON.stringify(input), before);
  });

  it('imports nothing from engine.js', () => {
    const source = readFileSync(new URL('../src/closed-checks.js', import.meta.url), 'utf8');
    assert.doesNotMatch(source, /from ['"]\.\/engine\.js['"]/);
  });

  it('is exported from src/index.js', () => {
    for (const name of ['workItemReady', 'criteriaHaveEvidence', 'noBlockerOpen', 'objectivesHaveTests', 'noChildOpen', 'mandatoryTasksDone']) {
      assert.equal(typeof index[name], 'function', name);
    }
  });
});
