import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { CODE_WORK_MAX_ATTEMPTS, INTEGRATE_MAX_ATTEMPTS, SELF_CHECK_MAX_RETRIES, createEngine, evidenceProblem } from '../src/engine.js';
import { openEventRecord } from '../src/event-record.js';
import { answerStringsOf } from '../src/gauge.js';
import { getSlotDefinitions } from '../src/slot-contracts.js';
import { localEgress, storeEgress } from './egress-helper.js';

// Spec 6, 7.3, 7.4, 9.2, 9.3, 9.4, 10.2, 10.3, 10.8 and 11. The advance loop runs against fake ports; the record is real.
// U7: the fake gauge answers Yes with a quote from the answer unless a test gives another verdict. A slot with gauge
// criteria is blocked when the gauge port is absent (the missing-port tests). No test makes a model call.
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
  // With withGauge false (the default) there is no gauge port: a slot with gauge criteria is blocked, so the
  // downstream tests keep their case states. With withGauge true the fake gauge gives gaugeVerdict for each criterion.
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

// A child task case that has closed Resolved, written as the events of its happy path. Nothing advances, so the parent's next
// step is not run. Used where a test needs a closed child that does not replan the parent (spec 5.2, spec 11).
function seedResolvedChild(record, childId, parentId, workItemId) {
  seed(record, childId, SYSTEM, 'task.created', { parentCaseId: parentId, workItemId });
  seed(record, childId, PROPOSE, 'task.scope_recorded');
  seed(record, childId, SYSTEM, 'task.change_complete');
  seed(record, childId, SYSTEM, 'evidence.self_check', { passed: true });
  seed(record, childId, SYSTEM, 'task.checks_passed');
  for (const fact of MERGE_FACTS) seed(record, childId, SYSTEM, 'evidence.merge', { fact, value: true });
  seed(record, childId, SYSTEM, 'task.merged');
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
// The non-answer reply that still waits with no write: not_possible (spec 7.3). ask_user and tool_request are tested in
// test/request-paths.test.js (U9).
const NON_ANSWERS = {
  not_possible: { kind: 'not_possible', reason: 'The page is not in the context pack.', question: 'Which page is meant?' },
};

// Ports whose propose role gives its replies in order; the last reply repeats. Every call's argument is kept.
function scripted(record, replies, graph = { hasFile: () => true }, portOptions = {}) {
  const fillArgs = [];
  const ports = {
    ...fakePorts(record, portOptions),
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
// The engine writes requirementIds on the requirements slot_filled once the gauge passes (U7; see the real-gauge tests).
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

  it('retries: the retry bound is an engine setting with the default 2, and the exhausted path closes Escalated (spec 8.1 table, owner-confirmed 2026-12-05)', (t) => {
    assert.equal(SELF_CHECK_MAX_RETRIES, 2, 'the default bound is 2');
    const { record, engine } = setup(t, { portOptions: { selfCheckPasses: false } });
    seed(record, 'k1', SYSTEM, 'task.created', { parentCaseId: 'c1', workItemId: 'w1' });
    const result = engine.submit(cmd('task.scope_recorded', 'k1', PROPOSE));
    assert.deepEqual(result.outcome, { status: 'closed', caseId: 'k1', reason: 'Escalated' });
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

  it('the code_work cap: code work with done false in Implement is blocked after CODE_WORK_MAX_ATTEMPTS runs, and the cap is recorded once (spec 6, 10.3; U8)', (t) => {
    const record = openEventRecord(tmpDir(t));
    let runs = 0;
    const ports = { ...fakePorts(record), code: { run: () => { runs += 1; return { done: false, evidence: [] }; } } };
    const engine = createEngine({ ...storeEgress(record), record, ports });
    seedPlanned(record, 'c1');
    seed(record, 'c1', USER, 'change.plan_approved');
    // The scope is recorded by a structured command, so the child is in Implement with no fill to run.
    seed(record, 'k1', SYSTEM, 'task.created', { parentCaseId: 'c1', workItemId: 'w1' });
    const result = engine.submit(cmd('task.scope_recorded', 'k1', PROPOSE));
    assert.deepEqual(result.outcome, { status: 'blocked', caseId: 'k1', reason: 'code work attempts exhausted: Implement' });
    assert.equal(runs, CODE_WORK_MAX_ATTEMPTS);
    assert.equal(countOf(record, 'k1', 'evidence.attempt'), CODE_WORK_MAX_ATTEMPTS);
    assert.equal(countOf(record, 'k1', 'evidence.attempts_exhausted'), 1);
    assert.equal(engine.state('k1').state, 'Implement');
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
    assert.equal(engine.facts('pa').childReplan, true);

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
    // The child is open in Understand, where the scope fill is blocked by the missing gauge port. A structured scope command moves
    // it on to its self check, which fails, and the retries are used up. The parent's plan fill on re-entry is blocked
    // by the missing gauge port too, so the test does not assert on that outcome.
    engine.submit(cmd('task.scope_recorded', child.caseId, PROPOSE));
    assert.equal(engine.state(child.caseId).state, 'Closed');
    assert.equal(engine.state(child.caseId).closure.reason, 'Escalated');
    assert.equal(engine.state('c1').state, 'Plan');
    assert.equal(countOf(record, 'c1', 'change.task_escalated'), 1);
  });

  it('a replanned work item is released again in the new Execute entry, and the parent waits while that child is open (spec 7.4; pendingWorkItem counts from the entry; U10 plan guard)', (t) => {
    // U10: the plan must be filled again after the re-entry, before the user approves it. No gauge port here: the child stays open
    // in Understand, so the parent stays blocked, as the test needs. The parent's own plan fill is blocked for the same reason, so
    // the refilled plan is written as the propose role would write it (evidence.plan, then evidence.slot_filled, both after the
    // re-entry). The U10 guard then lets the user approve it.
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
    // Before the refill, the approval is refused by the plan guard (U10; spec 10.4 bullet 2).
    assert.deepEqual(engine.submit(cmd('change.plan_approved', 'c1')), {
      ok: false,
      reason: 'guard failed for change.plan_approved',
    });
    seed(record, 'c1', SYSTEM, 'evidence.plan', { workItems: [{ id: 'w1', objective: 'first', files: [], dependsOn: [], covers: [] }] });
    seed(record, 'c1', SYSTEM, 'evidence.slot_filled', { slot: 'plan' });
    assert.deepEqual(engine.steps('c1').map((s) => [s.action, s.target]), [['ask_approval', 'change.plan_approved']]);

    const replan = engine.submit(cmd('change.plan_approved', 'c1'));
    assert.equal(replan.ok, true);
    assert.deepEqual(replan.events.filter((e) => e.type === 'task.created').map((e) => e.payload.workItemId), ['w1']);
    assert.equal(replan.events.some((e) => e.type === 'change.tasks_resolved'), false);
    assert.equal(engine.state('c1').state, 'Execute');
    assert.equal(engine.facts('c1').openChildren, 1);
    assert.deepEqual(replan.outcome, { status: 'blocked', caseId: 'c1', reason: 'open task case: 1 child case(s) open' });
  });

  it('an approved plan with two work items releases two task.created events with distinct workItemIds, one at a time, and the parent reaches its outcome once both children are Resolved (spec 7.4; spec 5.1 line 141)', (t) => {
    const { record, engine } = setup(t);
    seedPlanned(record, 'c1', [
      { id: 'w1', objective: 'first', files: [], dependsOn: [], covers: [] },
      { id: 'w2', objective: 'second', files: [], dependsOn: [], covers: [] },
    ]);
    const approved = engine.submit(cmd('change.plan_approved', 'c1'));
    const [first] = approved.events.filter((e) => e.type === 'task.created');
    assert.equal(first.payload.workItemId, 'w1');
    // The change case is blocked while its child is open (spec 5.1 line 141), so w2 is not released yet.
    // The child is open in Understand, where the scope fill is blocked by the missing gauge port.
    assert.deepEqual(approved.outcome, { status: 'blocked', caseId: 'c1', reason: 'open task case: 1 child case(s) open' });
    // A structured scope command takes the first child through the fake ports to Resolved. The second work item is then released
    // in the same run.
    const closed = engine.submit(cmd('task.scope_recorded', first.caseId, PROPOSE));
    assert.equal(engine.state(first.caseId).closure.reason, 'Resolved');
    const [second] = closed.events.filter((e) => e.type === 'task.created');
    assert.equal(second.payload.workItemId, 'w2');
    assert.equal(second.payload.parentCaseId, 'c1');
    assert.notEqual(second.caseId, first.caseId);
    assert.deepEqual(record.all().filter((e) => e.type === 'task.created').map((e) => e.payload.workItemId), ['w1', 'w2']);
    // While the second child is open, the parent stays in Execute with no replan.
    assert.equal(engine.state('c1').state, 'Execute');
    assert.equal(engine.facts('c1').childReplan, false);
    // With no open child the parent runs its evidence check, and then asks for the outcome approval.
    engine.submit(cmd('task.scope_recorded', second.caseId, PROPOSE));
    assert.equal(engine.state('c1').state, 'Verify');
    assert.deepEqual(engine.steps('c1').map((s) => s.target), ['change.outcome_accepted']);
  });

  // The replan of spec 5.1 line 133: a child closed as Split or Abandoned moves the parent to Plan, so the next work item of the
  // old plan is not released. The parent's plan fill is blocked by the missing gauge port, as in the escalation tests.
  for (const [type, reason] of [['task.abandoned', 'Abandoned'], ['task.split', 'Split']]) {
    it(`a child closed as ${reason} moves the parent from Execute to Plan with change.task_replan, and the second work item is not released (spec 5.1 line 133; spec 7.5)`, (t) => {
      const { record, engine } = setup(t);
      seedPlanned(record, 'c1', [
        { id: 'w1', objective: 'first', files: [], dependsOn: [], covers: [] },
        { id: 'w2', objective: 'second', files: [], dependsOn: [], covers: [] },
      ]);
      const approved = engine.submit(cmd('change.plan_approved', 'c1'));
      const [first] = approved.events.filter((e) => e.type === 'task.created');
      const closed = engine.submit(cmd(type, first.caseId, TRIAGE));
      assert.equal(engine.state(first.caseId).closure.reason, reason);
      assert.equal(engine.state('c1').state, 'Plan');
      assert.equal(countOf(record, 'c1', 'change.task_replan'), 1);
      assert.equal(countOf(record, 'c1', 'change.tasks_resolved'), 0);
      assert.equal(closed.events.some((e) => e.type === 'task.created'), false, 'w2 is not released');
      assert.equal(record.all().filter((e) => e.type === 'task.created').length, 1);
    });
  }

  it('a child closed Resolved does not replan the parent: childReplan is false, and the parent keeps Execute (spec 5.1 line 133; spec 5.2 line 163)', (t) => {
    const { record, engine } = setup(t);
    seedPlanned(record, 'c1', [
      { id: 'w1', objective: 'first', files: [], dependsOn: [], covers: [] },
      { id: 'w2', objective: 'second', files: [], dependsOn: [], covers: [] },
    ]);
    const [first] = engine.submit(cmd('change.plan_approved', 'c1')).events.filter((e) => e.type === 'task.created');
    engine.submit(cmd('task.scope_recorded', first.caseId, PROPOSE));
    assert.equal(engine.state(first.caseId).closure.reason, 'Resolved');
    assert.equal(engine.facts('c1').childReplan, false);
    assert.equal(engine.facts('c1').childEscalated, false);
    assert.equal(countOf(record, 'c1', 'change.task_replan'), 0);
  });

  it('a replan closure from before the entry into Execute does not count: after a new plan is approved, childReplan is false and the work item is released again (spec 5.1 line 133; spec 7.5; spec 10.4 bullet 2)', (t) => {
    const { record, engine } = setup(t);
    seedPlanned(record, 'c1');
    const approved = engine.submit(cmd('change.plan_approved', 'c1'));
    const [firstChild] = approved.events.filter((e) => e.type === 'task.created');
    engine.submit(cmd('task.abandoned', firstChild.caseId, TRIAGE));
    assert.equal(engine.state('c1').state, 'Plan');
    // The plan must be filled again before the user approves it (U10 plan guard). The refill is written as the propose role would write it.
    seed(record, 'c1', SYSTEM, 'evidence.plan', { workItems: [{ id: 'w1', objective: 'first', files: [], dependsOn: [], covers: [] }] });
    seed(record, 'c1', SYSTEM, 'evidence.slot_filled', { slot: 'plan' });
    const replan = engine.submit(cmd('change.plan_approved', 'c1'));
    assert.equal(replan.ok, true);
    assert.equal(engine.state('c1').state, 'Execute');
    assert.equal(engine.facts('c1').childReplan, false);
    assert.deepEqual(replan.events.filter((e) => e.type === 'task.created').map((e) => e.payload.workItemId), ['w1']);
    assert.equal(countOf(record, 'c1', 'change.task_replan'), 1);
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
    // Verify: the only item was released and resolved, and the parent reached tasks_resolved.
    seedPlanned(record, 'c2');
    seed(record, 'c2', USER, 'change.plan_approved');
    seedResolvedChild(record, 'k2', 'c2', 'w1');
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
    // A Resolved child, not an abandoned one: an abandoned child replans the parent (spec 5.1 line 133), so the release is not a legal step.
    seedResolvedChild(record, 'k1', 'c1', 'w1');
    assert.deepEqual(engine.submit(cmd('task.created', 'k9', USER, { parentCaseId: 'c1', workItemId: 'w1' })), {
      ok: false,
      reason: 'workItemId is already released under the parent case',
    });
    assert.deepEqual(engine.submit(cmd('task.created', 'k9', USER, { parentCaseId: 'c1', workItemId: 'w9' })), {
      ok: false,
      reason: 'workItemId is not in the approved plan of the parent case',
    });
  });

  it('a plan answer with no gauge port writes no plan and no slot_filled, so Plan stays unfilled (spec 9.4; U7 missing-port block)', (t) => {
    // The write order (evidence.plan before evidence.slot_filled) is reached only after the gauge passes; the real
    // gauge pass is tested with a fake gauge port in the U7 gauge describe.
    const record = openEventRecord(tmpDir(t));
    const { ports } = scripted(record, [PASSING]);
    const engine = createEngine({ ...storeEgress(record), record, ports });
    seedDefine(record, 'c1');
    seedRequirements(record, 'c1');
    const result = engine.submit(cmd('change.requirements_approved', 'c1'));
    assert.deepEqual(result.outcome, {
      status: 'blocked',
      caseId: 'c1',
      reason: 'gauge port not configured: plan_verifiable',
    });
    assert.deepEqual(typesOf(result.events), ['change.requirements_approved', 'evidence.model_call', 'evidence.block']);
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
    const engine = createEngine({ ...storeEgress(record), record, ports });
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
    const engine = createEngine({ ...storeEgress(record), record, ports });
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
    seedResolvedChild(record, 'k1', 'c1', 'w1');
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
    // With no gauge port, the child's scope fill is blocked, so the child stays open in Understand.
    const record = openEventRecord(tmpDir(t));
    const engine = createEngine({ ...storeEgress(record), record, ports: fakePorts(record) });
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
    const engine = createEngine({ ...storeEgress(record), record, ports: fakePorts(record) });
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
    const engine = createEngine({ ...storeEgress(record), record, ports: fakePorts(record) });
    engine.submit(cmd('change.created', 'c2'));
    engine.submit(cmd('change.accepted', 'c2'));
    seedPlanned(record, 'c1');
    engine.submit(cmd('change.plan_approved', 'c1'));
    const childId = record.all().find((e) => e.type === 'task.created').caseId;

    const again = createEngine({ ...storeEgress(record), record: openEventRecord(dir), ports: fakePorts(record) });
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
    const engine = createEngine({ ...storeEgress(record), record, ports });
    seed(record, 'c1', USER, 'change.created');
    const before = record.all().length;
    assert.throws(
      () => engine.submit(cmd('change.accepted', 'c1')),
      (err) => err instanceof TypeError && /reply\.kind/.test(err.message),
    );
    // The command's own event is written before the reply is read. The reply writes only its model_call record (U18; spec 10.2 bullet 12).
    assert.deepEqual(typesOf(record.all().slice(before)), ['change.accepted', 'evidence.model_call']);
  });

  for (const [kind, reply] of Object.entries(NON_ANSWERS)) {
    it(`a ${kind} reply to the plan slot waits with no write; a later fill counts only its own slot attempts, and a non-answer spends none (spec 7.3, 10.2 bullet 8, 10.3; U8)`, (t) => {
      const record = openEventRecord(tmpDir(t));
      const { ports, fillArgs } = scripted(record, [reply, MISSING_FILE], GRAPH_WITHOUT_X);
      const engine = createEngine({ ...storeEgress(record), record, ports });
      seedDefine(record, 'c1');
      seedRequirements(record, 'c1');
      // A seeded child is the handle for the second fill. Its event enqueues its parent, and so the parent's Plan is filled again.
      seed(record, 'k1', SYSTEM, 'task.created', { parentCaseId: 'c1', workItemId: 'w1' });
      const before = record.all().length;
      const waiting = engine.submit(cmd('change.requirements_approved', 'c1'));
      assert.equal(waiting.ok, true);
      assert.equal(waiting.outcome.status, 'waiting');
      assert.equal(waiting.outcome.envelope.kind, kind);
      assert.deepEqual(typesOf(waiting.events), ['change.requirements_approved', 'evidence.model_call']);
      assert.equal(record.all().length, before + 2);
      assert.equal(fillArgs.length, 1);
      assert.equal(engine.state('c1').state, 'Plan');

      engine.submit(cmd('task.abandoned', 'k1', TRIAGE));
      // U8: the second fill gets two answers, not three, so the count is 3 calls in all. Both answers fail
      // plan_files_in_graph, the same criterion twice in a row, so the no-progress stop ends the slot (spec 10.3 bullet 12).
      // The non-answer spent no attempt and is not counted toward the stop: 1 call for the non-answer and 2 for the answers.
      // The reason 'slot no progress: plan' is not returned here, because this test's submit is for k1, not c1. The reason
      // is asserted in the plan coach-loop test, where the case's own submit returns it.
      assert.equal(fillArgs.length, 3);
      assert.equal(fillArgs[1].coach, undefined);
      assert.equal(fillArgs[2].coach.criterionId, 'plan_files_in_graph');
      assert.equal(countOf(record, 'c1', 'evidence.slot_attempt'), 2);
      assert.equal(countOf(record, 'c1', 'evidence.plan'), 0);
    });
  }
});

describe('engine loop: the missing gauge port and the plan code criteria (spec 9.3, 10.3; U7)', () => {
  it('a requirements answer that passes its code criteria is blocked when the gauge port is absent, with no write (spec 9.3, 10.3; U7)', (t) => {
    // The gauge is not configured in this setup, so the block comes before any gauge call and before writeAnswer.
    const { record, engine, ports } = setup(t);
    seed(record, 'c1', USER, 'change.created');
    const before = record.all().length;
    const result = engine.submit(cmd('change.accepted', 'c1'));
    assert.deepEqual(result.outcome, {
      status: 'blocked',
      caseId: 'c1',
      reason: 'gauge port not configured: requirements_testable',
    });
    assert.deepEqual(typesOf(result.events), ['change.accepted', 'evidence.model_call', 'evidence.block']);
    assert.equal(record.all().length, before + 3);
    assert.equal(ports.calls.propose, 1);
  });

  it('a scope answer is blocked when the gauge port is absent, with no write (spec 9.3 scope_reason_from_case_file, 10.3; U7)', (t) => {
    const { record, engine, ports } = setup(t);
    seedPlanned(record, 'c1');
    seed(record, 'c1', USER, 'change.plan_approved');
    const before = record.all().length;
    // The release opens the child in Understand. Its scope fill is the step that the gauge blocks.
    const result = engine.submit(cmd('task.created', 'k1', SYSTEM, { parentCaseId: 'c1', workItemId: 'w1' }));
    assert.deepEqual(result.outcome, {
      status: 'blocked',
      caseId: 'k1',
      reason: 'gauge port not configured: scope_reason_from_case_file',
    });
    assert.deepEqual(typesOf(result.events), ['task.created', 'evidence.model_call', 'evidence.block']);
    assert.equal(record.all().length, before + 3);
    assert.equal(ports.calls.propose, 1);
  });

  it('a plan answer that passes its code criteria is blocked when the gauge port is absent, naming the first gauge criterion, with no write (spec 9.3, 10.3; U7)', (t) => {
    const record = openEventRecord(tmpDir(t));
    const { ports, fillArgs } = scripted(record, [PASSING]);
    const engine = createEngine({ ...storeEgress(record), record, ports });
    seedDefine(record, 'c1');
    seedRequirements(record, 'c1');
    const before = record.all().length;
    const result = engine.submit(cmd('change.requirements_approved', 'c1'));
    assert.deepEqual(result.outcome, {
      status: 'blocked',
      caseId: 'c1',
      reason: 'gauge port not configured: plan_verifiable',
    });
    assert.deepEqual(typesOf(result.events), ['change.requirements_approved', 'evidence.model_call', 'evidence.block']);
    assert.equal(record.all().length, before + 3);
    assert.equal(fillArgs.length, 1);
    assert.equal(fillArgs[0].coach, undefined);
  });

  // U8: the same criterion failing twice in a row stops the slot (spec 10.3 bullet 12).
  it('plan coach loop: the first propose call has no coach; a failed file check is coached with the fixed text; two failing answers for the same criterion stop the slot as no progress (spec 10.3 bullet 12)', (t) => {
    const record = openEventRecord(tmpDir(t));
    const { ports, fillArgs } = scripted(record, [MISSING_FILE], GRAPH_WITHOUT_X);
    const engine = createEngine({ ...storeEgress(record), record, ports });
    seedDefine(record, 'c1');
    seedRequirements(record, 'c1');
    const before = record.all().length;
    const result = engine.submit(cmd('change.requirements_approved', 'c1'));
    assert.deepEqual(result.outcome, {
      status: 'blocked',
      caseId: 'c1',
      reason: 'slot no progress: plan',
      slot: 'plan',
      bestAttempt: { answer: MISSING_FILE.body, failed: ['plan_files_in_graph'] },
      criteriaThatFailed: ['plan_files_in_graph'],
    });
    assert.equal(fillArgs.length, 2);
    assert.equal(Object.hasOwn(fillArgs[0], 'coach'), false);
    const coach = {
      criterionId: 'plan_files_in_graph',
      text: 'These files do not exist: x.js. Use only files from the context pack.',
    };
    assert.deepEqual(fillArgs[1].coach, coach);
    // U8: each examined answer is recorded as evidence.slot_attempt. Nothing else is written: no plan, no slot_filled.
    assert.deepEqual(typesOf(result.events), [
      'change.requirements_approved', 'evidence.model_call', 'evidence.slot_attempt', 'evidence.model_call', 'evidence.slot_attempt',
      'evidence.block',
    ]);
    assert.equal(record.all().length, before + 6);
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
    const engine = createEngine({ ...storeEgress(record), record, ports });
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
      reason: 'gauge port not configured: plan_verifiable',
    });
  });

  it('plan coach: a fix of the files that breaks plan_criteria_covered is caught, and the next coach names that criterion (spec 10.3 bullet 3)', (t) => {
    const record = openEventRecord(tmpDir(t));
    const { ports, fillArgs } = scripted(record, [
      MISSING_FILE,
      planReply(item('w1', { files: ['ok.js'] })),
      planReply(item('w1', { files: ['ok.js'], covers: ['r1'] })),
    ], GRAPH_WITHOUT_X);
    const engine = createEngine({ ...storeEgress(record), record, ports });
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
    assert.match(result.outcome.reason, /gauge port not configured: plan_verifiable/);
  });

  it('the propose call carries the slot schema and criteria, and the call after a failure also carries the coach (spec 10.2 bullet 7)', (t) => {
    const record = openEventRecord(tmpDir(t));
    const { ports, fillArgs } = scripted(record, [MISSING_FILE, PASSING], GRAPH_WITHOUT_X);
    const engine = createEngine({ ...storeEgress(record), record, ports });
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
      const engine = createEngine({ ...storeEgress(record), record, ports });
      seedDefine(record, 'c1');
      seedRequirements(record, 'c1');
      const before = record.all().length;
      assert.throws(
        () => engine.submit(cmd('change.requirements_approved', 'c1')),
        (err) => err instanceof TypeError && /graph port hasFile must return a boolean/.test(err.message),
      );
      assert.deepEqual(typesOf(record.all().slice(before)), ['change.requirements_approved', 'evidence.model_call']);
      assert.equal(countOf(record, 'c1', 'evidence.plan'), 0);
      assert.equal(fillArgs.length, 1);
    });
  }

  it('plan_files_in_graph without a graph port is blocked with the U12 reason, not passed, and the fill is called once (spec 10.3)', (t) => {
    const record = openEventRecord(tmpDir(t));
    const { ports, fillArgs } = scripted(record, [PASSING]);
    delete ports.graph;
    const engine = createEngine({ ...storeEgress(record), record, ports });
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
    const engine = createEngine({ ...storeEgress(record), record, ports });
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
    const engine = createEngine({ ...storeEgress(record), record, ports });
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
      reason: 'gauge port not configured: plan_verifiable',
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
      assert.deepEqual(typesOf(record.all().slice(before)), ['change.requirements_approved', 'evidence.model_call']);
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
    assert.deepEqual(typesOf(record.all().slice(before)), ['change.requirements_approved', 'evidence.model_call']);
  });

  it('a blocked criterion beats a failing higher-priority one: the missing file is not coached, and the fill is called once (spec 10.3 bullet 3)', (t) => {
    const record = openEventRecord(tmpDir(t));
    const { ports, fillArgs } = scripted(record, [MISSING_FILE], GRAPH_WITHOUT_X);
    const engine = createEngine({ ...storeEgress(record), record, ports });
    seedDefine(record, 'c1');
    // U10: the approval needs the requirements slot filled. A legacy fill with no requirementIds is filled but gives no requirements
    // evidence, so the plan check below is still blocked (see the legacy test further down).
    seed(record, 'c1', SYSTEM, 'evidence.slot_filled', { slot: 'requirements' });
    // No requirements evidence: plan_criteria_covered (priority 2) is blocked, while plan_files_in_graph (priority 1) fails.
    const result = engine.submit(cmd('change.requirements_approved', 'c1'));
    assert.deepEqual(result.outcome, {
      status: 'blocked',
      caseId: 'c1',
      reason: 'plan_criteria_covered needs requirements evidence',
    });
    assert.equal(fillArgs.length, 1);
  });

  it('plan_criteria_covered with no requirements evidence is blocked with the U7 reason, and the fill is called once (spec 10.3)', (t) => {
    const record = openEventRecord(tmpDir(t));
    const { ports, fillArgs } = scripted(record, [PASSING]);
    const engine = createEngine({ ...storeEgress(record), record, ports });
    seedDefine(record, 'c1');
    // U10: the approval needs the requirements slot filled. The legacy fill gives no requirements evidence, so the plan is blocked.
    seed(record, 'c1', SYSTEM, 'evidence.slot_filled', { slot: 'requirements' });
    const result = engine.submit(cmd('change.requirements_approved', 'c1'));
    assert.deepEqual(result.outcome, {
      status: 'blocked',
      caseId: 'c1',
      reason: 'plan_criteria_covered needs requirements evidence',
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
    const engine = createEngine({ ...storeEgress(record), record, ports });
    seedDefine(record, 'c1');
    seedRequirements(record, 'c1');
    seed(record, 'c1', SYSTEM, 'evidence.slot_filled', { slot: 'requirements' });
    const result = engine.submit(cmd('change.requirements_approved', 'c1'));
    assert.deepEqual(result.outcome, {
      status: 'blocked',
      caseId: 'c1',
      reason: 'plan_criteria_covered needs requirements evidence',
    });
    assert.equal(fillArgs.length, 1);
    assert.equal(countPlanSlots(record, 'c1'), 0);
  });

});

// U7 (spec 9.1, 9.3, 9.4, 10.2 bullets 11 and 12, 10.3 bullets 5 to 11): the real gauge loop, with a fake gauge port.
// Every gauge in these tests is a fake; no test makes a model call.
describe('engine loop: the real gauge with a fake gauge port (spec 9.1, 9.3, 9.4, 10.2, 10.3; U7)', () => {
  const REQS = answer({ requirements: [{ id: 'r1', text: 'The page loads.' }] });
  const NOT_SURE_TEXT = (reason) => `The check could not confirm this criterion: ${reason}. Rewrite the answer and quote the exact words that meet it.`;
  const modelCalls = (record, caseId) => record.byCase(caseId).filter((e) => e.type === 'evidence.model_call');

  it('a Yes on the requirements answer writes its slot_filled with the requirement ids, and records one gauge call', (t) => {
    const { record, engine, ports } = setup(t, { portOptions: { withGauge: true } });
    seed(record, 'c1', USER, 'change.created');
    const result = engine.submit(cmd('change.accepted', 'c1'));
    assert.deepEqual(result.events.filter((e) => e.type === 'evidence.slot_filled').map((e) => e.payload), [
      { slot: 'requirements', requirementIds: ['r1'] },
    ]);
    assert.equal(ports.calls.gauge, 1);
    const calls = modelCalls(record, 'c1');
    // The propose call is recorded first (U18), so the gauge call is the second record.
    assert.equal(calls.length, 2);
    assert.deepEqual(calls[1].payload, {
      role: 'triage',
      model: 'fake-gauge',
      input: {
        criterionId: 'requirements_testable',
        criterionVersion: 2,
        slot: 'requirements',
        answer: { requirements: [{ id: 'r1', text: 'The page loads.' }] },
      },
      output: { verdict: 'Yes', reason: 'checkable', quote: 'r1' },
      result: { ok: true },
    });
  });

  it('a No is coached with the criterion text filled from the verdict, and the next attempt passes (spec 10.3 bullets 9 and 10)', (t) => {
    const record = openEventRecord(tmpDir(t));
    let n = 0;
    const { ports, fillArgs } = scripted(record, [REQS, REQS], undefined, {
      withGauge: true,
      gaugeVerdict: () => (n++ === 0
        ? { verdict: 'No', reason: 'it names no test', quote: 'The page' }
        : { verdict: 'Yes', reason: 'ok', quote: 'The page' }),
    });
    const engine = createEngine({ ...storeEgress(record), record, ports });
    seed(record, 'c1', USER, 'change.created');
    engine.submit(cmd('change.accepted', 'c1'));
    assert.equal(fillArgs.length, 2);
    assert.equal(fillArgs[0].coach, undefined);
    assert.deepEqual(fillArgs[1].coach, {
      criterionId: 'requirements_testable',
      text: 'A requirement cannot be checked: it names no test. Quoted: The page. Rewrite it so that a test or an observation can show it.',
    });
    assert.equal(countOf(record, 'c1', 'evidence.slot_filled'), 1);
  });

  it('Not sure is a failed verdict: coached with the Not sure text; two Not sure for the same criterion stop the slot as no progress, and write no plan (spec 10.3 bullets 7, 8, 12)', (t) => {
    const record = openEventRecord(tmpDir(t));
    const { ports, fillArgs } = scripted(record, [REQS], undefined, {
      withGauge: true,
      gaugeVerdict: () => ({ verdict: 'Not sure', reason: 'the wording is unclear' }),
    });
    const engine = createEngine({ ...storeEgress(record), record, ports });
    seed(record, 'c1', USER, 'change.created');
    const result = engine.submit(cmd('change.accepted', 'c1'));
    assert.deepEqual(result.outcome, {
      status: 'blocked',
      caseId: 'c1',
      reason: 'slot no progress: requirements',
      slot: 'requirements',
      bestAttempt: { answer: REQS.body, failed: ['requirements_testable'] },
      criteriaThatFailed: ['requirements_testable'],
    });
    assert.equal(fillArgs.length, 2);
    assert.equal(fillArgs[1].coach.criterionId, 'requirements_testable');
    assert.equal(fillArgs[1].coach.text, NOT_SURE_TEXT('the wording is unclear'));
    assert.equal(countOf(record, 'c1', 'evidence.slot_filled'), 0);
    assert.equal(modelCalls(record, 'c1').length, 4);
  });

  it('Not sure, then Yes on the retry: the answer is written (Not sure never passes; it only waits for a new answer)', (t) => {
    const record = openEventRecord(tmpDir(t));
    let n = 0;
    const { ports, fillArgs } = scripted(record, [REQS, REQS], undefined, {
      withGauge: true,
      gaugeVerdict: () => (n++ === 0 ? { verdict: 'Not sure', reason: 'unclear' } : { verdict: 'Yes', reason: 'ok', quote: 'The page' }),
    });
    const engine = createEngine({ ...storeEgress(record), record, ports });
    seed(record, 'c1', USER, 'change.created');
    engine.submit(cmd('change.accepted', 'c1'));
    assert.equal(fillArgs.length, 2);
    assert.equal(countOf(record, 'c1', 'evidence.slot_filled'), 1);
  });

  it('a Yes with no quote is downgraded to Not sure: coached with the Not sure text, and recorded with ok false (spec 10.3 bullet 7)', (t) => {
    const record = openEventRecord(tmpDir(t));
    let n = 0;
    const { ports, fillArgs } = scripted(record, [REQS, REQS], undefined, {
      withGauge: true,
      gaugeVerdict: () => (n++ === 0 ? { verdict: 'Yes', reason: 'fine' } : { verdict: 'Yes', reason: 'ok', quote: 'The page' }),
    });
    const engine = createEngine({ ...storeEgress(record), record, ports });
    seed(record, 'c1', USER, 'change.created');
    engine.submit(cmd('change.accepted', 'c1'));
    assert.equal(fillArgs[1].coach.text, NOT_SURE_TEXT('fine'));
    const first = modelCalls(record, 'c1')[1].payload;
    assert.deepEqual(first.output, { verdict: 'Yes', reason: 'fine', quote: null });
    assert.deepEqual(first.result, { ok: false, reason: 'no quote from the answer was given' });
  });

  it('a quote that is not in the answer is Not sure: the coach uses the Not sure text, never the criterion text (spec 10.3 bullet 7)', (t) => {
    const record = openEventRecord(tmpDir(t));
    let n = 0;
    const { ports, fillArgs } = scripted(record, [REQS, REQS], undefined, {
      withGauge: true,
      gaugeVerdict: () => (n++ === 0
        ? { verdict: 'No', reason: 'it names no test', quote: 'Words the answer never said' }
        : { verdict: 'Yes', reason: 'ok', quote: 'The page' }),
    });
    const engine = createEngine({ ...storeEgress(record), record, ports });
    seed(record, 'c1', USER, 'change.created');
    engine.submit(cmd('change.accepted', 'c1'));
    assert.equal(fillArgs[1].coach.text, NOT_SURE_TEXT('it names no test'));
    assert.deepEqual(modelCalls(record, 'c1')[1].payload.result, { ok: false, reason: 'the quote is not in the answer' });
  });

  it('the gauge is asked one gauge criterion per call, in priority order, and stops at the first failure; it never sees a code criterion (spec 9.4, 10.3 bullets 4 and 5)', (t) => {
    const record = openEventRecord(tmpDir(t));
    const asked = [];
    const { ports, fillArgs } = scripted(record, [PASSING, PASSING], undefined, {
      withGauge: true,
      gaugeVerdict: (criterion) => {
        asked.push(criterion.id);
        return criterion.id === 'plan_verifiable'
          ? { verdict: 'No', reason: 'no test named', quote: 'do w1' }
          : { verdict: 'Yes', reason: 'ok', quote: 'do w1' };
      },
    });
    const engine = createEngine({ ...storeEgress(record), record, ports });
    seedDefine(record, 'c1');
    seedRequirements(record, 'c1');
    const result = engine.submit(cmd('change.requirements_approved', 'c1'));
    const gaugeKinds = getSlotDefinitions().slots.plan.criteria.filter((c) => c.kind === 'gauge').map((c) => c.id);
    assert.ok(asked.every((id) => gaugeKinds.includes(id)), 'only gauge criteria reach the gauge');
    assert.deepEqual([...new Set(asked)], ['plan_verifiable']);
    assert.equal(asked.length, 2, 'one call per attempt, the first failing criterion only; two in a row for the same criterion stop');
    assert.equal(fillArgs[1].coach.criterionId, 'plan_verifiable');
    assert.equal(fillArgs[1].coach.text, 'A work item has no verification: no test named. Quoted: do w1. Name a test or a check.');
    assert.deepEqual(result.outcome, {
      status: 'blocked',
      caseId: 'c1',
      reason: 'slot no progress: plan',
      slot: 'plan',
      bestAttempt: { answer: PASSING.body, failed: ['plan_verifiable'] },
      criteriaThatFailed: ['plan_verifiable'],
    });
    assert.equal(countPlanSlots(record, 'c1'), 0);
  });

  it('the plan fill with a fake gauge that says Yes writes the plan, then its slot_filled (spec 9.4 write order)', (t) => {
    const record = openEventRecord(tmpDir(t));
    const { ports } = scripted(record, [PASSING], undefined, { withGauge: true });
    const engine = createEngine({ ...storeEgress(record), record, ports });
    seedDefine(record, 'c1');
    seedRequirements(record, 'c1');
    const result = engine.submit(cmd('change.requirements_approved', 'c1'));
    const writes = result.events.map((e) => e.type).filter((t2) => t2 === 'evidence.plan' || t2 === 'evidence.slot_filled');
    assert.deepEqual(writes, ['evidence.plan', 'evidence.slot_filled']);
    assert.equal(ports.calls.gauge, 3);
  });

  it('the scope fill of a child case with a fake gauge that says Yes writes its transition (objective and scope)', (t) => {
    const { record, engine, ports } = setup(t, { portOptions: { withGauge: true } });
    seedPlanned(record, 'c1');
    seed(record, 'c1', USER, 'change.plan_approved');
    const result = engine.submit(cmd('task.created', 'k1', SYSTEM, { parentCaseId: 'c1', workItemId: 'w1' }));
    assert.ok(result.events.some((e) => e.type === 'task.scope_recorded' && e.caseId === 'k1'));
    assert.equal(ports.calls.gauge, 1);
    assert.notEqual(engine.state('k1').state, 'Understand');
  });

  it('a gauge reply from a model other than the configured gauge model throws, with no write to the case except its model_call records (U18)', (t) => {
    const record = openEventRecord(tmpDir(t));
    const ports = { ...fakePorts(record, { withGauge: true }), gauge: { judge: () => ({ model: 'other-model', verdict: { verdict: 'Yes', reason: 'ok', quote: 'r1' } }) } };
    const engine = createEngine({ ...storeEgress(record), record, ports });
    seed(record, 'c1', USER, 'change.created');
    assert.throws(() => engine.submit(cmd('change.accepted', 'c1')), /configured gauge model/);
    assert.deepEqual(typesOf(record.byCase('c1')), ['change.created', 'change.accepted', 'evidence.model_call', 'evidence.model_call']);
  });

  it('an unreadable gauge reply throws after its model_call records ok false, and writes no slot_filled', (t) => {
    const record = openEventRecord(tmpDir(t));
    const ports = { ...fakePorts(record, { withGauge: true }), gauge: { judge: () => ({ model: 'fake-gauge', verdict: { verdict: 'Pass', reason: 'ok', quote: 'r1' } }) } };
    const engine = createEngine({ ...storeEgress(record), record, ports });
    seed(record, 'c1', USER, 'change.created');
    assert.throws(() => engine.submit(cmd('change.accepted', 'c1')), /gauge reply refused/);
    const calls = modelCalls(record, 'c1');
    // The propose call is recorded first (U18), so the gauge call is the second record.
    assert.equal(calls.length, 2);
    assert.equal(calls[1].payload.result.ok, false);
    assert.deepEqual(calls[1].payload.output, { verdict: null, reason: 'ok', quote: 'r1' });
    assert.equal(countOf(record, 'c1', 'evidence.slot_filled'), 0);
  });

  it('equal propose and gauge model ids are refused at construction, before any call (spec 10.2 bullet 11)', (t) => {
    const record = openEventRecord(tmpDir(t));
    const ports = { ...fakePorts(record, { withGauge: true }), models: { propose: 'same', gauge: 'same' } };
    assert.throws(() => createEngine({ ...storeEgress(record), record, ports }), /must differ from the propose model/);
  });

  it('a missing gauge model id is refused at construction when the model ids are given', (t) => {
    const record = openEventRecord(tmpDir(t));
    const ports = { ...fakePorts(record, { withGauge: true }), models: { propose: 'fake-propose' } };
    assert.throws(() => createEngine({ ...storeEgress(record), record, ports }), /non-empty strings/);
  });

  it('a gauge port without the model ids blocks the gauge slot with the missing-port reason, and makes no gauge call', (t) => {
    const record = openEventRecord(tmpDir(t));
    const ports = { ...fakePorts(record, { withGauge: true }) };
    delete ports.models;
    const engine = createEngine({ ...storeEgress(record), record, ports });
    seed(record, 'c1', USER, 'change.created');
    const result = engine.submit(cmd('change.accepted', 'c1'));
    assert.deepEqual(result.outcome, { status: 'blocked', caseId: 'c1', reason: 'gauge port not configured: requirements_testable' });
    assert.equal(ports.calls.gauge, 0);
  });

  it('model ids given with no gauge port also block the gauge slot, with no gauge call and no write', (t) => {
    const record = openEventRecord(tmpDir(t));
    const ports = { ...fakePorts(record), models: { propose: 'fake-propose', gauge: 'fake-gauge' } };
    const engine = createEngine({ ...storeEgress(record), record, ports });
    seed(record, 'c1', USER, 'change.created');
    const result = engine.submit(cmd('change.accepted', 'c1'));
    assert.deepEqual(result.outcome, { status: 'blocked', caseId: 'c1', reason: 'gauge port not configured: requirements_testable' });
    assert.equal(ports.calls.gauge, 0);
    assert.equal(countOf(record, 'c1', 'evidence.slot_filled'), 0);
  });

  it('a passing plan asks the gauge the plan gauge criteria in priority order: verifiable, single purpose, extra scope (spec 9.4)', (t) => {
    const record = openEventRecord(tmpDir(t));
    const asked = [];
    const { ports } = scripted(record, [PASSING], undefined, {
      withGauge: true,
      gaugeVerdict: (criterion) => {
        asked.push(criterion.id);
        return { verdict: 'Yes', reason: 'ok', quote: 'do w1' };
      },
    });
    const engine = createEngine({ ...storeEgress(record), record, ports });
    seedDefine(record, 'c1');
    seedRequirements(record, 'c1');
    engine.submit(cmd('change.requirements_approved', 'c1'));
    assert.deepEqual(asked, ['plan_verifiable', 'plan_single_purpose', 'plan_no_extra_scope']);
    assert.equal(countPlanSlots(record, 'c1'), 1);
  });

  it('a failing plan_single_purpose stops the gauge before plan_no_extra_scope in that attempt, and the next attempt asks all three again (spec 9.4, decision 6)', (t) => {
    const record = openEventRecord(tmpDir(t));
    const asked = [];
    let singleFails = true;
    const { ports } = scripted(record, [PASSING, PASSING], undefined, {
      withGauge: true,
      gaugeVerdict: (criterion) => {
        asked.push(criterion.id);
        if (criterion.id === 'plan_single_purpose' && singleFails) {
          singleFails = false;
          return { verdict: 'No', reason: 'two purposes', quote: 'do w1' };
        }
        return { verdict: 'Yes', reason: 'ok', quote: 'do w1' };
      },
    });
    const engine = createEngine({ ...storeEgress(record), record, ports });
    seedDefine(record, 'c1');
    seedRequirements(record, 'c1');
    engine.submit(cmd('change.requirements_approved', 'c1'));
    assert.deepEqual(asked, [
      'plan_verifiable', 'plan_single_purpose',
      'plan_verifiable', 'plan_single_purpose', 'plan_no_extra_scope',
    ]);
    assert.equal(countPlanSlots(record, 'c1'), 1);
  });

  it('a gauge that changes the answer it was given does not change the answer that is written (spec 10.3 bullet 3; decision 12)', (t) => {
    const { record, engine } = setup(t, {
      portOptions: {
        withGauge: true,
        gaugeVerdict: (criterion, answer) => {
          answer.requirements.length = 0;
          return { verdict: 'Yes', reason: 'ok', quote: 'The page' };
        },
      },
    });
    seed(record, 'c1', USER, 'change.created');
    const result = engine.submit(cmd('change.accepted', 'c1'));
    assert.deepEqual(result.events.filter((e) => e.type === 'evidence.slot_filled').map((e) => e.payload), [
      { slot: 'requirements', requirementIds: ['r1'] },
    ]);
  });
});

// U8: the slot attempt record, the no-progress stop, the best attempt, the durable count and the code_work cap (spec 9.4,
// 10.3 bullets 11 to 13 and 18). Every test here is new; the existing tests above keep their meaning.
describe('engine loop: slot attempts, the stop, the best attempt and the code_work cap (spec 9.4, 10.3; U8)', () => {
  // One failed slot attempt as the engine writes it (spec 10.3 bullet 18).
  const failedAttempt = (coached, failed, answer = PASSING.body) => ({ slot: 'plan', outcome: 'failed', coached, failed, answer });
  const seedAttempt = (record, caseId, payload) => seed(record, caseId, SYSTEM, 'evidence.slot_attempt', payload);
  // Two code failures: a missing file (priority 1) and a cycle (priority 3). The coached one is the file.
  const FILE_AND_CYCLE = planReply(
    item('w1', { files: ['x.js'], dependsOn: ['w2'], covers: ['r1'] }),
    item('w2', { dependsOn: ['w1'] }),
  );
  // A plan that passes the code criteria and fails only plan_verifiable at the gauge (one failed criterion).
  const GAUGE_NO_VERIFY = (criterion) => (criterion.id === 'plan_verifiable'
    ? { verdict: 'No', reason: 'no test named', quote: 'do w1' }
    : { verdict: 'Yes', reason: 'ok', quote: 'do w1' });

  it('the validator refuses a slot attempt with no answer, a bad outcome, or an inconsistent passed or failed record (spec 10.3 bullet 18)', () => {
    const ok = { slot: 'plan', outcome: 'failed', coached: 'plan_files_in_graph', failed: ['plan_files_in_graph'], answer: { workItems: [] } };
    assert.equal(evidenceProblem('evidence.slot_attempt', ok), null);
    assert.equal(evidenceProblem('evidence.slot_attempt', { ...ok, answer: undefined }), 'answer is required');
    assert.equal(evidenceProblem('evidence.slot_attempt', { ...ok, outcome: 'Failed' }), "outcome must be 'passed' or 'failed'");
    assert.equal(evidenceProblem('evidence.slot_attempt', { ...ok, slot: '' }), 'slot must be a non-empty string');
    assert.equal(evidenceProblem('evidence.slot_attempt', { ...ok, failed: [''] }), 'failed must be an array of non-empty strings');
    assert.equal(evidenceProblem('evidence.slot_attempt', { ...ok, coached: 'plan_no_cycles' }),
      'a failed attempt names a coached criterion that is in failed');
    assert.equal(evidenceProblem('evidence.slot_attempt', { slot: 'plan', outcome: 'passed', coached: null, failed: [], answer: {} }), null);
    assert.equal(evidenceProblem('evidence.slot_attempt', { slot: 'plan', outcome: 'passed', coached: null, failed: ['plan_verifiable'], answer: {} }),
      'a passed attempt has no coached criterion and no failed criteria');
    assert.equal(evidenceProblem('evidence.slot_attempt', { slot: 'plan', outcome: 'passed', coached: 'plan_verifiable', failed: [], answer: {} }),
      'a passed attempt has no coached criterion and no failed criteria');
  });

  it('a passing answer is recorded as a passed slot attempt before its plan and slot_filled are written (spec 9.4 write order; U8)', (t) => {
    const record = openEventRecord(tmpDir(t));
    const { ports } = scripted(record, [PASSING], undefined, { withGauge: true });
    const engine = createEngine({ ...storeEgress(record), record, ports });
    seedDefine(record, 'c1');
    seedRequirements(record, 'c1');
    const result = engine.submit(cmd('change.requirements_approved', 'c1'));
    const types = typesOf(result.events);
    const at = types.indexOf('evidence.slot_attempt');
    assert.ok(at >= 0 && at < types.indexOf('evidence.plan'), 'the attempt comes before the plan');
    assert.deepEqual(result.events[at].payload, {
      slot: 'plan',
      outcome: 'passed',
      coached: null,
      failed: [],
      answer: PASSING.body,
      verdicts: [
        { criterion: 'plan_files_in_graph', check: 'plan_files_in_graph', passed: true, values: null },
        { criterion: 'plan_criteria_covered', check: 'plan_criteria_covered', passed: true, values: null },
        { criterion: 'plan_no_cycles', check: 'plan_no_cycles', passed: true, values: null },
        { criterion: 'plan_ontology_consistent', check: 'plan_ontology_consistent', passed: true, values: null },
      ],
    });
  });

  it('the best attempt is the one with the fewest failed criteria, not the latest; the stop gives it with its failed list (spec 10.3 bullet 13; U8)', (t) => {
    const record = openEventRecord(tmpDir(t));
    // A: two code failures. B: one gauge failure. C: two code failures again. The budget of 3 stops after C.
    const { ports } = scripted(record, [FILE_AND_CYCLE, PASSING, FILE_AND_CYCLE], GRAPH_WITHOUT_X, {
      withGauge: true,
      gaugeVerdict: GAUGE_NO_VERIFY,
    });
    const engine = createEngine({ ...storeEgress(record), record, ports });
    seedDefine(record, 'c1');
    seedRequirements(record, 'c1');
    const result = engine.submit(cmd('change.requirements_approved', 'c1'));
    assert.deepEqual(result.outcome, {
      status: 'blocked',
      caseId: 'c1',
      reason: 'slot attempts exhausted: plan',
      slot: 'plan',
      bestAttempt: { answer: PASSING.body, failed: ['plan_verifiable'] },
      criteriaThatFailed: ['plan_verifiable'],
    });
  });

  it('ties go to the later attempt: with one failed criterion each, the last attempt is the best (spec 10.3 bullet 13; U8)', (t) => {
    const record = openEventRecord(tmpDir(t));
    const { ports } = scripted(record, [MISSING_FILE, PASSING, MISSING_FILE], GRAPH_WITHOUT_X, {
      withGauge: true,
      gaugeVerdict: GAUGE_NO_VERIFY,
    });
    const engine = createEngine({ ...storeEgress(record), record, ports });
    seedDefine(record, 'c1');
    seedRequirements(record, 'c1');
    const result = engine.submit(cmd('change.requirements_approved', 'c1'));
    assert.deepEqual(result.outcome, {
      status: 'blocked',
      caseId: 'c1',
      reason: 'slot attempts exhausted: plan',
      slot: 'plan',
      bestAttempt: { answer: MISSING_FILE.body, failed: ['plan_files_in_graph'] },
      criteriaThatFailed: ['plan_files_in_graph'],
    });
  });

  it('the attempt counter is read from the record: a new engine on the reopened store sees the same attempts, so the budget holds (spec 10.3 bullet 11; U8)', (t) => {
    const dir = tmpDir(t);
    const first = openEventRecord(dir);
    seedDefine(first, 'c1');
    seedRequirements(first, 'c1');
    seed(first, 'c1', USER, 'change.requirements_approved');
    // Two failed attempts with different criteria, so neither is a no-progress stop. Then the process restarts.
    seedAttempt(first, 'c1', failedAttempt('plan_no_cycles', ['plan_no_cycles']));
    seedAttempt(first, 'c1', failedAttempt('plan_verifiable', ['plan_verifiable']));
    seed(first, 'k1', SYSTEM, 'task.created', { parentCaseId: 'c1', workItemId: 'w1' });
    const second = openEventRecord(dir);
    const { ports, fillArgs } = scripted(second, [MISSING_FILE], GRAPH_WITHOUT_X);
    const engine = createEngine({ ...storeEgress(second), record: second, ports });
    // A child event enqueues its parent, so c1 is filled again. The count is 2, so one more answer is asked for.
    engine.submit(cmd('task.abandoned', 'k1', TRIAGE));
    assert.equal(fillArgs.length, 1, 'one answer is asked for, then the third attempt exhausts the budget');
    assert.equal(countOf(second, 'c1', 'evidence.slot_attempt'), 3);
    assert.equal(countPlanSlots(second, 'c1'), 0);
    // Documented limitation (U8 handoff): the coach text is not stored, so the first call after a restart has no coach.
    assert.equal(Object.hasOwn(fillArgs[0], 'coach'), false);
  });

  it('the slot budget reads only evidence.slot_attempt: step attempts in the same state do not count (spec 10.3 bullet 11; U8)', (t) => {
    const record = openEventRecord(tmpDir(t));
    const { ports, fillArgs } = scripted(record, [MISSING_FILE], GRAPH_WITHOUT_X);
    const engine = createEngine({ ...storeEgress(record), record, ports });
    seedDefine(record, 'c1');
    seedRequirements(record, 'c1');
    seed(record, 'c1', USER, 'change.requirements_approved');
    for (let i = 0; i < 3; i += 1) seed(record, 'c1', SYSTEM, 'evidence.attempt', { step: 'work', state: 'Plan' });
    seed(record, 'k1', SYSTEM, 'task.created', { parentCaseId: 'c1', workItemId: 'w1' });
    engine.submit(cmd('task.abandoned', 'k1', TRIAGE));
    // The slot count is 0, not 3, so two answers are asked for; the second repeats the criterion and stops the slot.
    assert.equal(fillArgs.length, 2);
    assert.equal(countOf(record, 'c1', 'evidence.slot_attempt'), 2);
  });

  // Each code run writes one slot attempt after the entry into Implement. Were a slot attempt counted, the cap would be
  // reached after two runs, not three, so the run count tests the filter on evidence.attempt, not the entry index.
  it('a slot attempt does not count toward the code_work cap: a slot attempt written during each run leaves the cap at its full count (spec 6; U8)', (t) => {
    const record = openEventRecord(tmpDir(t));
    let runs = 0;
    const ports = { ...fakePorts(record), code: { run: ({ caseId }) => {
      runs += 1;
      seedAttempt(record, caseId, failedAttempt('plan_files_in_graph', ['plan_files_in_graph']));
      return { done: false, evidence: [] };
    } } };
    const engine = createEngine({ ...storeEgress(record), record, ports });
    seedPlanned(record, 'c1');
    seed(record, 'c1', USER, 'change.plan_approved');
    seed(record, 'k1', SYSTEM, 'task.created', { parentCaseId: 'c1', workItemId: 'w1' });
    const result = engine.submit(cmd('task.scope_recorded', 'k1', PROPOSE));
    assert.deepEqual(result.outcome, { status: 'blocked', caseId: 'k1', reason: 'code work attempts exhausted: Implement' });
    assert.equal(runs, CODE_WORK_MAX_ATTEMPTS);
    assert.equal(countOf(record, 'k1', 'evidence.attempt'), CODE_WORK_MAX_ATTEMPTS);
    assert.equal(countOf(record, 'k1', 'evidence.slot_attempt'), CODE_WORK_MAX_ATTEMPTS);
  });

  // The same test for Integrate: a slot attempt written during each Integrate run does not change the cap.
  it('a slot attempt does not count toward the Integrate cap either: a slot attempt written during each Integrate run leaves the cap at INTEGRATE_MAX_ATTEMPTS (spec 6; U8)', (t) => {
    const record = openEventRecord(tmpDir(t));
    let runs = 0;
    const ports = { ...fakePorts(record), code: { run: ({ caseId }) => {
      runs += 1;
      seedAttempt(record, caseId, failedAttempt('plan_files_in_graph', ['plan_files_in_graph']));
      return { done: false, evidence: [] };
    } } };
    const engine = createEngine({ ...storeEgress(record), record, ports });
    seed(record, 'k1', SYSTEM, 'task.created', { parentCaseId: 'c1', workItemId: 'w1' });
    seed(record, 'k1', PROPOSE, 'task.scope_recorded');
    seed(record, 'k1', SYSTEM, 'task.change_complete');
    seed(record, 'k1', SYSTEM, 'evidence.self_check', { passed: true });
    const result = engine.submit(cmd('task.checks_passed', 'k1', SYSTEM));
    assert.deepEqual(result.outcome, { status: 'blocked', caseId: 'k1', reason: 'integrate attempts exhausted' });
    assert.equal(runs, INTEGRATE_MAX_ATTEMPTS);
    assert.equal(countOf(record, 'k1', 'evidence.attempts_exhausted'), 1);
  });

  it('the no-progress stop is durable: two seeded failures for the same criterion stop the slot on the next run, with no propose call (spec 9.4, 10.3 bullet 12; U8)', (t) => {
    const dir = tmpDir(t);
    const first = openEventRecord(dir);
    seedDefine(first, 'c1');
    seedRequirements(first, 'c1');
    seed(first, 'c1', USER, 'change.requirements_approved');
    seedAttempt(first, 'c1', failedAttempt('plan_files_in_graph', ['plan_files_in_graph']));
    seedAttempt(first, 'c1', failedAttempt('plan_files_in_graph', ['plan_files_in_graph']));
    seed(first, 'k1', SYSTEM, 'task.created', { parentCaseId: 'c1', workItemId: 'w1' });
    // A restart: a new store instance reads the same events, and a child event asks for c1 to be filled again.
    const second = openEventRecord(dir);
    const { ports, fillArgs } = scripted(second, [PASSING], GRAPH_WITHOUT_X);
    const engine = createEngine({ ...storeEgress(second), record: second, ports });
    engine.submit(cmd('task.abandoned', 'k1', TRIAGE));
    assert.equal(fillArgs.length, 0, 'the stop is read from the record, so no answer is asked for');
    assert.equal(countOf(second, 'c1', 'evidence.slot_attempt'), 2);
    assert.equal(countPlanSlots(second, 'c1'), 0);
  });
});
