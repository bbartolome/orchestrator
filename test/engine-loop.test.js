import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createEngine } from '../src/engine.js';
import { openEventRecord } from '../src/event-record.js';

// Spec 6, 7.4, 9.4, 10.2, 10.3, 10.8 and 11. The advance loop runs against fake ports; the record is real.
const USER = { kind: 'user' };
const SYSTEM = { kind: 'system' };
const PROPOSE = { kind: 'role', role: 'propose' };
const TRIAGE = { kind: 'role', role: 'triage' };
const MERGE_FACTS = ['merged', 'mandatoryChecksPass', 'objectivesTested', 'inScope', 'policyTasksDone', 'handoffSent'];

const cmd = (type, caseId, actor = USER, payload = {}) => ({ type, caseId, actor, payload });
const seed = (record, caseId, actor, type, payload = {}) => record.append({ caseId, actor, type, payload });
const countOf = (record, caseId, type) => record.byCase(caseId).filter((e) => e.type === type).length;

function tmpDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'orch-engine-loop-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function lastTransition(record, caseId) {
  return record.byCase(caseId).filter((e) => /^(change|task)\./.test(e.type)).at(-1)?.type ?? null;
}

// Fake ports. The code port finishes each phase by reading the case's last transition.
function fakePorts(record, { plan = [{ id: 'w1', objective: 'first' }, { id: 'w2', objective: 'second' }], selfCheckPasses = true, merges = true } = {}) {
  const calls = { triage: 0, propose: 0, code: 0 };
  return {
    calls,
    triage: {
      choose: ({ candidates }) => {
        calls.triage += 1;
        return { model: 'fake-triage', choice: candidates[0] };
      },
    },
    propose: {
      fill: ({ step }) => {
        calls.propose += 1;
        if (Array.isArray(step.targets)) return { event: { type: 'task.scope_recorded', payload: {} } };
        if (step.slot === 'plan') return { value: 'plan', workItems: plan };
        return { value: 'requirements' };
      },
    },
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
  const engine = createEngine({ record, ports, ...engineOptions });
  return { dir, record, ports, engine };
}

// Seeds a change case through plan approval, with the plan in its record. Nothing advances.
function seedPlanned(record, caseId, workItems = [{ id: 'w1', objective: 'first' }]) {
  seed(record, caseId, USER, 'change.created');
  seed(record, caseId, USER, 'change.accepted');
  seed(record, caseId, SYSTEM, 'evidence.slot_filled', { slot: 'requirements' });
  seed(record, caseId, USER, 'change.requirements_approved');
  seed(record, caseId, SYSTEM, 'evidence.plan', { workItems });
  seed(record, caseId, SYSTEM, 'evidence.slot_filled', { slot: 'plan' });
}

// Ports whose child cannot record its scope: the event names another parent, so the child stays
// open in Understand, blocked. Its parent then has an open child and no legal step.
function blockedChildPorts(record) {
  const base = fakePorts(record);
  return {
    ...base,
    propose: {
      fill: (arg) => {
        if (Array.isArray(arg.step.targets)) {
          return { event: { type: 'task.scope_recorded', payload: { parentCaseId: 'other' } } };
        }
        return base.propose.fill(arg);
      },
    },
  };
}

describe('engine loop: retries, the Integrate cap and the step budget (spec 9.4, 10.3, 6)', () => {
  it('retries: with a self check that always fails, the default limit gives exactly 3 self checks, then task.retries_exhausted (SELF_CHECK_MAX_RETRIES)', (t) => {
    const { record, engine } = setup(t, { portOptions: { selfCheckPasses: false } });
    seed(record, 'k1', SYSTEM, 'task.created', { parentCaseId: 'c1', workItemId: 'w1' });
    const result = engine.submit(cmd('task.scope_recorded', 'k1', PROPOSE));
    assert.deepEqual(result.outcome, { status: 'closed', caseId: 'k1', reason: 'Escalated' });
    assert.equal(countOf(record, 'k1', 'evidence.self_check'), 3);
    assert.equal(countOf(record, 'k1', 'task.check_failed'), 2);
    assert.equal(countOf(record, 'k1', 'task.retries_exhausted'), 1);
  });

  it('retries: with selfCheckMaxRetries 0 the first failure closes the task after 1 self check', (t) => {
    const { record, engine } = setup(t, {
      engineOptions: { selfCheckMaxRetries: 0 },
      portOptions: { selfCheckPasses: false },
    });
    seed(record, 'k1', SYSTEM, 'task.created', { parentCaseId: 'c1', workItemId: 'w1' });
    const result = engine.submit(cmd('task.scope_recorded', 'k1', PROPOSE));
    assert.deepEqual(result.outcome, { status: 'closed', caseId: 'k1', reason: 'Escalated' });
    assert.equal(countOf(record, 'k1', 'evidence.self_check'), 1);
    assert.equal(countOf(record, 'k1', 'task.check_failed'), 0);
    assert.equal(countOf(record, 'k1', 'task.retries_exhausted'), 1);
  });

  it('Integrate cap: code work stops after integrateMaxAttempts runs and blocks; attempts before the entry into Integrate do not count (INTEGRATE_MAX_ATTEMPTS)', (t) => {
    const { record, ports, engine } = setup(t, { portOptions: { merges: false } });
    seed(record, 'k1', SYSTEM, 'task.created', { parentCaseId: 'c1', workItemId: 'w1' });
    seed(record, 'k1', PROPOSE, 'task.scope_recorded');
    seed(record, 'k1', SYSTEM, 'task.change_complete');
    seed(record, 'k1', SYSTEM, 'evidence.self_check', { passed: true });
    for (let i = 0; i < 3; i += 1) seed(record, 'k1', SYSTEM, 'evidence.attempt', { step: 'work', state: 'Integrate' });
    const result = engine.submit(cmd('task.checks_passed', 'k1', SYSTEM));
    assert.deepEqual(result.outcome, { status: 'blocked', caseId: 'k1', reason: 'integrate attempts exhausted' });
    assert.equal(ports.calls.code, 3);
    assert.equal(result.events.filter((e) => e.type === 'evidence.attempt').length, 3);
    assert.equal(result.events.filter((e) => e.type === 'evidence.attempts_exhausted').length, 1);
    assert.equal(engine.state('k1').state, 'Integrate');
  });

  it('the step budget stops a loop with outcome stopped: code work that never finishes repeats in Implement until 200 steps (spec 6)', (t) => {
    const record = openEventRecord(tmpDir(t));
    const ports = { ...fakePorts(record), code: { run: () => ({ done: false, evidence: [] }) } };
    const engine = createEngine({ record, ports });
    seedPlanned(record, 'c1');
    seed(record, 'c1', USER, 'change.plan_approved');
    const result = engine.submit(cmd('task.created', 'k1', SYSTEM, { parentCaseId: 'c1', workItemId: 'w1' }));
    assert.equal(result.ok, true);
    assert.equal(result.outcome.status, 'stopped');
    assert.match(result.outcome.reason, /step budget of 200/);
    assert.equal(engine.state('k1').state, 'Implement');
    // Step 1 is the Understand fill; steps 2 to 200 are the code runs.
    assert.equal(countOf(record, 'k1', 'evidence.attempt'), 199);
  });
});

describe('engine loop: evidence, escalation and release (spec 7.4, 10.1)', () => {
  it('evidence.* events do not break foldCase, and facts from evidence before the state entry are ignored', (t) => {
    const { record, engine } = setup(t);
    seed(record, 'k1', SYSTEM, 'task.created', { parentCaseId: 'c1', workItemId: 'w1' });
    seed(record, 'k1', SYSTEM, 'evidence.scope', { outOfScope: true });
    seed(record, 'k1', PROPOSE, 'task.scope_recorded');
    assert.equal(engine.state('k1').state, 'Implement');
    assert.equal(engine.facts('k1').outOfScope, false);
    seed(record, 'k1', SYSTEM, 'evidence.scope', { outOfScope: true });
    assert.equal(engine.facts('k1').outOfScope, true);
    assert.deepEqual(engine.steps('k1'), [{ action: 'close', target: 'task.scope_violation' }]);
  });

  it('an abandoned child does not set childEscalated; a child closed Escalated by task.escalated does (legal-steps.js:44-47)', (t) => {
    const { record, engine } = setup(t);
    seedPlanned(record, 'pa');
    seed(record, 'pa', USER, 'change.plan_approved');
    seed(record, 'pa-k', SYSTEM, 'task.created', { parentCaseId: 'pa', workItemId: 'w1' });
    seed(record, 'pa-k', TRIAGE, 'task.abandoned');
    assert.equal(engine.facts('pa').openChildren, 0);
    assert.equal(engine.facts('pa').childEscalated, false);

    seedPlanned(record, 'pe');
    seed(record, 'pe', USER, 'change.plan_approved');
    seed(record, 'pe-k', SYSTEM, 'task.created', { parentCaseId: 'pe', workItemId: 'w1' });
    seed(record, 'pe-k', TRIAGE, 'task.escalated');
    assert.equal(engine.facts('pe').childEscalated, true);
  });

  it('a child closed Escalated by retries_exhausted sends the parent back to Plan with change.task_escalated (legal-steps.js:44-47)', (t) => {
    const { record, engine } = setup(t, {
      engineOptions: { selfCheckMaxRetries: 0 },
      portOptions: { selfCheckPasses: false, plan: [{ id: 'w1', objective: 'first' }] },
    });
    engine.submit(cmd('change.created', 'c1'));
    engine.submit(cmd('change.accepted', 'c1'));
    engine.submit(cmd('change.requirements_approved', 'c1'));
    const execute = engine.submit(cmd('change.plan_approved', 'c1'));
    assert.equal(execute.outcome.status, 'waiting');
    assert.equal(execute.outcome.step.target, 'change.plan_approved');
    assert.equal(engine.state('c1').state, 'Plan');
    assert.equal(countOf(record, 'c1', 'change.task_escalated'), 1);
    const [released] = record.all().filter((e) => e.type === 'task.created');
    assert.equal(engine.state(released.caseId).state, 'Closed');
    assert.equal(engine.state(released.caseId).closure.reason, 'Escalated');
  });

  it('a replanned work item is released again in the new Execute entry, and the parent waits while that child is open (spec 7.4; pendingWorkItem counts from the entry)', (t) => {
    const record = openEventRecord(tmpDir(t));
    const base = fakePorts(record, { plan: [{ id: 'w1', objective: 'first' }], selfCheckPasses: false });
    let scopes = 0;
    const ports = {
      ...base,
      propose: {
        fill: (arg) => {
          if (Array.isArray(arg.step.targets)) {
            scopes += 1;
            // The second child cannot record its scope, so it stays open in Understand.
            if (scopes === 2) return { event: { type: 'task.scope_recorded', payload: { parentCaseId: 'other' } } };
          }
          return base.propose.fill(arg);
        },
      },
    };
    const engine = createEngine({ record, ports, selfCheckMaxRetries: 0 });
    engine.submit(cmd('change.created', 'c1'));
    engine.submit(cmd('change.accepted', 'c1'));
    engine.submit(cmd('change.requirements_approved', 'c1'));
    engine.submit(cmd('change.plan_approved', 'c1'));
    assert.equal(countOf(record, 'c1', 'change.task_escalated'), 1);
    assert.equal(engine.state('c1').state, 'Plan');

    const replan = engine.submit(cmd('change.plan_approved', 'c1'));
    assert.equal(replan.ok, true);
    assert.deepEqual(replan.events.filter((e) => e.type === 'task.created').map((e) => e.payload.workItemId), ['w1']);
    assert.equal(replan.events.some((e) => e.type === 'change.tasks_resolved'), false);
    assert.equal(engine.state('c1').state, 'Execute');
    assert.equal(engine.facts('c1').openChildren, 1);
    assert.deepEqual(replan.outcome, { status: 'blocked', caseId: 'c1', reason: 'open task case: 1 child case(s) open' });
  });

  it('an approved plan with two work items releases two task.created events with distinct workItemIds (spec 7.4)', (t) => {
    const { engine } = setup(t);
    engine.submit(cmd('change.created', 'c1'));
    engine.submit(cmd('change.accepted', 'c1'));
    engine.submit(cmd('change.requirements_approved', 'c1'));
    const approved = engine.submit(cmd('change.plan_approved', 'c1'));
    const released = approved.events.filter((e) => e.type === 'task.created');
    assert.deepEqual(released.map((e) => e.payload.workItemId), ['w1', 'w2']);
    assert.equal(new Set(released.map((e) => e.caseId)).size, 2);
    assert.deepEqual(released.map((e) => e.payload.parentCaseId), ['c1', 'c1']);
    assert.equal(approved.outcome.status, 'waiting');
    assert.equal(approved.outcome.step.target, 'change.outcome_accepted');
  });
});

describe('engine loop: release gate and port output (spec 7.4, 10.2, 10.4)', () => {
  it('a task.created is refused for an unknown parent or a work item outside the approved plan, whatever the actor (spec 7.4, 10.4)', (t) => {
    const { record, engine } = setup(t);
    seedPlanned(record, 'c1');
    seed(record, 'c1', USER, 'change.plan_approved');
    const before = record.all().length;
    assert.deepEqual(engine.submit(cmd('task.created', 'k5', SYSTEM, { parentCaseId: 'c1', workItemId: 'zzz' })), {
      ok: false,
      reason: 'workItemId is not in the approved plan of the parent case',
    });
    assert.deepEqual(engine.submit(cmd('task.created', 'k6', SYSTEM, { parentCaseId: 'nope', workItemId: 'w1' })), {
      ok: false,
      reason: 'parentCaseId does not name a change case',
    });
    assert.equal(record.all().length, before);
  });

  it('a release is refused unless the parent is in Execute and can release now, and accepted in Execute with a pending item (spec 7.4, 10.2)', (t) => {
    const { record, engine } = setup(t);
    const refusal = 'work items are released only while the parent is in Execute';
    // Plan: the slot is filled but the plan is not approved.
    seedPlanned(record, 'c1');
    assert.deepEqual(engine.submit(cmd('task.created', 'k1', USER, { parentCaseId: 'c1', workItemId: 'w1' })), {
      ok: false,
      reason: refusal,
    });
    // Verify: the only item was released and abandoned, and the parent reached tasks_resolved.
    seedPlanned(record, 'c2');
    seed(record, 'c2', USER, 'change.plan_approved');
    seed(record, 'k2', SYSTEM, 'task.created', { parentCaseId: 'c2', workItemId: 'w1' });
    seed(record, 'k2', TRIAGE, 'task.abandoned');
    seed(record, 'c2', SYSTEM, 'change.tasks_resolved');
    assert.equal(engine.state('c2').state, 'Verify');
    assert.deepEqual(engine.submit(cmd('task.created', 'k3', USER, { parentCaseId: 'c2', workItemId: 'w1' })), {
      ok: false,
      reason: refusal,
    });
    // Closed: the parent was withdrawn.
    engine.submit(cmd('change.created', 'c3'));
    assert.equal(engine.submit(cmd('change.withdrawn', 'c3')).outcome.status, 'closed');
    assert.deepEqual(engine.submit(cmd('task.created', 'k4', USER, { parentCaseId: 'c3', workItemId: 'w1' })), {
      ok: false,
      reason: refusal,
    });
    // Execute with a pending item: accepted.
    seedPlanned(record, 'c4');
    seed(record, 'c4', USER, 'change.plan_approved');
    const accepted = engine.submit(cmd('task.created', 'k5', USER, { parentCaseId: 'c4', workItemId: 'w1' }));
    assert.equal(accepted.ok, true);
    assert.equal(accepted.events[0].type, 'task.created');
    assert.equal(accepted.events[0].caseId, 'k5');
  });

  it('a duplicate or unknown work item in a user task.created is refused in Execute (spec 7.4)', (t) => {
    const { record, engine } = setup(t);
    seedPlanned(record, 'c1', [{ id: 'w1', objective: 'first' }, { id: 'w2', objective: 'second' }]);
    seed(record, 'c1', USER, 'change.plan_approved');
    seed(record, 'k1', SYSTEM, 'task.created', { parentCaseId: 'c1', workItemId: 'w1' });
    seed(record, 'k1', TRIAGE, 'task.abandoned');
    assert.deepEqual(engine.submit(cmd('task.created', 'k9', USER, { parentCaseId: 'c1', workItemId: 'w1' })), {
      ok: false,
      reason: 'workItemId is already released under the parent case',
    });
    assert.deepEqual(engine.submit(cmd('task.created', 'k9', USER, { parentCaseId: 'c1', workItemId: 'w9' })), {
      ok: false,
      reason: 'workItemId is not in the approved plan of the parent case',
    });
  });

  it('a plan is written before its slot is marked filled, so a failed slot_filled write leaves the slot unfilled (engine fillSlot)', (t) => {
    const real = openEventRecord(tmpDir(t));
    const record = {
      all: () => real.all(),
      byCase: (caseId) => real.byCase(caseId),
      append: (input) => {
        if (input.type === 'evidence.slot_filled' && input.payload.slot === 'plan') throw new Error('write failed');
        return real.append(input);
      },
    };
    const engine = createEngine({ record, ports: fakePorts(real) });
    engine.submit(cmd('change.created', 'c1'));
    engine.submit(cmd('change.accepted', 'c1'));
    assert.throws(() => engine.submit(cmd('change.requirements_approved', 'c1')), /write failed/);
    assert.equal(countOf(real, 'c1', 'evidence.plan'), 1);
    assert.equal(countOf(real, 'c1', 'evidence.slot_filled'), 1);
    assert.equal(engine.state('c1').state, 'Plan');
    assert.equal(engine.facts('c1').slotFilled, false);
  });

  it('the code port may write only the evidence of its state: evidence.plan in SelfCheck is refused with TypeError before any write (spec 10.2 bullet 8)', (t) => {
    const record = openEventRecord(tmpDir(t));
    const base = fakePorts(record);
    const ports = {
      ...base,
      code: {
        run: ({ step }) => (step.target === 'task.change_complete'
          ? { done: true, evidence: [] }
          : { done: true, evidence: [{ type: 'evidence.plan', payload: { workItems: [] } }] }),
      },
    };
    const engine = createEngine({ record, ports });
    seedPlanned(record, 'c1');
    seed(record, 'c1', USER, 'change.plan_approved');
    assert.throws(
      () => engine.submit(cmd('task.created', 'k1', SYSTEM, { parentCaseId: 'c1', workItemId: 'w1' })),
      (err) => err instanceof TypeError && /evidence\.plan in state SelfCheck/.test(err.message),
    );
    assert.equal(countOf(record, 'k1', 'evidence.plan'), 0);
    assert.equal(countOf(record, 'k1', 'evidence.self_check'), 0);
  });

  it('a propose event whose type is outside the step targets is refused with TypeError (spec 10.2 bullet 5)', (t) => {
    const record = openEventRecord(tmpDir(t));
    const ports = { ...fakePorts(record), propose: { fill: () => ({ event: { type: 'task.checks_passed', payload: {} } }) } };
    const engine = createEngine({ record, ports });
    seedPlanned(record, 'c1');
    seed(record, 'c1', USER, 'change.plan_approved');
    assert.throws(
      () => engine.submit(cmd('task.created', 'k1', SYSTEM, { parentCaseId: 'c1', workItemId: 'w1' })),
      (err) => err instanceof TypeError && /step targets/.test(err.message),
    );
    assert.equal(countOf(record, 'k1', 'task.checks_passed'), 0);
    assert.equal(engine.state('k1').state, 'Understand');
  });
});

describe('engine loop: guards, block reasons and restart (spec 10.1, 10.8, 11)', () => {
  it('an open blocker makes change.outcome_accepted refused, and evidence.blocker_cleared allows it', (t) => {
    const { record, engine } = setup(t);
    seedPlanned(record, 'c1');
    seed(record, 'c1', USER, 'change.plan_approved');
    seed(record, 'k1', SYSTEM, 'task.created', { parentCaseId: 'c1', workItemId: 'w1' });
    seed(record, 'k1', TRIAGE, 'task.abandoned');
    seed(record, 'c1', SYSTEM, 'change.tasks_resolved');
    seed(record, 'c1', SYSTEM, 'evidence.acceptance', { passed: true });
    seed(record, 'c1', SYSTEM, 'evidence.blocker', { findingId: 'f1' });
    const before = record.all().length;
    assert.deepEqual(engine.submit(cmd('change.outcome_accepted', 'c1')), {
      ok: false,
      reason: 'guard failed for change.outcome_accepted',
    });
    assert.equal(record.all().length, before);
    seed(record, 'c1', SYSTEM, 'evidence.blocker_cleared', { findingId: 'f1' });
    const accepted = engine.submit(cmd('change.outcome_accepted', 'c1'));
    assert.equal(accepted.ok, true);
    assert.deepEqual(accepted.outcome, { status: 'closed', caseId: 'c1', reason: 'Resolved' });
  });

  it('when no step is legal in a change case with an open child, outcome blocked has the blockReason text (spec 10.8)', (t) => {
    const record = openEventRecord(tmpDir(t));
    const engine = createEngine({ record, ports: blockedChildPorts(record) });
    seedPlanned(record, 'c1');
    const result = engine.submit(cmd('change.plan_approved', 'c1'));
    assert.equal(countOf(record, 'c1', 'task.created'), 0);
    assert.equal(result.events.filter((e) => e.type === 'task.created').length, 1);
    assert.deepEqual(result.outcome, {
      status: 'blocked',
      caseId: 'c1',
      reason: 'open task case: 1 child case(s) open',
    });
  });

  it('a parent does not close while a child is open (NO_OPEN guard via checkEvent; spec 10.1)', (t) => {
    const record = openEventRecord(tmpDir(t));
    const engine = createEngine({ record, ports: blockedChildPorts(record) });
    seedPlanned(record, 'c1');
    engine.submit(cmd('change.plan_approved', 'c1'));
    const before = record.all().length;
    assert.deepEqual(engine.submit(cmd('change.withdrawn', 'c1')), {
      ok: false,
      reason: 'guard failed for change.withdrawn',
    });
    assert.deepEqual(engine.submit(cmd('change.not_feasible', 'c1')), {
      ok: false,
      reason: 'guard failed for change.not_feasible',
    });
    assert.equal(record.all().length, before);
  });

  it('restart: a fresh engine on the same store directory returns the same state, facts and steps (spec 10.1; spec 12 decision 1)', (t) => {
    const dir = tmpDir(t);
    const record = openEventRecord(dir);
    const engine = createEngine({ record, ports: blockedChildPorts(record) });
    engine.submit(cmd('change.created', 'c2'));
    engine.submit(cmd('change.accepted', 'c2'));
    seedPlanned(record, 'c1');
    engine.submit(cmd('change.plan_approved', 'c1'));
    const childId = record.all().find((e) => e.type === 'task.created').caseId;

    const again = createEngine({ record: openEventRecord(dir), ports: blockedChildPorts(record) });
    for (const caseId of ['c1', 'c2', childId]) {
      assert.deepEqual(again.state(caseId), engine.state(caseId));
      assert.deepEqual(again.facts(caseId), engine.facts(caseId));
      assert.deepEqual(again.steps(caseId), engine.steps(caseId));
    }
    assert.equal(again.state('c2').state, 'Define');
    assert.equal(again.state(childId).state, 'Understand');
  });
});
