import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { answerWrites, createEngine, evidenceProblem } from '../src/engine.js';
import { openEventRecord } from '../src/event-record.js';
import { legalSteps } from '../src/legal-steps.js';
import { getSlotDefinitions } from '../src/slot-contracts.js';
import { TEST_REPO, localEgress, storeEgress } from './egress-helper.js';

// Spec 6, 10.2 and 12. Every port is a fake. The record is a real store in a temp directory.
const USER = { kind: 'user' };
const SYSTEM = { kind: 'system' };
const TRIAGE = { kind: 'role', role: 'triage' };
const MERGE_FACTS = ['merged', 'mandatoryChecksPass', 'objectivesTested', 'inScope', 'policyTasksDone', 'handoffSent'];
const SCOPE = 'objective and scope';

const cmd = (type, caseId, actor = USER, payload = {}) => ({ type, caseId, actor, payload });
const seed = (record, caseId, actor, type, payload = {}) => record.append({ caseId, actor, type, payload });
const typesOf = (events) => events.map((e) => e.type);

function tmpDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'orch-engine-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function lastTransition(record, caseId) {
  return record.byCase(caseId).filter((e) => /^(change|task)\./.test(e.type)).at(-1)?.type ?? null;
}

// Fake ports. The code port finishes each phase by reading the case's last transition.
// Propose replies are envelopes (spec 7.3). The graph holds every file and the ontology finds no contradiction.
// These fake ports have no gauge port (U7), so a fill with a gauge criterion is blocked and these replies never write.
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
    // The gauge model is the triage model here (U11a): a tie reply must name it. The propose model must differ from it.
    models: { propose: 'fake-propose', gauge: 'fake-gauge' },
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

function setup(t, { engineOptions = {}, portOptions = {}, egress = false } = {}) {
  const dir = tmpDir(t);
  const record = openEventRecord(dir);
  const ports = fakePorts(record, portOptions);
  // U19: the setting is written only for a test that reaches a model call (egress: true); the others refuse before any call.
  const engine = createEngine({ ...(egress ? storeEgress(record) : { repositoryId: TEST_REPO }), record, ports, ...engineOptions });
  return { dir, record, ports, engine };
}

// Seeds a change case through plan approval with a plan of work items. Nothing advances.
function seedPlanned(record, caseId, workItems = [{ id: 'w1', objective: 'first', files: [], dependsOn: [], covers: [] }]) {
  seed(record, caseId, USER, 'change.created');
  seed(record, caseId, USER, 'change.accepted');
  seed(record, caseId, SYSTEM, 'evidence.slot_filled', { slot: 'requirements' });
  seed(record, caseId, USER, 'change.requirements_approved');
  seed(record, caseId, SYSTEM, 'evidence.plan', { workItems });
  seed(record, caseId, SYSTEM, 'evidence.slot_filled', { slot: 'plan' });
}

// A tie is never produced by the real rules, so these tests make the Intake step a tie.
const TIE = [
  { action: 'ask_user', target: 'change.accepted' },
  { action: 'ask_user', target: 'change.rejected' },
];
const tieRules = (state, lastEvent, facts) => (state.state === 'Intake' ? TIE : legalSteps(state, lastEvent, facts));

describe('engine: structured commands, triage and determinism (spec 6, 10.2)', () => {
  it('structured command makes 0 triage calls (spec 10.2 bullet 6)', (t) => {
    const { ports, engine } = setup(t);
    assert.equal(engine.submit(cmd('change.created', 'c1')).ok, true);
    assert.equal(engine.submit(cmd('change.accepted', 'c1')).ok, true);
    assert.equal(ports.calls.triage, 0);
  });

  it('one legal step makes 0 triage calls (spec 10.2 bullet 3)', (t) => {
    const { ports, engine } = setup(t);
    const result = engine.submit(cmd('change.created', 'c1'));
    assert.equal(engine.steps('c1').length, 1);
    assert.equal(result.outcome.status, 'waiting');
    assert.equal(ports.calls.triage, 0);
  });

  it('a tie calls triage exactly once and records the choice (spec 10.2 bullet 4)', (t) => {
    const { ports, engine } = setup(t, { engineOptions: { legalStepsOf: tieRules }, egress: true });
    const result = engine.submit(cmd('change.created', 'c1'));
    assert.equal(ports.calls.triage, 1);
    assert.deepEqual(typesOf(result.events), ['change.created', 'evidence.model_call']);
    const call = result.events[1].payload;
    assert.equal(call.role, 'triage');
    assert.equal(call.model, 'fake-gauge');
    assert.deepEqual(call.output, { action: 'ask_user', target: 'change.accepted', slot: null });
    assert.deepEqual(call.result, { ok: true, reason: null });
    assert.equal(result.outcome.status, 'waiting');
    assert.equal(result.outcome.step.target, 'change.accepted');
  });

  it('an answer outside the offered steps appends only one evidence.model_call with result ok false and nothing else (spec 10.2 bullets 4 and 5)', (t) => {
    const dir = tmpDir(t);
    const record = openEventRecord(dir);
    let asked = 0;
    const ports = {
      ...fakePorts(record),
      triage: {
        choose: () => {
          asked += 1;
          return { model: 'fake-gauge', choice: { action: 'ask_user', target: 'change.duplicate' } };
        },
      },
    };
    const engine = createEngine({ ...storeEgress(record), record, ports, legalStepsOf: tieRules });
    const result = engine.submit(cmd('change.created', 'c1'));
    assert.equal(asked, 1);
    assert.deepEqual(typesOf(result.events), ['change.created', 'evidence.model_call', 'evidence.block']);
    assert.equal(result.events[1].payload.output, null);
    assert.deepEqual(result.events[1].payload.result, { ok: false, reason: 'not an offered step' });
    assert.deepEqual(result.outcome, { status: 'blocked', caseId: 'c1', reason: 'triage answer not a legal step' });
    assert.equal(record.byCase('c1').length, 3);
  });

  // U11a (spec 10.2 bullets 11 and 12; parent ruling). The tie path checks the reply's model like the interpret path. Nothing throws
  // on this path: a refused reply is recorded with ok false, the case is blocked, no step is applied and no state changes.
  function tieWith(t, triage, { models = true } = {}) {
    const record = openEventRecord(tmpDir(t));
    const ports = { ...fakePorts(record), triage };
    if (!models) delete ports.models;
    const engine = createEngine({ ...storeEgress(record), record, ports, legalStepsOf: tieRules });
    return { record, engine, result: engine.submit(cmd('change.created', 'c1')) };
  }
  const REFUSED = 'the reply did not come from the triage model';

  it('a tie reply that names the propose model is refused: recorded with ok false, the case blocked, no step applied, the state stays Intake (spec 10.2 bullet 11)', (t) => {
    const reply = { model: 'fake-propose', choice: TIE[0] };
    const { record, engine, result } = tieWith(t, { choose: () => reply });
    assert.deepEqual(typesOf(result.events), ['change.created', 'evidence.model_call', 'evidence.block']);
    const call = result.events[1].payload;
    assert.equal(call.model, 'fake-propose');
    assert.deepEqual(call.output, { raw: JSON.stringify(reply), truncated: false });
    assert.deepEqual(call.result, { ok: false, reason: REFUSED });
    assert.deepEqual(result.outcome, { status: 'blocked', caseId: 'c1', reason: REFUSED });
    assert.equal(engine.state('c1').state, 'Intake');
    assert.equal(record.byCase('c1').length, 3);
  });

  it('a tie reply from a model that is neither gauge nor propose is refused the same way, even though it names an offered step (spec 10.2 bullet 11)', (t) => {
    const reply = { model: 'other-model', choice: TIE[0] };
    const { record, engine, result } = tieWith(t, { choose: () => reply });
    assert.deepEqual(typesOf(result.events), ['change.created', 'evidence.model_call', 'evidence.block']);
    assert.equal(result.events[1].payload.model, 'other-model');
    assert.deepEqual(result.events[1].payload.result, { ok: false, reason: REFUSED });
    assert.deepEqual(result.outcome, { status: 'blocked', caseId: 'c1', reason: REFUSED });
    assert.equal(engine.state('c1').state, 'Intake');
    assert.equal(record.byCase('c1').length, 3);
  });

  it('a tie reply with no model name is recorded with the gauge model as its name, a bounded raw copy and ok false, and the case is blocked (spec 10.2 bullet 12; parent ruling)', (t) => {
    const reply = { choice: TIE[0] };
    const { result } = tieWith(t, { choose: () => reply });
    assert.deepEqual(typesOf(result.events), ['change.created', 'evidence.model_call', 'evidence.block']);
    const call = result.events[1].payload;
    assert.equal(call.model, 'fake-gauge');
    assert.deepEqual(call.output, { raw: JSON.stringify(reply), truncated: false });
    assert.deepEqual(call.result, { ok: false, reason: REFUSED });
    assert.deepEqual(result.outcome, { status: 'blocked', caseId: 'c1', reason: REFUSED });
  });

  it('a tie reply that is null is recorded with the raw copy null and ok false, and the case is blocked; no throw (parent ruling)', (t) => {
    const { result } = tieWith(t, { choose: () => null });
    assert.deepEqual(typesOf(result.events), ['change.created', 'evidence.model_call', 'evidence.block']);
    const call = result.events[1].payload;
    assert.equal(call.model, 'fake-gauge');
    assert.deepEqual(call.output, { raw: 'null', truncated: false });
    assert.deepEqual(call.result, { ok: false, reason: REFUSED });
    assert.deepEqual(result.outcome, { status: 'blocked', caseId: 'c1', reason: REFUSED });
  });

  it('with ports.models not configured, a tie is blocked with "the triage port or model is not configured": no triage call, no model_call, no step (spec 10.2 bullet 11; interpret path rule)', (t) => {
    let asked = 0;
    const { record, result } = tieWith(t, { choose: () => { asked += 1; return { model: 'fake-gauge', choice: TIE[0] }; } }, { models: false });
    assert.equal(asked, 0);
    assert.deepEqual(typesOf(result.events), ['change.created', 'evidence.block']);
    assert.deepEqual(result.outcome, { status: 'blocked', caseId: 'c1', reason: 'the triage port or model is not configured' });
    assert.equal(record.byCase('c1').length, 2);
  });

  it('models that are equal at call time block as not configured: no triage call, no model_call, no step (spec 10.2 bullet 11)', (t) => {
    const record = openEventRecord(tmpDir(t));
    let asked = 0;
    const ports = { ...fakePorts(record), triage: { choose: () => { asked += 1; return { model: 'same', choice: TIE[0] }; } } };
    const engine = createEngine({ ...storeEgress(record), record, ports, legalStepsOf: tieRules });
    // The constructor refuses equal ids, so the ids are made equal after it, as a later change to ports could do.
    ports.models = { propose: 'same', gauge: 'same' };
    const result = engine.submit(cmd('change.created', 'c1'));
    assert.equal(asked, 0);
    assert.deepEqual(typesOf(result.events), ['change.created', 'evidence.block']);
    assert.deepEqual(result.outcome, { status: 'blocked', caseId: 'c1', reason: 'the triage port or model is not configured' });
  });

  it('a triage port with no choose method gives the same blocked outcome with no throw (interpret path rule)', (t) => {
    const { result } = tieWith(t, {});
    assert.deepEqual(typesOf(result.events), ['change.created', 'evidence.block']);
    assert.deepEqual(result.outcome, { status: 'blocked', caseId: 'c1', reason: 'the triage port or model is not configured' });
  });

  it('same log and facts give the same steps on a fresh engine on the same directory (spec 10.2 bullet 2; spec 12 decision 3)', (t) => {
    const dir = tmpDir(t);
    const record = openEventRecord(dir);
    seedPlanned(record, 'c1');
    seed(record, 'c1', USER, 'change.plan_approved');
    seed(record, 'k1', SYSTEM, 'task.created', { parentCaseId: 'c1', workItemId: 'w1' });
    const first = createEngine({ ...storeEgress(record), record, ports: fakePorts(record) });
    const second = createEngine({ ...storeEgress(record), record: openEventRecord(dir), ports: fakePorts(record) });
    for (const caseId of ['c1', 'k1']) {
      assert.deepEqual(second.steps(caseId), first.steps(caseId));
      assert.deepEqual(second.facts(caseId), first.facts(caseId));
    }
    // The child in Understand has one step: the propose role fills the scope.
    assert.equal(first.steps('k1').length, 1);
    assert.deepEqual(first.steps('c1'), []);
  });

  it('same state and facts give the same steps for different lastEvent values (legal-steps.js:214-215)', () => {
    const state = { kind: 'change', caseId: 'c1', state: 'Define', parent: null, link: null, closure: null };
    const facts = { openChildren: 0, blockerOpen: false, slotFilled: true };
    const lastEvents = [null, { type: 'change.requirements_approved' }, { type: 'change.created' }];
    const results = lastEvents.map((last) => legalSteps(state, last, facts));
    assert.equal(results[0].length, 1);
    for (const steps of results) assert.deepEqual(steps, results[0]);
  });
});

describe('engine: write path, refusals and actor rules (spec 10.1, 10.4, 12.2)', () => {
  it('the engine has exactly one .append( call site in src/engine.js (spec 12.2)', () => {
    const source = fs.readFileSync(new URL('../src/engine.js', import.meta.url), 'utf8');
    assert.equal((source.match(/\.append\(/g) ?? []).length, 1);
  });

  it('an illegal structured event is refused with the checkEvent reason and the log is unchanged (spec 10.1)', (t) => {
    const { record, engine } = setup(t);
    assert.deepEqual(engine.submit(cmd('change.accepted', 'c1')), {
      ok: false,
      reason: 'event type change.accepted is not legal from state None',
    });
    assert.equal(record.all().length, 0);
    engine.submit(cmd('change.created', 'c1'));
    const before = record.all().length;
    assert.deepEqual(engine.submit(cmd('change.requirements_approved', 'c1')), {
      ok: false,
      reason: 'event type change.requirements_approved is not legal from state Intake',
    });
    assert.equal(record.all().length, before);
  });

  it('change.withdrawn and change.not_feasible need a user; task.split and task.abandoned need a role or system (spec 10.4; case-state actor lists)', (t) => {
    const { record, engine } = setup(t);
    engine.submit(cmd('change.created', 'c1'));
    assert.deepEqual(engine.submit(cmd('change.withdrawn', 'c1', TRIAGE)), {
      ok: false,
      reason: 'actor kind role may not write change.withdrawn',
    });
    const withdrawn = engine.submit(cmd('change.withdrawn', 'c1', USER));
    assert.equal(withdrawn.ok, true);
    assert.deepEqual(withdrawn.outcome, { status: 'closed', caseId: 'c1', reason: 'Withdrawn' });

    engine.submit(cmd('change.created', 'c2'));
    assert.deepEqual(engine.submit(cmd('change.not_feasible', 'c2', TRIAGE)), {
      ok: false,
      reason: 'actor kind role may not write change.not_feasible',
    });
    assert.equal(engine.submit(cmd('change.not_feasible', 'c2', USER)).outcome.reason, 'Not feasible');

    seed(record, 'k1', SYSTEM, 'task.created', { parentCaseId: 'c9', workItemId: 'w1' });
    assert.deepEqual(engine.submit(cmd('task.split', 'k1', USER)), {
      ok: false,
      reason: 'actor kind user may not write task.split',
    });
    assert.equal(engine.submit(cmd('task.split', 'k1', SYSTEM)).outcome.reason, 'Split');

    seed(record, 'k2', SYSTEM, 'task.created', { parentCaseId: 'c9', workItemId: 'w2' });
    assert.deepEqual(engine.submit(cmd('task.abandoned', 'k2', USER)), {
      ok: false,
      reason: 'actor kind user may not write task.abandoned',
    });
    assert.equal(engine.submit(cmd('task.abandoned', 'k2', TRIAGE)).outcome.reason, 'Abandoned');
  });

  it('free text, evidence and non-transition commands are refused before any rule is read (spec 10.2 bullet 5; U11)', (t) => {
    const { record, engine } = setup(t);
    assert.deepEqual(engine.submit({ ...cmd('change.created', 'c1'), text: 'please start' }), {
      ok: false,
      reason: 'free text goes through submitText (U11), never through submit',
    });
    assert.deepEqual(engine.submit(cmd('evidence.scope', 'c1', SYSTEM, { outOfScope: true })), {
      ok: false,
      reason: 'evidence events are written by the engine only',
    });
    assert.deepEqual(engine.submit(cmd('propose.answer', 'c1')), {
      ok: false,
      reason: 'command type must be a change. or task. event',
    });
    assert.equal(record.all().length, 0);
  });

  it('a port that a step needs and that is missing throws a TypeError', (t) => {
    const record = openEventRecord(tmpDir(t));
    const engine = createEngine({ ...storeEgress(record), record, ports: { triage: { choose: () => assert.fail('no triage') } } });
    engine.submit(cmd('change.created', 'c1'));
    assert.throws(() => engine.submit(cmd('change.accepted', 'c1')), TypeError);
  });
});

describe('engine: evidence vocabulary for requirementIds (spec 9.2; U6)', () => {
  it('evidence.slot_filled refuses requirementIds that is not an array of non-empty strings, and accepts a valid array or no key (spec 9.2)', () => {
    const write = (requirementIds) => evidenceProblem('evidence.slot_filled', { slot: 'requirements', requirementIds });
    assert.equal(typeof write('r1'), 'string');
    assert.equal(typeof write(['r1', '']), 'string');
    assert.equal(typeof write([1]), 'string');
    assert.equal(typeof write(['r1', null]), 'string');
    assert.equal(write(['r1', 'r2']), null);
    assert.equal(evidenceProblem('evidence.slot_filled', { slot: 'requirements' }), null);
  });

  it('evidence.slot_filled refuses an empty requirementIds array, with a message (spec 9.2; U6)', () => {
    const problem = evidenceProblem('evidence.slot_filled', { slot: 'requirements', requirementIds: [] });
    assert.equal(typeof problem, 'string');
    assert.match(problem, /requirementIds/);
  });

  it('evidence.slot_filled refuses requirementIds on any slot other than requirements (spec 9.2; U6)', () => {
    const problem = evidenceProblem('evidence.slot_filled', { slot: 'plan', requirementIds: ['r1'] });
    assert.equal(typeof problem, 'string');
    assert.match(problem, /requirementIds/);
    assert.equal(evidenceProblem('evidence.slot_filled', { slot: 'plan' }), null);
  });
});

describe('engine: the writes of a passing answer (answerWrites; spec 9.2, 9.4, 10.2)', () => {
  const { slots } = getSlotDefinitions();
  const WORK_ITEM = { id: 'w1', objective: 'Add the helper', files: [], dependsOn: [], covers: [] };

  it('an event_choice answer is a transition with the body event and payload (spec 10.2 bullet 8)', () => {
    const body = { event: 'task.escalated', payload: { reason: 'stuck' } };
    assert.deepEqual(answerWrites(slots[SCOPE], SCOPE, body), {
      transition: { type: 'task.escalated', payload: { reason: 'stuck' } },
    });
  });

  it('the plan answer writes evidence.plan, then evidence.slot_filled for plan, in that order (spec 9.4)', () => {
    assert.deepEqual(answerWrites(slots.plan, 'plan', { workItems: [WORK_ITEM] }), {
      evidence: [
        ['evidence.plan', { workItems: [WORK_ITEM] }],
        ['evidence.slot_filled', { slot: 'plan' }],
      ],
    });
  });

  it('the requirements answer writes slot_filled with the requirementIds of its two requirements (spec 9.2)', () => {
    const body = { requirements: [{ id: 'r1', text: 'The page loads.' }, { id: 'r2', text: 'The footer shows.' }] };
    assert.deepEqual(answerWrites(slots.requirements, 'requirements', body), {
      evidence: [['evidence.slot_filled', { slot: 'requirements', requirementIds: ['r1', 'r2'] }]],
    });
  });

  it('a plain slot (no shipped slot has this shape, so a one-off object body) writes slot_filled with its slot name only (spec 9.4)', () => {
    const plain = { body: { type: 'object' } };
    assert.deepEqual(answerWrites(plain, 'other', {}), { evidence: [['evidence.slot_filled', { slot: 'other' }]] });
  });
});
