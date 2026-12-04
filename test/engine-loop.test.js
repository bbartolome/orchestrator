import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createEngine, runGauge } from '../src/engine.js';
import { openEventRecord } from '../src/event-record.js';
import { getSlotDefinitions } from '../src/slot-contracts.js';

// Spec 6, 7.3, 7.4, 9.2, 9.3, 9.4, 10.2, 10.3, 10.8 and 11. The advance loop runs against fake ports; the record is real.
// U6: each slot with a gauge criterion is blocked by the gauge seam after its code criteria pass, so no fill writes
// in these tests. A test that needs a case past a fill seeds the evidence, or submits a structured command.
const USER = { kind: 'user' };
const SYSTEM = { kind: 'system' };
const PROPOSE = { kind: 'role', role: 'propose' };
const TRIAGE = { kind: 'role', role: 'triage' };
const MERGE_FACTS = ['merged', 'mandatoryChecksPass', 'objectivesTested', 'inScope', 'policyTasksDone', 'handoffSent'];

const cmd = (type, caseId, actor = USER, payload = {}) => ({ type, caseId, actor, payload });
const seed = (record, caseId, actor, type, payload = {}) => record.append({ caseId, actor, type, payload });
const countOf = (record, caseId, type) => record.byCase(caseId).filter((e) => e.type === type).length;
const typesOf = (events) => events.map((e) => e.type);

function tmpDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'orch-engine-loop-'));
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
} = {}) {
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
  const engine = createEngine({ record, ports, ...engineOptions });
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

// ---- Propose replies and scripted ports (spec 7.3, 10.2 bullet 8, 10.3) ----

// An answer reply (spec 7.3).
const answer = (body) => ({ kind: 'answer', body });
// A plan work item literal with every key the plan body needs (spec 9.2).
const item = (id, { files = [], dependsOn = [], covers = [] } = {}) => ({ id, objective: `do ${id}`, files, dependsOn, covers });
const planReply = (...items) => answer({ workItems: items });
// Passes every plan code criterion when the graph has a.js and r1 is a requirement.
const PASSING = planReply(item('w1', { files: ['a.js'], covers: ['r1'] }));
// Fails plan_files_in_graph when the graph lacks x.js.
const MISSING_FILE = planReply(item('w1', { files: ['x.js'], covers: ['r1'] }));
const GRAPH_WITHOUT_X = { hasFile: (p) => p !== 'x.js' };
// The three non-answer replies, each with the fields its envelope needs (spec 7.3).
const NON_ANSWERS = {
  ask_user: {
    kind: 'ask_user',
    question: 'Which page is meant?',
    request_reason: { criterion_id: 'plan_files_in_graph', unknown: 'the page name' },
  },
  tool_request: {
    kind: 'tool_request',
    tool: 'search_graph',
    arguments: { query: 'page' },
    request_reason: { criterion_id: 'plan_files_in_graph', unknown: 'the file list' },
  },
  not_possible: { kind: 'not_possible', reason: 'The page is not in the context pack.', question: 'Which page is meant?' },
};

// Ports whose propose role gives its replies in order; the last reply repeats. Every call's argument is kept.
function scripted(record, replies, graph = { hasFile: () => true }) {
  const fillArgs = [];
  const ports = {
    ...fakePorts(record),
    graph,
    propose: {
      fill: (arg) => {
        fillArgs.push(arg);
        return replies[Math.min(fillArgs.length, replies.length) - 1];
      },
    },
  };
  return { ports, fillArgs };
}

// A change case in Define, with its created and accepted events. Its requirements evidence is seeded separately.
function seedDefine(record, caseId) {
  seed(record, caseId, USER, 'change.created');
  seed(record, caseId, USER, 'change.accepted');
}

// Requirements evidence with the requirement ids that the plan criteria read (spec 9.2).
// The engine itself never writes requirementIds in U6: the gauge seam blocks the write (see the requirements test).
function seedRequirements(record, caseId, requirementIds = ['r1']) {
  seed(record, caseId, SYSTEM, 'evidence.slot_filled', { slot: 'requirements', requirementIds });
}

const countPlanSlots = (record, caseId) => record.byCase(caseId)
  .filter((e) => e.type === 'evidence.slot_filled' && e.payload.slot === 'plan').length;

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
    // The scope is recorded by a structured command, so the child is in Implement with no fill to run.
    seed(record, 'k1', SYSTEM, 'task.created', { parentCaseId: 'c1', workItemId: 'w1' });
    const result = engine.submit(cmd('task.scope_recorded', 'k1', PROPOSE));
    assert.equal(result.ok, true);
    assert.equal(result.outcome.status, 'stopped');
    assert.match(result.outcome.reason, /step budget of 200/);
    assert.equal(engine.state('k1').state, 'Implement');
    // Steps 1 to 200 are all code runs in Implement, one evidence.attempt each.
    assert.equal(countOf(record, 'k1', 'evidence.attempt'), 200);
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
      portOptions: { selfCheckPasses: false },
    });
    seedPlanned(record, 'c1');
    const approved = engine.submit(cmd('change.plan_approved', 'c1'));
    const [child] = approved.events.filter((e) => e.type === 'task.created');
    // The child is open in Understand, where the gauge blocks its scope fill (U6). A structured scope command moves
    // it on to its self check, which fails, and the retries are used up. The parent's plan fill on re-entry is blocked
    // by the U6 seam too, so the test does not assert on that outcome.
    engine.submit(cmd('task.scope_recorded', child.caseId, PROPOSE));
    assert.equal(engine.state(child.caseId).state, 'Closed');
    assert.equal(engine.state(child.caseId).closure.reason, 'Escalated');
    assert.equal(engine.state('c1').state, 'Plan');
    assert.equal(countOf(record, 'c1', 'change.task_escalated'), 1);
  });

  it('a replanned work item is released again in the new Execute entry, and the parent waits while that child is open (spec 7.4; pendingWorkItem counts from the entry)', (t) => {
    const { record, engine } = setup(t, {
      engineOptions: { selfCheckMaxRetries: 0 },
      portOptions: { selfCheckPasses: false },
    });
    seedPlanned(record, 'c1');
    const first = engine.submit(cmd('change.plan_approved', 'c1'));
    const [firstChild] = first.events.filter((e) => e.type === 'task.created');
    engine.submit(cmd('task.scope_recorded', firstChild.caseId, PROPOSE));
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

  it('an approved plan with two work items releases two task.created events with distinct workItemIds, one at a time, and the parent reaches its outcome once both children are closed (spec 7.4; spec 5.1 line 141)', (t) => {
    const { record, engine } = setup(t);
    seedPlanned(record, 'c1', [
      { id: 'w1', objective: 'first', files: [], dependsOn: [], covers: [] },
      { id: 'w2', objective: 'second', files: [], dependsOn: [], covers: [] },
    ]);
    const approved = engine.submit(cmd('change.plan_approved', 'c1'));
    const [first] = approved.events.filter((e) => e.type === 'task.created');
    assert.equal(first.payload.workItemId, 'w1');
    // The change case is blocked while its child is open (spec 5.1 line 141), so w2 is not released yet.
    // The child is open in Understand, where the gauge blocks its scope fill (U6).
    assert.deepEqual(approved.outcome, { status: 'blocked', caseId: 'c1', reason: 'open task case: 1 child case(s) open' });
    // Closing the first child releases the second work item in the same run.
    const closed = engine.submit(cmd('task.abandoned', first.caseId, TRIAGE));
    const [second] = closed.events.filter((e) => e.type === 'task.created');
    assert.equal(second.payload.workItemId, 'w2');
    assert.equal(second.payload.parentCaseId, 'c1');
    assert.notEqual(second.caseId, first.caseId);
    assert.deepEqual(record.all().filter((e) => e.type === 'task.created').map((e) => e.payload.workItemId), ['w1', 'w2']);
    // With no open child the parent runs its evidence check, and then asks for the outcome approval.
    engine.submit(cmd('task.abandoned', second.caseId, TRIAGE));
    assert.equal(engine.state('c1').state, 'Verify');
    assert.deepEqual(engine.steps('c1').map((s) => s.target), ['change.outcome_accepted']);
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
    seedPlanned(record, 'c1', [
      { id: 'w1', objective: 'first', files: [], dependsOn: [], covers: [] },
      { id: 'w2', objective: 'second', files: [], dependsOn: [], covers: [] },
    ]);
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

  it('a plan answer that the gauge blocks writes no plan and no slot_filled, so Plan stays unfilled (engine fillSlot; the write order waits for U7)', (t) => {
    // The write order (evidence.plan before evidence.slot_filled, spec 9.4) is reached only after the gauge passes,
    // and U6 never passes it. That order test waits for U7.
    const record = openEventRecord(tmpDir(t));
    const { ports } = scripted(record, [PASSING]);
    const engine = createEngine({ record, ports });
    seedDefine(record, 'c1');
    seedRequirements(record, 'c1');
    const result = engine.submit(cmd('change.requirements_approved', 'c1'));
    assert.deepEqual(result.outcome, {
      status: 'blocked',
      caseId: 'c1',
      reason: 'gauge criteria not available (U7): plan_verifiable, plan_single_purpose, plan_no_extra_scope',
    });
    assert.deepEqual(typesOf(result.events), ['change.requirements_approved']);
    assert.equal(countOf(record, 'c1', 'evidence.plan'), 0);
    assert.equal(countPlanSlots(record, 'c1'), 0);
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
    // The child is seeded open in Understand; its scope comes from a structured command, since the gauge blocks the fill.
    seed(record, 'k1', SYSTEM, 'task.created', { parentCaseId: 'c1', workItemId: 'w1' });
    assert.throws(
      () => engine.submit(cmd('task.scope_recorded', 'k1', PROPOSE)),
      (err) => err instanceof TypeError && /evidence\.plan in state SelfCheck/.test(err.message),
    );
    assert.equal(countOf(record, 'k1', 'evidence.plan'), 0);
    assert.equal(countOf(record, 'k1', 'evidence.self_check'), 0);
  });

  it('a propose event whose type is outside the step targets is refused with TypeError (spec 10.2 bullet 5)', (t) => {
    const record = openEventRecord(tmpDir(t));
    const ports = {
      ...fakePorts(record),
      propose: { fill: () => answer({ event: 'task.checks_passed', payload: {} }) },
    };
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
    // In U6 the child's scope fill is blocked by the gauge, so the child stays open in Understand.
    const record = openEventRecord(tmpDir(t));
    const engine = createEngine({ record, ports: fakePorts(record) });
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
    const engine = createEngine({ record, ports: fakePorts(record) });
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
    const engine = createEngine({ record, ports: fakePorts(record) });
    engine.submit(cmd('change.created', 'c2'));
    engine.submit(cmd('change.accepted', 'c2'));
    seedPlanned(record, 'c1');
    engine.submit(cmd('change.plan_approved', 'c1'));
    const childId = record.all().find((e) => e.type === 'task.created').caseId;

    const again = createEngine({ record: openEventRecord(dir), ports: fakePorts(record) });
    for (const caseId of ['c1', 'c2', childId]) {
      assert.deepEqual(again.state(caseId), engine.state(caseId));
      assert.deepEqual(again.facts(caseId), engine.facts(caseId));
      assert.deepEqual(again.steps(caseId), engine.steps(caseId));
    }
    assert.equal(again.state('c2').state, 'Define');
    assert.equal(again.state(childId).state, 'Understand');
  });
});

describe('engine loop: propose envelopes (spec 7.3, 10.2 bullet 8, 10.3)', () => {
  it('a propose reply with no kind makes submit throw TypeError and appends no event from the reply (spec 7.3, 10.2 bullet 8)', (t) => {
    const record = openEventRecord(tmpDir(t));
    const { ports } = scripted(record, [{ body: { requirements: [{ id: 'r1', text: 'The page loads.' }] } }]);
    const engine = createEngine({ record, ports });
    seed(record, 'c1', USER, 'change.created');
    const before = record.all().length;
    assert.throws(
      () => engine.submit(cmd('change.accepted', 'c1')),
      (err) => err instanceof TypeError && /reply\.kind/.test(err.message),
    );
    // The command's own event is written before the reply is read. The reply writes nothing.
    assert.deepEqual(typesOf(record.all().slice(before)), ['change.accepted']);
  });

  for (const [kind, reply] of Object.entries(NON_ANSWERS)) {
    it(`a ${kind} reply to the plan slot waits with no write; a later fill starts a fresh local count, since the durable budget is U8 (spec 7.3, 10.2 bullet 8, 10.3)`, (t) => {
      const record = openEventRecord(tmpDir(t));
      const { ports, fillArgs } = scripted(record, [reply, MISSING_FILE], GRAPH_WITHOUT_X);
      const engine = createEngine({ record, ports });
      seedDefine(record, 'c1');
      seedRequirements(record, 'c1');
      // A seeded child is the handle for the second fill. Its event enqueues its parent, and so the parent's Plan is filled again.
      seed(record, 'k1', SYSTEM, 'task.created', { parentCaseId: 'c1', workItemId: 'w1' });
      const before = record.all().length;
      const waiting = engine.submit(cmd('change.requirements_approved', 'c1'));
      assert.equal(waiting.ok, true);
      assert.equal(waiting.outcome.status, 'waiting');
      assert.equal(waiting.outcome.envelope.kind, kind);
      assert.deepEqual(typesOf(waiting.events), ['change.requirements_approved']);
      assert.equal(record.all().length, before + 1);
      assert.equal(fillArgs.length, 1);
      assert.equal(engine.state('c1').state, 'Plan');

      engine.submit(cmd('task.abandoned', 'k1', TRIAGE));
      // The second fill gets three answers, each failing: the third is the cap. Only the second and third carry a coach.
      assert.equal(fillArgs.length, 4);
      assert.equal(fillArgs[1].coach, undefined);
      assert.equal(fillArgs[2].coach.criterionId, 'plan_files_in_graph');
      assert.equal(fillArgs[3].coach.criterionId, 'plan_files_in_graph');
      assert.equal(countOf(record, 'c1', 'evidence.plan'), 0);
    });
  }
});

describe('engine loop: the gauge seam and the plan code criteria (spec 9.3, 10.3; U6)', () => {
  it('a requirements answer that passes its code criteria is blocked by the gauge seam, with no write (spec 9.3, 10.3; U6)', (t) => {
    // The requirements write, with requirementIds on evidence.slot_filled, is never reached by an engine test in U6:
    // the gauge seam blocks before writeAnswer runs. That test waits for U7.
    const { record, engine, ports } = setup(t);
    seed(record, 'c1', USER, 'change.created');
    const before = record.all().length;
    const result = engine.submit(cmd('change.accepted', 'c1'));
    assert.deepEqual(result.outcome, {
      status: 'blocked',
      caseId: 'c1',
      reason: 'gauge criteria not available (U7): requirements_testable',
    });
    assert.deepEqual(typesOf(result.events), ['change.accepted']);
    assert.equal(record.all().length, before + 1);
    assert.equal(ports.calls.propose, 1);
  });

  it('a scope answer is blocked by the gauge seam, with no write (spec 9.3 scope_reason_from_case_file, 10.3; U6)', (t) => {
    const { record, engine, ports } = setup(t);
    seedPlanned(record, 'c1');
    seed(record, 'c1', USER, 'change.plan_approved');
    const before = record.all().length;
    // The release opens the child in Understand. Its scope fill is the step that the gauge blocks.
    const result = engine.submit(cmd('task.created', 'k1', SYSTEM, { parentCaseId: 'c1', workItemId: 'w1' }));
    assert.deepEqual(result.outcome, {
      status: 'blocked',
      caseId: 'k1',
      reason: 'gauge criteria not available (U7): scope_reason_from_case_file',
    });
    assert.deepEqual(typesOf(result.events), ['task.created']);
    assert.equal(record.all().length, before + 1);
    assert.equal(ports.calls.propose, 1);
  });

  it('a plan answer that passes its code criteria is blocked by the gauge seam, naming its three gauge criteria, with no write (spec 9.3, 10.3; U6)', (t) => {
    const record = openEventRecord(tmpDir(t));
    const { ports, fillArgs } = scripted(record, [PASSING]);
    const engine = createEngine({ record, ports });
    seedDefine(record, 'c1');
    seedRequirements(record, 'c1');
    const before = record.all().length;
    const result = engine.submit(cmd('change.requirements_approved', 'c1'));
    assert.deepEqual(result.outcome, {
      status: 'blocked',
      caseId: 'c1',
      reason: 'gauge criteria not available (U7): plan_verifiable, plan_single_purpose, plan_no_extra_scope',
    });
    assert.deepEqual(typesOf(result.events), ['change.requirements_approved']);
    assert.equal(record.all().length, before + 1);
    assert.equal(fillArgs.length, 1);
    assert.equal(fillArgs[0].coach, undefined);
  });

  // U8 adds the stop after two identical failures; until then this test pins the cap of 3.
  it('plan coach loop: the first propose call has no coach; a failed file check is coached with the fixed text; 3 failing answers block the slot and write nothing (spec 10.3)', (t) => {
    const record = openEventRecord(tmpDir(t));
    const { ports, fillArgs } = scripted(record, [MISSING_FILE], GRAPH_WITHOUT_X);
    const engine = createEngine({ record, ports });
    seedDefine(record, 'c1');
    seedRequirements(record, 'c1');
    const before = record.all().length;
    const result = engine.submit(cmd('change.requirements_approved', 'c1'));
    assert.deepEqual(result.outcome, { status: 'blocked', caseId: 'c1', reason: 'slot attempts exhausted: plan' });
    assert.equal(fillArgs.length, 3);
    assert.equal(Object.hasOwn(fillArgs[0], 'coach'), false);
    const coach = {
      criterionId: 'plan_files_in_graph',
      text: 'These files do not exist: x.js. Use only files from the context pack.',
    };
    assert.deepEqual(fillArgs[1].coach, coach);
    assert.deepEqual(fillArgs[2].coach, coach);
    assert.deepEqual(typesOf(result.events), ['change.requirements_approved']);
    assert.equal(record.all().length, before + 1);
  });

  it('plan coach: with a missing file (priority 1) and a cycle (priority 3) at once, the file is coached first, then the cycle once the file is fixed (spec 10.3 bullet 3)', (t) => {
    const record = openEventRecord(tmpDir(t));
    const withCycle = (file) => planReply(
      item('w1', { files: [file], dependsOn: ['w2'], covers: ['r1'] }),
      item('w2', { dependsOn: ['w1'] }),
    );
    const { ports, fillArgs } = scripted(record, [
      withCycle('x.js'),
      withCycle('ok.js'),
      planReply(item('w1', { files: ['ok.js'], covers: ['r1'] }), item('w2')),
    ], GRAPH_WITHOUT_X);
    const engine = createEngine({ record, ports });
    seedDefine(record, 'c1');
    seedRequirements(record, 'c1');
    const result = engine.submit(cmd('change.requirements_approved', 'c1'));
    assert.equal(fillArgs.length, 3);
    assert.deepEqual(fillArgs[1].coach, {
      criterionId: 'plan_files_in_graph',
      text: 'These files do not exist: x.js. Use only files from the context pack.',
    });
    assert.deepEqual(fillArgs[2].coach, {
      criterionId: 'plan_no_cycles',
      text: 'This cycle exists: w1 -> w2 -> w1. Remove one dependency.',
    });
    assert.deepEqual(result.outcome, {
      status: 'blocked',
      caseId: 'c1',
      reason: 'gauge criteria not available (U7): plan_verifiable, plan_single_purpose, plan_no_extra_scope',
    });
  });

  it('plan coach: a fix of the files that breaks plan_criteria_covered is caught, and the next coach names that criterion (spec 10.3 bullet 3)', (t) => {
    const record = openEventRecord(tmpDir(t));
    const { ports, fillArgs } = scripted(record, [
      MISSING_FILE,
      planReply(item('w1', { files: ['ok.js'] })),
      planReply(item('w1', { files: ['ok.js'], covers: ['r1'] })),
    ], GRAPH_WITHOUT_X);
    const engine = createEngine({ record, ports });
    seedDefine(record, 'c1');
    seedRequirements(record, 'c1');
    const result = engine.submit(cmd('change.requirements_approved', 'c1'));
    assert.equal(fillArgs.length, 3);
    assert.equal(fillArgs[1].coach.criterionId, 'plan_files_in_graph');
    assert.deepEqual(fillArgs[2].coach, {
      criterionId: 'plan_criteria_covered',
      text: 'No work item covers: r1. Add a work item or tell why not.',
    });
    assert.equal(result.outcome.status, 'blocked');
    assert.match(result.outcome.reason, /gauge criteria not available \(U7\)/);
  });

  it('the propose call carries the slot schema and criteria, and the call after a failure also carries the coach (spec 10.2 bullet 7)', (t) => {
    const record = openEventRecord(tmpDir(t));
    const { ports, fillArgs } = scripted(record, [MISSING_FILE, PASSING], GRAPH_WITHOUT_X);
    const engine = createEngine({ record, ports });
    seedDefine(record, 'c1');
    seedRequirements(record, 'c1');
    engine.submit(cmd('change.requirements_approved', 'c1'));
    const plan = getSlotDefinitions().slots.plan;
    assert.equal(fillArgs.length, 2);
    assert.deepEqual(fillArgs[0].schema, plan.body);
    assert.deepEqual(fillArgs[0].criteria, plan.criteria);
    assert.equal(Object.hasOwn(fillArgs[0], 'coach'), false);
    assert.deepEqual(fillArgs[1].schema, plan.body);
    assert.deepEqual(fillArgs[1].criteria, plan.criteria);
    assert.equal(fillArgs[1].coach.criterionId, 'plan_files_in_graph');
  });

  for (const [label, makeValue] of [['a Promise', () => Promise.resolve(true)], ['the string yes', () => 'yes']]) {
    it(`plan_files_in_graph: a graph hasFile that returns ${label} makes submit throw TypeError, and the reply writes no plan (spec 10.3 bullet 3)`, (t) => {
      const record = openEventRecord(tmpDir(t));
      const { ports, fillArgs } = scripted(record, [PASSING], { hasFile: makeValue });
      const engine = createEngine({ record, ports });
      seedDefine(record, 'c1');
      seedRequirements(record, 'c1');
      const before = record.all().length;
      assert.throws(
        () => engine.submit(cmd('change.requirements_approved', 'c1')),
        (err) => err instanceof TypeError && /graph port hasFile must return a boolean/.test(err.message),
      );
      assert.deepEqual(typesOf(record.all().slice(before)), ['change.requirements_approved']);
      assert.equal(countOf(record, 'c1', 'evidence.plan'), 0);
      assert.equal(fillArgs.length, 1);
    });
  }

  it('plan_files_in_graph without a graph port is blocked with the U12 reason, not passed, and the fill is called once (spec 10.3)', (t) => {
    const record = openEventRecord(tmpDir(t));
    const { ports, fillArgs } = scripted(record, [PASSING]);
    delete ports.graph;
    const engine = createEngine({ record, ports });
    seedDefine(record, 'c1');
    seedRequirements(record, 'c1');
    const result = engine.submit(cmd('change.requirements_approved', 'c1'));
    assert.deepEqual(result.outcome, {
      status: 'blocked',
      caseId: 'c1',
      reason: 'plan_files_in_graph needs the code graph (U12)',
    });
    assert.equal(fillArgs.length, 1);
  });

  it('plan_ontology_consistent without an ontology port is blocked with the U13 reason, with everything else passing (spec 10.3)', (t) => {
    const record = openEventRecord(tmpDir(t));
    const { ports, fillArgs } = scripted(record, [PASSING]);
    delete ports.ontology;
    const engine = createEngine({ record, ports });
    seedDefine(record, 'c1');
    seedRequirements(record, 'c1');
    const result = engine.submit(cmd('change.requirements_approved', 'c1'));
    assert.deepEqual(result.outcome, {
      status: 'blocked',
      caseId: 'c1',
      reason: 'plan_ontology_consistent needs the ontology (U13)',
    });
    assert.equal(fillArgs.length, 1);
  });

  // The plan case with every code criterion passing except the ontology, whose check is the given function.
  // Requirements evidence is seeded, so plan_criteria_covered passes. The plan answers are PASSING unless given.
  function ontologyCase(t, check, replies = [PASSING]) {
    const record = openEventRecord(tmpDir(t));
    const { ports, fillArgs } = scripted(record, replies);
    ports.ontology = { check };
    const engine = createEngine({ record, ports });
    seedDefine(record, 'c1');
    seedRequirements(record, 'c1');
    return { record, engine, fillArgs };
  }

  it('plan_ontology_consistent: a contradiction is coached, not blocked, and the next propose call carries the fixed coach text (spec 10.3 bullet 3)', (t) => {
    let calls = 0;
    const { engine, fillArgs } = ontologyCase(t, () => {
      calls += 1;
      return calls === 1 ? 'Requirement r1 conflicts with the ontology' : null;
    }, [PASSING, PASSING]);
    const result = engine.submit(cmd('change.requirements_approved', 'c1'));
    assert.equal(fillArgs.length, 2);
    assert.deepEqual(fillArgs[1].coach, {
      criterionId: 'plan_ontology_consistent',
      text: 'This contradiction exists: Requirement r1 conflicts with the ontology. Correct it.',
    });
    // The second answer passes every code criterion, so the outcome is the gauge block, not an ontology block.
    assert.deepEqual(result.outcome, {
      status: 'blocked',
      caseId: 'c1',
      reason: 'gauge criteria not available (U7): plan_verifiable, plan_single_purpose, plan_no_extra_scope',
    });
  });

  for (const [label, bad] of [['an empty string', ''], ['undefined', undefined], ['the number 3', 3]]) {
    it(`plan_ontology_consistent: a check that returns ${label} makes submit throw TypeError and appends no event from the reply (spec 10.3 bullet 3)`, (t) => {
      const { record, engine, fillArgs } = ontologyCase(t, () => bad);
      const before = record.all().length;
      assert.throws(
        () => engine.submit(cmd('change.requirements_approved', 'c1')),
        (err) => err instanceof TypeError && /ontology port check must return null or a non-empty string/.test(err.message),
      );
      assert.deepEqual(typesOf(record.all().slice(before)), ['change.requirements_approved']);
      assert.equal(countOf(record, 'c1', 'evidence.plan'), 0);
      assert.equal(fillArgs.length, 1);
    });
  }

  it('plan_ontology_consistent: a check that throws makes submit throw that error and appends no event from the reply (spec 10.3 bullet 3)', (t) => {
    const { record, engine } = ontologyCase(t, () => {
      throw new Error('boom');
    });
    const before = record.all().length;
    assert.throws(() => engine.submit(cmd('change.requirements_approved', 'c1')), { name: 'Error', message: 'boom' });
    assert.deepEqual(typesOf(record.all().slice(before)), ['change.requirements_approved']);
  });

  it('a blocked criterion beats a failing higher-priority one: the missing file is not coached, and the fill is called once (spec 10.3 bullet 3)', (t) => {
    const record = openEventRecord(tmpDir(t));
    const { ports, fillArgs } = scripted(record, [MISSING_FILE], GRAPH_WITHOUT_X);
    const engine = createEngine({ record, ports });
    seedDefine(record, 'c1');
    // No requirements evidence: plan_criteria_covered (priority 2) is blocked, while plan_files_in_graph (priority 1) fails.
    const result = engine.submit(cmd('change.requirements_approved', 'c1'));
    assert.deepEqual(result.outcome, {
      status: 'blocked',
      caseId: 'c1',
      reason: 'plan_criteria_covered needs requirements evidence (U7 writes it)',
    });
    assert.equal(fillArgs.length, 1);
  });

  it('plan_criteria_covered with no requirements evidence is blocked with the U7 reason, and the fill is called once (spec 10.3)', (t) => {
    const record = openEventRecord(tmpDir(t));
    const { ports, fillArgs } = scripted(record, [PASSING]);
    const engine = createEngine({ record, ports });
    seedDefine(record, 'c1');
    const result = engine.submit(cmd('change.requirements_approved', 'c1'));
    assert.deepEqual(result.outcome, {
      status: 'blocked',
      caseId: 'c1',
      reason: 'plan_criteria_covered needs requirements evidence (U7 writes it)',
    });
    assert.equal(fillArgs.length, 1);
  });

  it('a legacy requirements slot_filled with no requirementIds still counts as filled in Define (spec 9.2; engine factsOf)', (t) => {
    const { record, engine } = setup(t);
    seedDefine(record, 'c1');
    seed(record, 'c1', SYSTEM, 'evidence.slot_filled', { slot: 'requirements' });
    assert.equal(engine.state('c1').state, 'Define');
    assert.equal(engine.facts('c1').slotFilled, true);
    assert.deepEqual(engine.steps('c1').map((s) => [s.action, s.target]), [['ask_approval', 'change.requirements_approved']]);
  });

  it('plan_criteria_covered reads the newest requirements evidence: a newer slot_filled with no requirementIds blocks, though an older one has them (spec 9.2, 9.3; U6 review note N1)', (t) => {
    const record = openEventRecord(tmpDir(t));
    const { ports, fillArgs } = scripted(record, [PASSING]);
    const engine = createEngine({ record, ports });
    seedDefine(record, 'c1');
    seedRequirements(record, 'c1');
    seed(record, 'c1', SYSTEM, 'evidence.slot_filled', { slot: 'requirements' });
    const result = engine.submit(cmd('change.requirements_approved', 'c1'));
    assert.deepEqual(result.outcome, {
      status: 'blocked',
      caseId: 'c1',
      reason: 'plan_criteria_covered needs requirements evidence (U7 writes it)',
    });
    assert.equal(fillArgs.length, 1);
    assert.equal(countPlanSlots(record, 'c1'), 0);
  });

  it('runGauge: null for a slot with no gauge criterion, and the U7 reason for the real plan slot (spec 10.3; U6 seam)', () => {
    assert.equal(runGauge({ criteria: [{ id: 'x', kind: 'code', check: 'x', priority: 1 }] }), null);
    assert.equal(
      runGauge(getSlotDefinitions().slots.plan),
      'gauge criteria not available (U7): plan_verifiable, plan_single_purpose, plan_no_extra_scope',
    );
  });
});
