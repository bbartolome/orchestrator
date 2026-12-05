import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ANSWER_MAX_LENGTH, createEngine } from '../src/engine.js';
import { openEventRecord } from '../src/event-record.js';
import { answerStringsOf } from '../src/gauge.js';
import { localEgress, storeEgress } from './egress-helper.js';

// U10: the approval commands (spec 7.2, 10.4). Approve is a change transition written by the user; Amend and Reject answer the
// approval request of Define, Plan and Verify (U10a). Fake ports only: the record is real, and no test makes a model, network or clock call.
// The helpers below are copies of the ones in test/engine-loop.test.js, so this file does not depend on that file.
const USER = { kind: 'user' };
const SYSTEM = { kind: 'system' };
const PROPOSE = { kind: 'role', role: 'propose' };
const MERGE_FACTS = ['merged', 'mandatoryChecksPass', 'objectivesTested', 'inScope', 'policyTasksDone', 'handoffSent'];

const cmd = (type, caseId, actor = USER, payload = {}) => ({ type, caseId, actor, payload });
const seed = (record, caseId, actor, type, payload = {}) => record.append({ caseId, actor, type, payload });
const countOf = (record, caseId, type) => record.byCase(caseId).filter((e) => e.type === type).length;
const changeTypesOf = (record, caseId) => record.byCase(caseId).map((e) => e.type).filter((type) => type.startsWith('change.'));

function tmpDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'orch-approval-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function lastTransition(record, caseId) {
  return record.byCase(caseId).filter((e) => /^(change|task)\./.test(e.type)).at(-1)?.type ?? null;
}

// Fake ports. The code port finishes each phase by reading the case's last transition.
// Propose replies are envelopes (spec 7.3). The graph holds every file and the ontology finds no contradiction.
function fakePorts(record, {
  plan = [
    { id: 'w1', objective: 'first', files: [], dependsOn: [], covers: [] },
    { id: 'w2', objective: 'second', files: [], dependsOn: [], covers: [] },
  ],
  selfCheckPasses = true,
  merges = true,
  // With withGauge false (the default) there is no gauge port: a slot with gauge criteria is blocked. With withGauge true the
  // fake gauge gives gaugeVerdict for each criterion.
  withGauge = false,
  // The fake gauge's verdict for one criterion and answer. By default it says Yes, quoting the answer's first string.
  gaugeVerdict = (criterion, answer) => ({ verdict: 'Yes', reason: 'checkable', quote: answerStringsOf(answer)[0] }),
} = {}) {
  const calls = { triage: 0, propose: 0, code: 0, gauge: 0 };
  const gaugePorts = withGauge ? {
    models: { propose: 'fake-propose', gauge: 'fake-gauge' },
    gauge: {
      judge: ({ criterion, answer }) => {
        calls.gauge += 1;
        return { model: 'fake-gauge', verdict: gaugeVerdict(criterion, answer) };
      },
    },
  } : {};
  return {
    calls,
    ...gaugePorts,
    triage: {
      choose: ({ candidates }) => {
        calls.triage += 1;
        return { model: 'fake-gauge', choice: candidates[0] };
      },
    },
    propose: {
      fill: ({ step }) => {
        calls.propose += 1;
        if (Array.isArray(step.targets)) return { kind: 'answer', body: { event: 'task.scope_recorded', payload: {} } };
        if (step.slot === 'plan') return { kind: 'answer', body: { workItems: plan } };
        return { kind: 'answer', body: { requirements: [{ id: 'r1', text: 'The page loads.' }] } };
      },
    },
    graph: { hasFile: () => true },
    ontology: { check: () => null },
    code: {
      run: ({ caseId, step }) => {
        calls.code += 1;
        if (step.target === 'task.change_complete') return { done: true, evidence: [] };
        const last = lastTransition(record, caseId);
        if (last === 'task.change_complete') {
          return { done: true, evidence: [{ type: 'evidence.self_check', payload: { passed: selfCheckPasses } }] };
        }
        if (last === 'task.checks_passed') {
          const evidence = merges
            ? MERGE_FACTS.map((fact) => ({ type: 'evidence.merge', payload: { fact, value: true } }))
            : [];
          return { done: true, evidence };
        }
        if (last === 'change.tasks_resolved') {
          return { done: true, evidence: [{ type: 'evidence.acceptance', payload: { passed: true } }] };
        }
        throw new Error(`fake code port: no phase after ${last}`);
      },
    },
  };
}

function setup(t, { engineOptions = {}, portOptions = {} } = {}) {
  const dir = tmpDir(t);
  const record = openEventRecord(dir);
  const ports = fakePorts(record, portOptions);
  const engine = createEngine({ ...storeEgress(record), record, ports, ...engineOptions });
  return { dir, record, ports, engine };
}

// Seeds a change case through plan approval, with the plan in its record. Nothing advances.
function seedPlanned(record, caseId, workItems = [{ id: 'w1', objective: 'first', files: [], dependsOn: [], covers: [] }]) {
  seed(record, caseId, USER, 'change.created');
  seed(record, caseId, USER, 'change.accepted');
  seed(record, caseId, SYSTEM, 'evidence.slot_filled', { slot: 'requirements' });
  seed(record, caseId, USER, 'change.requirements_approved');
  seed(record, caseId, SYSTEM, 'evidence.plan', { workItems });
  seed(record, caseId, SYSTEM, 'evidence.slot_filled', { slot: 'plan' });
}

// A change case in Define, with its created and accepted events. Its requirements evidence is seeded separately.
function seedDefine(record, caseId) {
  seed(record, caseId, USER, 'change.created');
  seed(record, caseId, USER, 'change.accepted');
}

// Requirements evidence with the requirement ids that the plan criteria read (spec 9.2).
function seedRequirements(record, caseId, requirementIds = ['r1']) {
  seed(record, caseId, SYSTEM, 'evidence.slot_filled', { slot: 'requirements', requirementIds });
}

// Wraps the propose port's fill so that every call's argument is kept, in order. The engine reads the port at each call.
function recordFills(ports) {
  const calls = [];
  const fill = ports.propose.fill;
  ports.propose.fill = (arg) => {
    calls.push(arg);
    return fill(arg);
  };
  return calls;
}

describe('U10 approval actors and guards (spec 10.4 bullets 2 and 3, lines 858 and 859; spec 10.1 bullet 4)', () => {
  it('change.requirements_approved and change.plan_approved are refused for a role actor and for a system actor even with slotFilled true; the user is allowed (spec 10.4 bullets 2 and 3, lines 858 and 859)', (t) => {
    const { record, engine } = setup(t);
    seedDefine(record, 'c1');
    seedRequirements(record, 'c1');
    assert.deepEqual(engine.submit(cmd('change.requirements_approved', 'c1', PROPOSE)), {
      ok: false,
      reason: 'actor kind role may not write change.requirements_approved',
    });
    assert.deepEqual(engine.submit(cmd('change.requirements_approved', 'c1', SYSTEM)), {
      ok: false,
      reason: 'actor kind system may not write change.requirements_approved',
    });
    assert.equal(countOf(record, 'c1', 'change.requirements_approved'), 0);
    assert.equal(engine.submit(cmd('change.requirements_approved', 'c1', USER)).ok, true);
    assert.equal(countOf(record, 'c1', 'change.requirements_approved'), 1);

    // The plan approval has the same actor rule, with slotFilled true from the seeded plan.
    seedPlanned(record, 'c2');
    assert.deepEqual(engine.submit(cmd('change.plan_approved', 'c2', PROPOSE)), {
      ok: false,
      reason: 'actor kind role may not write change.plan_approved',
    });
    assert.deepEqual(engine.submit(cmd('change.plan_approved', 'c2', SYSTEM)), {
      ok: false,
      reason: 'actor kind system may not write change.plan_approved',
    });
    assert.equal(countOf(record, 'c2', 'change.plan_approved'), 0);
    assert.equal(engine.submit(cmd('change.plan_approved', 'c2', USER)).ok, true);
    assert.equal(countOf(record, 'c2', 'change.plan_approved'), 1);
  });

  it('the guard: the user is refused for requirements in Define with no slot filled, and for the plan in Plan with no slot filled since the entry (spec 10.4 bullet 2, line 858; engine.js limit (d))', (t) => {
    const { record, engine } = setup(t);
    seedDefine(record, 'c1');
    assert.deepEqual(engine.submit(cmd('change.requirements_approved', 'c1')), {
      ok: false,
      reason: 'guard failed for change.requirements_approved',
    });
    assert.equal(countOf(record, 'c1', 'change.requirements_approved'), 0);

    // Plan with no slot_filled since its entry: requirements approved, then no plan proposal yet.
    seedDefine(record, 'c2');
    seedRequirements(record, 'c2');
    seed(record, 'c2', USER, 'change.requirements_approved');
    assert.equal(engine.state('c2').state, 'Plan');
    assert.deepEqual(engine.submit(cmd('change.plan_approved', 'c2')), {
      ok: false,
      reason: 'guard failed for change.plan_approved',
    });
    assert.equal(countOf(record, 'c2', 'change.plan_approved'), 0);
  });

  it('a planned case that re-enters Plan after change.task_escalated refuses the user plan approval until a new slot_filled for the plan is written after that entry (spec 10.4 bullet 2, line 858; engine.js limit (d))', (t) => {
    const { record, engine } = setup(t);
    seedPlanned(record, 'c1');
    seed(record, 'c1', USER, 'change.plan_approved');
    seed(record, 'c1', SYSTEM, 'change.task_escalated');
    assert.equal(engine.state('c1').state, 'Plan');
    // The plan slot_filled before the escalation is older than the entry into Plan, so it does not count.
    assert.deepEqual(engine.submit(cmd('change.plan_approved', 'c1')), {
      ok: false,
      reason: 'guard failed for change.plan_approved',
    });
    assert.equal(countOf(record, 'c1', 'change.plan_approved'), 1);

    seed(record, 'c1', SYSTEM, 'evidence.slot_filled', { slot: 'plan' });
    assert.equal(engine.submit(cmd('change.plan_approved', 'c1')).ok, true);
    assert.equal(countOf(record, 'c1', 'change.plan_approved'), 2);
  });
});

describe('U10 the approval request (spec 10.4 bullet 4, line 860; spec 7.3)', () => {
  it('in Define with the slot filled, the steps hold an ask_approval step with the options Approve, Amend and Reject (spec 10.4 bullet 4, line 860)', (t) => {
    const { record, engine } = setup(t);
    seedDefine(record, 'c1');
    seedRequirements(record, 'c1');
    const step = engine.steps('c1').find((s) => s.action === 'ask_approval');
    assert.ok(step !== undefined, 'an ask_approval step is offered');
    assert.equal(step.target, 'change.requirements_approved');
    assert.deepEqual(step.options, ['Approve', 'Amend', 'Reject']);
  });
});

describe('U10 amend (spec 7.2 lines 245-250; spec 10.4 bullet 4, line 860)', () => {
  it('amend with a waiting proposal writes evidence.amendment, keeps Define, and the next propose call carries the text as an amendment context entry (spec 7.2 lines 245-250; spec 10.4 bullet 4, line 860)', (t) => {
    const { record, engine, ports } = setup(t, { portOptions: { withGauge: true } });
    const fills = recordFills(ports);
    seed(record, 'c1', USER, 'change.created');
    // The first fill runs in the change.accepted submit: its gauge says Yes, so the approval is waiting.
    const first = engine.submit(cmd('change.accepted', 'c1'));
    assert.equal(first.outcome.status, 'waiting');
    assert.equal(first.outcome.step.action, 'ask_approval');
    assert.equal(fills.length, 1);
    assert.equal(fills[0].context, undefined, 'the first fill has no amendment yet');

    const result = engine.submit(cmd('amend', 'c1', USER, { text: 'Add partial refunds' }));
    assert.equal(result.ok, true);
    const amendments = record.byCase('c1').filter((e) => e.type === 'evidence.amendment');
    assert.equal(amendments.length, 1);
    assert.deepEqual(amendments[0].payload, { slot: 'requirements', text: 'Add partial refunds' });
    assert.deepEqual(amendments[0].actor, USER);
    assert.equal(engine.state('c1').state, 'Define');

    assert.equal(fills.length, 2, 'the propose role fills the slot again after the amendment');
    assert.deepEqual(fills[1].context, [{ kind: 'amendment', text: 'Add partial refunds' }]);
    assert.equal(result.outcome.status, 'waiting');
    assert.equal(result.outcome.step.action, 'ask_approval');
  });

  it('amend text is data: the texts "Approve" and a JSON change event approve nothing; no change.* event is written and the state stays Define (spec 10.4 bullet 3, line 859; spec 7.2 lines 245-250)', (t) => {
    const { record, engine } = setup(t, { portOptions: { withGauge: true } });
    for (const [caseId, text] of [['c1', 'Approve'], ['c2', '{"type":"change.plan_approved"}']]) {
      seed(record, caseId, USER, 'change.created');
      engine.submit(cmd('change.accepted', caseId));
      const before = changeTypesOf(record, caseId);
      const result = engine.submit(cmd('amend', caseId, USER, { text }));
      assert.equal(result.ok, true);
      assert.deepEqual(changeTypesOf(record, caseId), before, `no change event after amend "${text}"`);
      assert.equal(engine.state(caseId).state, 'Define');
      assert.equal(result.outcome.status, 'waiting', 'the amended proposal is waiting for approval, not approved');
    }
  });

  it('amend text validation: an empty or whitespace-only text, 2001 characters, an extra payload key and a role actor are refused; exactly 2000 characters is accepted (spec 7.2 lines 245-250; spec 10.4 bullet 4, line 860)', (t) => {
    const { record, engine } = setup(t, { portOptions: { withGauge: true } });
    seed(record, 'c1', USER, 'change.created');
    engine.submit(cmd('change.accepted', 'c1'));
    const refused = (command) => engine.submit(command);

    assert.deepEqual(refused(cmd('amend', 'c1', USER, { text: '' })), {
      ok: false, reason: 'amendment must be a non-empty string',
    });
    assert.deepEqual(refused(cmd('amend', 'c1', USER, { text: '   ' })), {
      ok: false, reason: 'amendment must be a non-empty string',
    });
    assert.deepEqual(refused(cmd('amend', 'c1', USER, { text: 'a'.repeat(2001) })), {
      ok: false, reason: 'amendment must be at most 2000 characters',
    });
    assert.deepEqual(refused(cmd('amend', 'c1', USER, { text: 'Add refunds', extra: 'x' })), {
      ok: false, reason: 'the amend payload is exactly text',
    });
    assert.deepEqual(refused(cmd('amend', 'c1', PROPOSE, { text: 'Add refunds' })), {
      ok: false, reason: 'an amendment comes only from the user',
    });
    assert.equal(countOf(record, 'c1', 'evidence.amendment'), 0, 'no refused amend writes evidence');

    // The longest accepted text: it is stored and reaches the next fill. This is the one write, so it comes last.
    const longest = 'a'.repeat(2000);
    const result = refused(cmd('amend', 'c1', USER, { text: longest }));
    assert.equal(result.ok, true);
    assert.equal(countOf(record, 'c1', 'evidence.amendment'), 1);
  });
});

describe('U10 reject (spec 10.4 bullet 4, line 860)', () => {
  it('reject with a waiting proposal writes evidence.rejection, keeps Define, refills the slot, and writes no other change event (spec 10.4 bullet 4, line 860)', (t) => {
    const { record, engine, ports } = setup(t, { portOptions: { withGauge: true } });
    const fills = recordFills(ports);
    seed(record, 'c1', USER, 'change.created');
    const first = engine.submit(cmd('change.accepted', 'c1'));
    assert.equal(first.outcome.status, 'waiting');
    assert.equal(fills.length, 1);
    const changesBefore = changeTypesOf(record, 'c1');

    assert.deepEqual(engine.submit(cmd('reject', 'c1', USER, { reason: 'no' })), {
      ok: false, reason: 'the reject payload is empty',
    });
    assert.deepEqual(engine.submit(cmd('reject', 'c1', PROPOSE, {})), {
      ok: false, reason: 'a rejection comes only from the user',
    });
    assert.equal(countOf(record, 'c1', 'evidence.rejection'), 0, 'no refused reject writes evidence');

    const result = engine.submit(cmd('reject', 'c1', USER, {}));
    assert.equal(result.ok, true);
    const rejections = record.byCase('c1').filter((e) => e.type === 'evidence.rejection');
    assert.equal(rejections.length, 1);
    assert.deepEqual(rejections[0].payload, { slot: 'requirements' });
    assert.equal(engine.state('c1').state, 'Define');
    assert.equal(fills.length, 2, 'the propose role fills the slot again after the rejection');
    assert.deepEqual(changeTypesOf(record, 'c1'), changesBefore, 'no change transition other than the earlier ones');
    assert.equal(result.outcome.status, 'waiting');
    assert.equal(result.outcome.step.action, 'ask_approval');
  });
});

describe('U10 amend and reject need a waiting proposal in Define (spec 10.4 bullet 4, line 860)', () => {
  it('in Define with no slot filled, amend and reject are refused with "no proposal is waiting for approval" and write nothing (spec 10.4 bullet 4, line 860)', (t) => {
    const { record, engine } = setup(t);
    seedDefine(record, 'c1');
    assert.deepEqual(engine.submit(cmd('amend', 'c1', USER, { text: 'Add partial refunds' })), {
      ok: false, reason: 'no proposal is waiting for approval',
    });
    assert.deepEqual(engine.submit(cmd('reject', 'c1', USER, {})), {
      ok: false, reason: 'no proposal is waiting for approval',
    });
    assert.equal(countOf(record, 'c1', 'evidence.amendment'), 0);
    assert.equal(countOf(record, 'c1', 'evidence.rejection'), 0);
  });
});

describe('U10a approval in Verify: amend, reject and approve (spec 10.4 bullets 3 to 5, lines 858 to 861)', () => {
  // A change case in Verify with the outcome approval waiting: the plan is approved, the tasks are resolved, and the acceptance passes.
  // Seeded directly, so nothing advances until a submit.
  function seedVerify(record, caseId) {
    seedPlanned(record, caseId);
    seed(record, caseId, USER, 'change.plan_approved');
    seed(record, caseId, SYSTEM, 'change.tasks_resolved');
    seed(record, caseId, SYSTEM, 'evidence.acceptance', { passed: true });
  }

  it('Verify offers Approve, Amend and Reject (spec 10.4 bullet 4, line 860)', (t) => {
    const { record, engine } = setup(t);
    seedVerify(record, 'c1');
    const step = engine.steps('c1').find((s) => s.action === 'ask_approval');
    assert.ok(step);
    assert.equal(step.target, 'change.outcome_accepted');
    assert.deepEqual(step.options, ['Approve', 'Amend', 'Reject']);
    assert.equal(engine.state('c1').state, 'Verify');
  });

  it('a user amend at Verify records the text as {text} only, keeps Verify, and the outcome approval waits again (spec 10.4 bullet 4, line 860)', (t) => {
    const { record, engine } = setup(t);
    seedVerify(record, 'c1');
    const before = changeTypesOf(record, 'c1');
    const result = engine.submit(cmd('amend', 'c1', USER, { text: 'Add partial refunds' }));
    assert.equal(result.ok, true);
    const [written] = record.byCase('c1').filter((e) => e.type === 'evidence.amendment');
    assert.deepEqual(written.payload, { text: 'Add partial refunds' });
    assert.deepEqual(written.actor, USER);
    assert.equal(engine.state('c1').state, 'Verify');
    assert.deepEqual(changeTypesOf(record, 'c1'), before);
    assert.equal(result.outcome.status, 'waiting');
    assert.equal(result.outcome.step.action, 'ask_approval');
    assert.equal(engine.facts('c1').acceptanceEvidence, true);
  });

  it('a user amend at Verify with empty or oversize text is refused and writes nothing (spec 10.4 bullet 4, line 860)', (t) => {
    const { record, engine } = setup(t);
    seedVerify(record, 'c1');
    assert.deepEqual(engine.submit(cmd('amend', 'c1', USER, { text: '   ' })), {
      ok: false,
      reason: 'amendment must be a non-empty string',
    });
    assert.deepEqual(engine.submit(cmd('amend', 'c1', USER, { text: 'x'.repeat(ANSWER_MAX_LENGTH + 1) })), {
      ok: false,
      reason: `amendment must be at most ${ANSWER_MAX_LENGTH} characters`,
    });
    assert.equal(countOf(record, 'c1', 'evidence.amendment'), 0);
  });

  it('a user reject at Verify with an empty payload records the rejection, keeps Verify, and the outcome approval waits again (spec 10.4 bullet 4, line 860)', (t) => {
    const { record, engine } = setup(t);
    seedVerify(record, 'c1');
    const before = changeTypesOf(record, 'c1');
    const result = engine.submit(cmd('reject', 'c1', USER, {}));
    assert.equal(result.ok, true);
    const [written] = record.byCase('c1').filter((e) => e.type === 'evidence.rejection');
    assert.deepEqual(written.payload, {});
    assert.deepEqual(written.actor, USER);
    assert.equal(engine.state('c1').state, 'Verify');
    assert.deepEqual(changeTypesOf(record, 'c1'), before);
    assert.equal(result.outcome.status, 'waiting');
    assert.equal(result.outcome.step.action, 'ask_approval');
    assert.deepEqual(engine.submit(cmd('reject', 'c1', USER, { reason: 'no' })), {
      ok: false,
      reason: 'the reject payload is empty',
    });
    assert.equal(countOf(record, 'c1', 'evidence.rejection'), 1, 'the refused reject writes nothing');
  });

  it('a system or role actor is refused for Amend and for Reject at Verify (spec 10.4 bullet 3, line 858; spec 10.4 bullet 4)', (t) => {
    const { record, engine } = setup(t);
    seedVerify(record, 'c1');
    assert.deepEqual(engine.submit(cmd('amend', 'c1', SYSTEM, { text: 'x' })), {
      ok: false,
      reason: 'an amendment comes only from the user',
    });
    assert.deepEqual(engine.submit(cmd('amend', 'c1', PROPOSE, { text: 'x' })), {
      ok: false,
      reason: 'an amendment comes only from the user',
    });
    assert.deepEqual(engine.submit(cmd('reject', 'c1', SYSTEM, {})), {
      ok: false,
      reason: 'a rejection comes only from the user',
    });
    assert.deepEqual(engine.submit(cmd('reject', 'c1', PROPOSE, {})), {
      ok: false,
      reason: 'a rejection comes only from the user',
    });
    assert.equal(countOf(record, 'c1', 'evidence.amendment'), 0);
    assert.equal(countOf(record, 'c1', 'evidence.rejection'), 0);
  });

  it('amend and reject at Verify need a waiting outcome approval: with a child case open, both are refused with no proposal waiting (spec 10.4 bullet 5, line 861)', (t) => {
    const { record, engine } = setup(t);
    seedVerify(record, 'c1');
    seed(record, 'c1-t1', SYSTEM, 'task.created', { parentCaseId: 'c1', workItemId: 'w1' });
    assert.equal(engine.steps('c1').some((s) => s.action === 'ask_approval'), false);
    assert.deepEqual(engine.submit(cmd('amend', 'c1', USER, { text: 'Add partial refunds' })), {
      ok: false,
      reason: 'no proposal is waiting for approval',
    });
    assert.deepEqual(engine.submit(cmd('reject', 'c1', USER, {})), {
      ok: false,
      reason: 'no proposal is waiting for approval',
    });
    assert.equal(countOf(record, 'c1', 'evidence.amendment'), 0);
    assert.equal(countOf(record, 'c1', 'evidence.rejection'), 0);
  });

  it('amend and reject at Verify are refused with no proposal waiting when a blocker is open (spec 10.4 bullet 4, line 860)', (t) => {
    const { record, engine } = setup(t);
    seedVerify(record, 'c1');
    seed(record, 'c1', SYSTEM, 'evidence.blocker', { findingId: 'f1' });
    assert.equal(engine.steps('c1').some((s) => s.action === 'ask_approval'), false);
    assert.deepEqual(engine.submit(cmd('amend', 'c1', USER, { text: 'Add partial refunds' })), {
      ok: false,
      reason: 'no proposal is waiting for approval',
    });
    assert.deepEqual(engine.submit(cmd('reject', 'c1', USER, {})), {
      ok: false,
      reason: 'no proposal is waiting for approval',
    });
    assert.equal(countOf(record, 'c1', 'evidence.amendment'), 0);
    assert.equal(countOf(record, 'c1', 'evidence.rejection'), 0);
  });

  it('approve at Verify closes the case only when acceptanceEvidence is true, no blocker is open and no child is open (spec 10.4 bullet 3; spec 11)', (t) => {
    const guardFailed = { ok: false, reason: 'guard failed for change.outcome_accepted' };

    // No acceptance evidence: the tasks are resolved, but the evidence check has written no evidence.acceptance.
    const noEvidence = setup(t);
    seedPlanned(noEvidence.record, 'c1');
    seed(noEvidence.record, 'c1', USER, 'change.plan_approved');
    seed(noEvidence.record, 'c1', SYSTEM, 'change.tasks_resolved');
    assert.deepEqual(noEvidence.engine.submit(cmd('change.outcome_accepted', 'c1')), guardFailed);

    // A blocker is open.
    const blocked = setup(t);
    seedVerify(blocked.record, 'c1');
    seed(blocked.record, 'c1', SYSTEM, 'evidence.blocker', { findingId: 'f1' });
    assert.deepEqual(blocked.engine.submit(cmd('change.outcome_accepted', 'c1')), guardFailed);

    // A child is open.
    const withChild = setup(t);
    seedVerify(withChild.record, 'c1');
    seed(withChild.record, 'c1-t1', SYSTEM, 'task.created', { parentCaseId: 'c1', workItemId: 'w1' });
    assert.deepEqual(withChild.engine.submit(cmd('change.outcome_accepted', 'c1')), guardFailed);

    // All clear: the case closes as Resolved.
    const clear = setup(t);
    seedVerify(clear.record, 'c1');
    const result = clear.engine.submit(cmd('change.outcome_accepted', 'c1'));
    assert.equal(result.ok, true);
    assert.equal(clear.engine.state('c1').state, 'Closed');
    assert.equal(clear.engine.state('c1').closure.reason, 'Resolved');
    assert.equal(result.outcome.status, 'closed');
  });

  it('Define and Plan keep the approval options Approve, Amend and Reject (spec 10.4 bullet 4, line 860)', (t) => {
    const define = setup(t);
    seedDefine(define.record, 'c1');
    seedRequirements(define.record, 'c1');
    const defineStep = define.engine.steps('c1').find((s) => s.action === 'ask_approval');
    assert.deepEqual(defineStep.options, ['Approve', 'Amend', 'Reject']);
    assert.equal(defineStep.target, 'change.requirements_approved');

    const plan = setup(t);
    seedPlanned(plan.record, 'c2');
    const planStep = plan.engine.steps('c2').find((s) => s.action === 'ask_approval');
    assert.deepEqual(planStep.options, ['Approve', 'Amend', 'Reject']);
    assert.equal(planStep.target, 'change.plan_approved');
  });
});

describe('U10 amend in Plan (spec 10.4 bullet 2, line 858)', () => {
  it('amend in Plan writes evidence.amendment for the plan; with the refill blocked (no gauge port), the plan approval is refused by the guard (spec 10.4 bullet 2, line 858)', (t) => {
    const { record, engine } = setup(t);
    seedPlanned(record, 'c1');
    assert.equal(engine.state('c1').state, 'Plan');
    const amended = engine.submit(cmd('amend', 'c1', USER, { text: 'Split the work' }));
    assert.equal(amended.ok, true);
    const [written] = record.byCase('c1').filter((e) => e.type === 'evidence.amendment');
    assert.deepEqual(written.payload, { slot: 'plan', text: 'Split the work' });
    assert.deepEqual(written.actor, USER);
    assert.equal(engine.state('c1').state, 'Plan');
    assert.equal(engine.facts('c1').slotFilled, false);
    assert.deepEqual(engine.submit(cmd('change.plan_approved', 'c1')), { ok: false, reason: 'guard failed for change.plan_approved' });
  });
});

describe('U10 a closed case takes no command (spec 10.1 bullet 5, line 812)', () => {
  it('a change case closed by change.withdrawn refuses answer, amend and reject with "case is closed and must not open again" (spec 10.1 bullet 5, line 812)', (t) => {
    const { record, engine } = setup(t);
    seedDefine(record, 'c1');
    seed(record, 'c1', USER, 'change.withdrawn');
    assert.equal(engine.state('c1').closure.reason, 'Withdrawn');
    const closed = { ok: false, reason: 'case is closed and must not open again' };
    assert.deepEqual(engine.submit({ type: 'answer', caseId: 'c1', actor: USER, payload: { requestId: 'r-none', answer: 'yes' } }), closed);
    assert.deepEqual(engine.submit(cmd('amend', 'c1', USER, { text: 'Add partial refunds' })), closed);
    assert.deepEqual(engine.submit(cmd('reject', 'c1', USER, {})), closed);
    assert.equal(countOf(record, 'c1', 'evidence.amendment'), 0);
    assert.equal(countOf(record, 'c1', 'evidence.rejection'), 0);
  });
});

describe('U10 one question at a time (spec 10.4 bullet 5, line 861)', () => {
  // Proves: after the user approves a plan, the child task case is released and open, so the parent is blocked with no steps; the
  // child's one question is the only waiting request in the record. A submit returns one outcome object, so it can return at most
  // one waiting outcome, and this checks that the parent's outcome is not that waiting one.
  it('with a child task case open, the parent outcome is blocked and has no steps, and the child question is the only waiting request (spec 10.4 bullet 5, line 861)', (t) => {
    const { record, engine, ports } = setup(t, { portOptions: { withGauge: true } });
    // Only the child calls the propose role here (the parent's plan is seeded), so every propose call asks one question about the scope.
    ports.propose.fill = () => ({
      kind: 'ask_user',
      question: 'Which page is meant?',
      request_reason: { criterion_id: 'scope_reason_from_case_file', unknown: 'the page name' },
    });
    // Two work items: the first is released and its child asks; the second must wait until the parent is free (spec 10.4 bullet 5).
    seedPlanned(record, 'c1', [
      { id: 'w1', objective: 'first', files: [], dependsOn: [], covers: [] },
      { id: 'w2', objective: 'second', files: [], dependsOn: [], covers: [] },
    ]);
    const result = engine.submit(cmd('change.plan_approved', 'c1'));
    assert.equal(result.ok, true);
    assert.deepEqual(result.outcome, {
      status: 'blocked',
      caseId: 'c1',
      reason: 'open task case: 1 child case(s) open',
    });
    assert.deepEqual(engine.steps('c1'), []);

    const released = record.all().filter((e) => e.type === 'task.created');
    assert.deepEqual(released.map((e) => e.payload.workItemId), ['w1'], 'only the first work item is released while its child is open');
    assert.equal(engine.state(released[0].caseId).state, 'Understand', 'the child is open, waiting on its question');
    const waiting = record.all().filter((e) => e.type === 'evidence.request' && e.payload.outcome === 'waiting');
    assert.equal(waiting.length, 1, 'exactly one question is waiting in the record');
  });
});
