import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createEngine, evidenceProblem } from '../src/engine.js';
import { openEventRecord } from '../src/event-record.js';
import { makeGraph } from '../src/code-graph.js';
import { createOntologyPort } from '../src/inference.js';
import { answerStringsOf } from '../src/gauge.js';
import { ONTOLOGY_VERSION } from '../src/ontology.js';
import { POLICY_VERSION } from '../src/policy-rules.js';
import { storeEgress } from './egress-helper.js';

// U25 Part B (spec 10.6, lines 885 to 895): the engine writes one evidence.inference per inference use, at the plan ontology check.
// The ports are fakes, or the real ontology port (src/inference.js), which is pure code. No model or network call is made by the test.
// The record is real. Each assertion on a plan flow is about the events of case c1.

const USER = { kind: 'user' };
const SYSTEM = { kind: 'system' };

const cmd = (type, caseId, actor = USER, payload = {}) => ({ type, caseId, actor, payload });
const seed = (record, caseId, actor, type, payload = {}) => record.append({ caseId, actor, type, payload });
const countOf = (record, caseId, type) => record.byCase(caseId).filter((e) => e.type === type).length;
const inferencesOf = (record, caseId) => record.byCase(caseId).filter((e) => e.type === 'evidence.inference');

function tmpDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'orch-engine-inference-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

// Slices. A File with fanIn 50 is a HighImpactFile by the EquivalentClasses axiom of src/ontology.js (fanIn above 40).
const fileWithFanIn = (file, fanIn = 50) => [
  { s: `file:${file}`, p: 'isA', o: 'File' },
  { s: `file:${file}`, p: 'fanIn', o: fanIn },
];
const graphOf = (kind, triples = []) => makeGraph({ name: kind, kind, source: 'engine-inference-test', triples });
const sliceOf = (triples) => ({
  facts: graphOf('fact', triples),
  evidence: graphOf('evidence'),
  overlay: graphOf('overlay'),
  caseState: {},
  scope: {},
});
const SLICE_A = sliceOf(fileWithFanIn('a.js'));
const HINT_SLICE = { ...SLICE_A, facts: makeGraph({ name: 'hints', kind: 'hint', source: 'engine-inference-test', triples: fileWithFanIn('a.js') }) };
const VERSIONS = Object.freeze({ ontology: ONTOLOGY_VERSION, policy: POLICY_VERSION });
// A valid result of inferFor that infers nothing, for the tests where the facts do not matter.
const EMPTY_INFERENCE = Object.freeze({ facts: Object.freeze([]), versions: VERSIONS });

// Plan envelopes (spec 7.3, 9.2). PASSING passes every plan code criterion when the graph has a.js and r1 is a requirement.
const answer = (body) => ({ kind: 'answer', body });
const item = (id, { files = [], dependsOn = [], covers = [] } = {}) => ({ id, objective: `do ${id}`, files, dependsOn, covers });
const planReply = (...items) => answer({ workItems: items });
const PASSING = planReply(item('w1', { files: ['a.js'], covers: ['r1'] }));
const MISSING_FILE = planReply(item('w1', { files: ['x.js'], covers: ['r1'] }));
// Fails plan_criteria_covered (no work item covers r1) and passes plan_files_in_graph. Two failed attempts that coach the same criterion in a row
// are a no-progress stop (slotStopOf in src/engine.js), so the two failures of the plan test below coach different criteria.
const NOT_COVERED = planReply(item('w1', { files: ['a.js'] }));
const GRAPH_WITHOUT_X = { hasFile: (p) => p !== 'x.js' };

// The define and requirements steps of a change case, as the engine-loop tests seed them. Nothing advances until a submit.
function seedDefine(record, caseId) {
  seed(record, caseId, USER, 'change.created');
  seed(record, caseId, USER, 'change.accepted');
}
function seedRequirements(record, caseId, requirementIds = ['r1']) {
  seed(record, caseId, SYSTEM, 'evidence.slot_filled', { slot: 'requirements', requirementIds });
}

// The gauge and models ports (fakes). The gauge says Yes with a quote from the answer, as in test/engine-loop.test.js.
function gaugePorts(log) {
  return {
    models: { propose: 'stub-propose', gauge: 'stub-gauge' },
    gauge: {
      judge: ({ criterion, answer: body }) => {
        log.push('gauge');
        return { model: 'stub-gauge', verdict: { verdict: 'Yes', reason: 'checkable', quote: answerStringsOf(body)[0] } };
      },
    },
  };
}

// The engine on a record with the plan flow's fake ports. The propose role gives its replies in order, and the last one repeats. The gauge is
// absent unless withGauge, so a plan that passes every code criterion is then blocked (as in test/engine-loop.test.js). The ontology port is
// the one given. The case is seeded through requirements, so a submit of change.requirements_approved starts the plan slot.
function planWorld(t, { ontology, replies = [PASSING], graph = { hasFile: () => true }, withGauge = false, log = [] } = {}) {
  const record = openEventRecord(tmpDir(t));
  const fillArgs = [];
  const ports = {
    graph,
    ontology,
    triage: { choose: ({ candidates }) => ({ model: 'stub-triage', choice: candidates[0] }) },
    propose: {
      fill: (arg) => {
        fillArgs.push(arg);
        log.push('propose');
        return replies[Math.min(fillArgs.length, replies.length) - 1];
      },
    },
    ...(withGauge ? gaugePorts(log) : {}),
  };
  const engine = createEngine({ ...storeEgress(record), record, ports });
  seedDefine(record, 'c1');
  seedRequirements(record, 'c1');
  return { record, engine, fillArgs, log };
}

// A change case with its plan filled and the plan approval waiting (state Plan, plan slot filled). Nothing advances.
function seedPlanFilled(record, caseId) {
  seedDefine(record, caseId);
  seedRequirements(record, caseId);
  seed(record, caseId, USER, 'change.requirements_approved');
  seed(record, caseId, SYSTEM, 'evidence.plan', { workItems: [item('w1', { files: ['a.js'], covers: ['r1'] })] });
  seed(record, caseId, SYSTEM, 'evidence.slot_filled', { slot: 'plan' });
}

describe('evidence.inference validator (spec 10.6 bullet 6, line 887)', () => {
  it('refuses a fact with no trust, with another trust or with no justification, and accepts a valid payload (spec 10.6 bullet 6, line 887)', () => {
    const fact = { s: 'file:a.js', p: 'isA', o: 'HighImpactFile', trust: 'evidence', justification: 'ontology v: file:a.js has fanIn 50' };
    const { trust, ...noTrust } = fact;
    const { justification, ...noJustification } = fact;
    const payload = (f) => ({ facts: [f], versions: { ...VERSIONS } });

    const missingTrust = evidenceProblem('evidence.inference', payload(noTrust));
    assert.equal(typeof missingTrust, 'string');
    assert.match(missingTrust, /trust/);

    const otherTrust = evidenceProblem('evidence.inference', payload({ ...fact, trust: 'model' }));
    assert.equal(typeof otherTrust, 'string');
    assert.match(otherTrust, /trust/);

    const missingJustification = evidenceProblem('evidence.inference', payload(noJustification));
    assert.equal(typeof missingJustification, 'string');
    assert.match(missingJustification, /justification/);

    const emptyJustification = evidenceProblem('evidence.inference', payload({ ...fact, justification: '' }));
    assert.equal(typeof emptyJustification, 'string');
    assert.match(emptyJustification, /justification/);

    assert.equal(typeof evidenceProblem('evidence.inference', { facts: [], versions: { ...VERSIONS }, extra: 1 }), 'string');
    assert.equal(evidenceProblem('evidence.inference', payload(fact)), null);
    assert.equal(evidenceProblem('evidence.inference', { facts: [], versions: { ...VERSIONS } }), null);
  });
});

describe('the ontology port inference (spec 10.6 bullets 4, 5, 13 and 14)', () => {
  it('a hint graph in the slice makes inferFor throw TypeError, and the plan check writes no evidence.inference (spec 10.6 bullet 4, line 885)', (t) => {
    const port = createOntologyPort({ sliceFor: () => HINT_SLICE });
    assert.throws(() => port.inferFor('c1'), (err) => err instanceof TypeError && /hint graph/.test(err.message));

    const { record, engine } = planWorld(t, { ontology: port });
    assert.throws(
      () => engine.submit(cmd('change.requirements_approved', 'c1')),
      (err) => err instanceof TypeError && /hint graph/.test(err.message),
    );
    assert.equal(countOf(record, 'c1', 'evidence.inference'), 0);
  });

  it('two inferFor calls on the same port and slice give deep-equal results (spec 10.6 bullet 5, line 886)', () => {
    const port = createOntologyPort({ sliceFor: () => SLICE_A });
    const first = port.inferFor('c1');
    assert.equal(first.facts.length, 1, 'the fixture infers one fact');
    assert.deepEqual(port.inferFor('c1'), first);
    assert.deepEqual(first.versions, VERSIONS);
  });

  it('the stored evidence.inference payload deep-equals a fresh inferFor of the case (spec 10.6 bullet 13, line 894)', (t) => {
    const port = createOntologyPort({ sliceFor: () => SLICE_A });
    const { record, engine } = planWorld(t, { ontology: port, withGauge: false });
    engine.submit(cmd('change.requirements_approved', 'c1'));
    const stored = inferencesOf(record, 'c1');
    assert.equal(stored.length, 1);
    assert.equal(stored[0].payload.facts.length, 1, 'the fixture infers one fact');
    assert.deepEqual(stored[0].payload, port.inferFor('c1'));
  });

  it('inferFor of one case uses only the slice of that case (spec 10.6 bullet 14, line 895)', () => {
    const slices = { c1: sliceOf(fileWithFanIn('a.js')), c2: sliceOf(fileWithFanIn('b.js')) };
    const port = createOntologyPort({ sliceFor: (caseId) => slices[caseId] });
    assert.deepEqual(port.inferFor('c1').facts.map((f) => f.s), ['file:a.js']);
    assert.deepEqual(port.inferFor('c2').facts.map((f) => f.s), ['file:b.js']);
    assert.throws(() => port.inferFor('c3'), /no slice for case c3/);
  });
});

describe('the plan check writes evidence.inference (spec 10.6 bullets 7, 8 and 11)', () => {
  it('the inference write leaves the state and the legal steps unchanged, writes one evidence.inference and does not requeue the case (spec 10.6 bullet 8, line 889)', (t) => {
    const log = [];
    const port = createOntologyPort({ sliceFor: () => SLICE_A });
    const record = openEventRecord(tmpDir(t));
    const fillArgs = [];
    const ports = {
      graph: { hasFile: () => true },
      ontology: port,
      triage: { choose: ({ candidates }) => ({ model: 'stub-triage', choice: candidates[0] }) },
      propose: {
        fill: (arg) => {
          fillArgs.push(arg);
          return PASSING;
        },
      },
      ...gaugePorts(log),
    };
    const engine = createEngine({ ...storeEgress(record), record, ports });
    seedPlanFilled(record, 'c1');
    const stateBefore = engine.state('c1');
    const stepsBefore = engine.steps('c1');
    assert.equal(stateBefore.state, 'Plan');

    // The amendment clears the plan slot, so the plan is filled again: one propose call, one inference write, then the approval waits again.
    const result = engine.submit(cmd('amend', 'c1', USER, { text: 'Add a check.' }));
    assert.equal(result.ok, true);
    assert.deepEqual(engine.state('c1'), stateBefore);
    assert.deepEqual(engine.steps('c1'), stepsBefore);
    assert.equal(result.events.filter((e) => e.type === 'evidence.inference').length, 1);
    assert.equal(fillArgs.length, 1, 'the write does not requeue the case, so the plan is filled once');
  });

  it('the inference write makes no model call: nothing runs between inferFor and the check (spec 10.6 bullet 7, line 888)', (t) => {
    const log = [];
    const ontology = {
      inferFor: () => {
        log.push('inferFor');
        return EMPTY_INFERENCE;
      },
      check: () => {
        log.push('check');
        return null;
      },
    };
    const { record, engine, fillArgs } = planWorld(t, { ontology, replies: [PASSING], withGauge: true, log });
    const result = engine.submit(cmd('change.requirements_approved', 'c1'));
    assert.equal(result.ok, true);
    assert.equal(fillArgs.length, 1);
    const at = log.indexOf('inferFor');
    assert.notEqual(at, -1, 'inferFor was called');
    assert.equal(log[at + 1], 'check', 'the write sits between inferFor and check, and no model call is there');
    assert.ok(log.indexOf('gauge') > at + 1, 'the gauge runs after the check, so it is outside the write');
    assert.equal(countOf(record, 'c1', 'evidence.inference'), 1);
  });

  it('a contradiction rejects the answer with its justification as the reason, and writes no answer or question (spec 10.6 bullet 11, line 892)', (t) => {
    const JUSTIFICATION = 'Requirement r1 conflicts with the ontology';
    let checks = 0;
    const ontology = {
      check: () => {
        checks += 1;
        return checks === 1 ? JUSTIFICATION : null;
      },
      inferFor: () => EMPTY_INFERENCE,
    };
    const { record, engine, fillArgs } = planWorld(t, { ontology, replies: [PASSING, PASSING] });
    const result = engine.submit(cmd('change.requirements_approved', 'c1'));

    // (1) The first attempt is the contradicted answer: its only failed verdict is plan_ontology_consistent, with the justification.
    const attempts = record.byCase('c1').filter((e) => e.type === 'evidence.slot_attempt' && e.payload.slot === 'plan');
    assert.equal(attempts[0].payload.outcome, 'failed');
    const failed = attempts[0].payload.verdicts.filter((v) => !v.passed);
    assert.deepEqual(failed.map((v) => v.criterion), ['plan_ontology_consistent']);
    assert.equal(failed[0].passed, false);
    assert.deepEqual(failed[0].values, { justification: JUSTIFICATION });

    // (2) The rejected answer is not an answer or a question for the user. (No gauge is configured, so the plan is blocked; the
    // evidence.plan count is not asserted, because it is 0 in this flow whether or not the answer was rejected.)
    assert.equal(countOf(record, 'c1', 'evidence.answer'), 0);
    assert.equal(countOf(record, 'c1', 'evidence.request'), 0);
    assert.deepEqual(result.outcome, {
      status: 'blocked',
      caseId: 'c1',
      reason: 'gauge port not configured: plan_verifiable',
    });

    // (3) The coach text of src/slot-contracts.js (plan_ontology_consistent) reaches the next propose call.
    assert.equal(fillArgs.length, 2);
    assert.deepEqual(fillArgs[1].coach, {
      criterionId: 'plan_ontology_consistent',
      text: `This contradiction exists: ${JUSTIFICATION}. Correct it.`,
    });
  });
});

describe('evidence.inference per plan attempt (spec 10.6 bullet 8, line 889)', () => {
  it('a plan with two failed attempts writes one evidence.inference before each attempt (spec 10.6 bullet 8, line 889)', (t) => {
    const { record, engine } = planWorld(t, {
      ontology: createOntologyPort({ sliceFor: () => SLICE_A }),
      replies: [MISSING_FILE, NOT_COVERED, PASSING],
      graph: GRAPH_WITHOUT_X,
    });
    engine.submit(cmd('change.requirements_approved', 'c1'));
    // Two failed attempts, each after its inference. The third answer passes every code criterion, and the gauge is absent, so its
    // own inference is written too (one per plan attempt) and the case is blocked with no slot attempt.
    const sequence = record.byCase('c1')
      .map((e) => e.type)
      .filter((type) => type === 'evidence.inference' || type === 'evidence.slot_attempt');
    assert.deepEqual(sequence, [
      'evidence.inference', 'evidence.slot_attempt',
      'evidence.inference', 'evidence.slot_attempt',
      'evidence.inference',
    ]);
    const outcomes = record.byCase('c1')
      .filter((e) => e.type === 'evidence.slot_attempt')
      .map((e) => e.payload.outcome);
    assert.deepEqual(outcomes, ['failed', 'failed']);
  });
});
