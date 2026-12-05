import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createEngine, evidenceProblem } from '../src/engine.js';
import { openEventRecord } from '../src/event-record.js';
import { TEST_REPO, localEgress, storeEgress } from './egress-helper.js';

// U18: the records of model calls and of attempts (spec 10.2 bullet 12; spec 10.3 bullet 18). Every port is a fake and the record is real,
// in a temp directory. No test makes a model, network or clock call. The secret fixture is built at run time from fragments.

const USER = { kind: 'user' };
const SYSTEM = { kind: 'system' };
const ROLE_PROPOSE = { kind: 'role', role: 'propose' };
const SECRET = 'AK' + 'IA' + 'A'.repeat(16);

const cmd = (type, caseId, actor = USER, payload = {}) => ({ type, caseId, actor, payload });
const seed = (record, caseId, actor, type, payload = {}) => record.append({ caseId, actor, type, payload });
const eventsOf = (record, caseId, type) => record.byCase(caseId).filter((e) => e.type === type);
const callsOf = (record, caseId) => eventsOf(record, caseId, 'evidence.model_call').map((e) => e.payload);

function tmpDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'orch-records-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

const answer = (body) => ({ kind: 'answer', body });
const item = (id, { files = [], covers = [] } = {}) => ({ id, objective: `do ${id}`, files, dependsOn: [], covers });
const planReply = (...items) => answer({ workItems: items });
// Passes every plan code criterion when the graph has a.js and r1 is a requirement.
const PASSING = planReply(item('w1', { files: ['a.js'], covers: ['r1'] }));
// Fails plan_files_in_graph when the graph lacks x.js.
const MISSING_FILE = planReply(item('w1', { files: ['x.js'], covers: ['r1'] }));
const GRAPH_WITHOUT_X = { hasFile: (p) => p !== 'x.js' };
const YES = (judgeModel = 'fake-gauge') => ({ model: judgeModel, verdict: { verdict: 'Yes', reason: 'ok', quote: 'a.js' } });

// A change case in Define with the requirements filled, ready for the plan fill (spec 9.2). The plan fill calls propose, then the code
// criteria, then the gauge. Options: the propose replies (the last repeats), the graph, the models map (undefined: none), the gauge
// (withGauge false: no gauge port), a judge for the gauge calls, and the egress option.
function planWorld(t, {
  replies,
  graph = { hasFile: () => true },
  models = { propose: 'fake-propose', gauge: 'fake-gauge' },
  withGauge = true,
  judge = () => YES(),
  noEgress = false,
}) {
  const record = openEventRecord(tmpDir(t));
  const calls = { propose: [], gauge: 0 };
  let next = 0;
  const ports = {
    propose: {
      fill: (arg) => {
        calls.propose.push(arg);
        const reply = replies[Math.min(next, replies.length - 1)];
        next += 1;
        return reply;
      },
    },
    ontology: { check: () => null },
  };
  if (graph !== null) ports.graph = graph;
  if (models !== null) ports.models = models;
  if (withGauge) {
    ports.gauge = {
      judge: (arg) => {
        calls.gauge += 1;
        return judge(arg);
      },
    };
  }
  if (!noEgress) storeEgress(record);
  const engine = createEngine({ repositoryId: TEST_REPO, record, ports });
  seed(record, 'c1', USER, 'change.created');
  seed(record, 'c1', USER, 'change.accepted');
  seed(record, 'c1', SYSTEM, 'evidence.slot_filled', { slot: 'requirements', requirementIds: ['r1'] });
  return { record, engine, calls };
}

describe('U18 propose and gauge records (spec 10.2 bullet 12; spec 10.3 bullet 18)', () => {
  it('a propose call is recorded with its role, model, input, output and a passing result, before the gauge calls', (t) => {
    const { record, engine } = planWorld(t, { replies: [PASSING] });
    engine.submit(cmd('change.requirements_approved', 'c1'));
    const calls = callsOf(record, 'c1');
    assert.deepEqual(calls.map((c) => c.role), ['propose', 'triage', 'triage', 'triage']);
    const [propose] = calls;
    assert.equal(propose.model, 'fake-propose');
    assert.equal(propose.input.caseId, 'c1');
    assert.ok(propose.input.schema !== undefined, 'the input is the call the propose role got');
    assert.equal(typeof propose.output.raw, 'string');
    assert.equal(propose.output.truncated, false);
    assert.deepEqual(propose.result, { ok: true, reason: null });
  });

  it('a propose reply that fails the envelope check is recorded with ok false, then the TypeError is thrown', (t) => {
    const { record, engine } = planWorld(t, { replies: [{ body: { workItems: [] } }] });
    assert.throws(() => engine.submit(cmd('change.requirements_approved', 'c1')), /reply\.kind/);
    const [propose] = callsOf(record, 'c1');
    assert.equal(propose.role, 'propose');
    assert.equal(propose.result.ok, false);
    assert.match(propose.result.reason, /reply\.kind/);
  });

  it('without a models map the propose record names the propose port, not an invented model name (limit (v))', (t) => {
    const { record, engine } = planWorld(t, { replies: [PASSING], models: null, withGauge: false });
    engine.submit(cmd('change.requirements_approved', 'c1'));
    const [propose] = callsOf(record, 'c1');
    assert.equal(propose.role, 'propose');
    assert.equal(propose.model, 'propose port');
  });

  it('an egress refusal makes no model call: the refusal is written, and no model_call and no propose call happen (spec 10.7 bullet 5)', (t) => {
    const { record, engine, calls } = planWorld(t, { replies: [PASSING], noEgress: true });
    engine.submit(cmd('change.requirements_approved', 'c1'));
    assert.equal(calls.propose.length, 0);
    assert.equal(callsOf(record, 'c1').length, 0);
    assert.equal(eventsOf(record, 'c1', 'evidence.egress_refused').length, 1);
  });

  it('a gauge reply from another model is recorded with ok false, then the TypeError is thrown (spec 10.2 bullet 12)', (t) => {
    const { record, engine } = planWorld(t, { replies: [PASSING], judge: () => YES('other-model') });
    assert.throws(() => engine.submit(cmd('change.requirements_approved', 'c1')), /configured gauge model/);
    const last = callsOf(record, 'c1').at(-1);
    assert.equal(last.role, 'triage');
    assert.equal(last.model, 'other-model');
    assert.deepEqual(last.result, { ok: false, reason: 'the reply did not come from the triage model' });
  });
});

describe('U18 attempts and code verdicts (spec 10.3 bullet 18)', () => {
  it('a failed code check writes its attempt with every code verdict: the failed one with its values, the others as passes', (t) => {
    const { record, engine } = planWorld(t, { replies: [MISSING_FILE, PASSING], graph: GRAPH_WITHOUT_X });
    engine.submit(cmd('change.requirements_approved', 'c1'));
    const [failed] = eventsOf(record, 'c1', 'evidence.slot_attempt').map((e) => e.payload);
    assert.equal(failed.outcome, 'failed');
    assert.deepEqual(failed.failed, ['plan_files_in_graph']);
    assert.deepEqual(failed.verdicts.map((v) => [v.criterion, v.check, v.passed]), [
      ['plan_files_in_graph', 'plan_files_in_graph', false],
      ['plan_criteria_covered', 'plan_criteria_covered', true],
      ['plan_no_cycles', 'plan_no_cycles', true],
      ['plan_ontology_consistent', 'plan_ontology_consistent', true],
    ]);
    assert.notEqual(failed.verdicts[0].values, null, 'a failed verdict carries its values');
    assert.equal(failed.verdicts[1].values, null, 'a pass carries null values');
    // For a code-only failure, failed is the ids of the failed verdicts.
    assert.deepEqual(failed.failed, failed.verdicts.filter((v) => !v.passed).map((v) => v.criterion));
  });

  it('a failed gauge criterion names that criterion in failed, keeps verdicts to the code criteria, and its verdict is in its model_call', (t) => {
    const { record, engine } = planWorld(t, {
      replies: [PASSING, PASSING],
      judge: (arg) => (arg.criterion.id === 'plan_verifiable'
        ? { model: 'fake-gauge', verdict: { verdict: 'Not sure', reason: 'unclear' } }
        : YES()),
    });
    engine.submit(cmd('change.requirements_approved', 'c1'));
    const [failed] = eventsOf(record, 'c1', 'evidence.slot_attempt').map((e) => e.payload);
    assert.equal(failed.outcome, 'failed');
    assert.deepEqual(failed.failed, ['plan_verifiable']);
    assert.deepEqual(failed.verdicts.map((v) => v.criterion), [
      'plan_files_in_graph', 'plan_criteria_covered', 'plan_no_cycles', 'plan_ontology_consistent',
    ]);
    assert.ok(failed.verdicts.every((v) => v.passed), 'every code criterion passed in this attempt');
    const gauge = callsOf(record, 'c1').find((c) => c.role === 'triage' && c.input.criterionId === 'plan_verifiable');
    assert.equal(gauge.output.verdict, 'Not sure');
  });

  it('a blocked code check writes no slot_attempt and returns blocked with its reason (limit (v))', (t) => {
    const { record, engine } = planWorld(t, { replies: [PASSING], graph: null });
    const result = engine.submit(cmd('change.requirements_approved', 'c1'));
    assert.equal(result.outcome.status, 'blocked');
    assert.equal(result.outcome.reason, 'plan_files_in_graph needs the code graph (U12)');
    assert.equal(eventsOf(record, 'c1', 'evidence.slot_attempt').length, 0);
    assert.deepEqual(callsOf(record, 'c1').map((c) => c.role), ['propose']);
  });

  it('the attempt validator accepts an attempt with no verdicts, and a valid verdicts list', () => {
    const base = { slot: 'plan', outcome: 'passed', coached: null, failed: [], answer: {} };
    assert.equal(evidenceProblem('evidence.slot_attempt', base), null);
    const verdicts = [{ criterion: 'plan_no_cycles', check: 'plan_no_cycles', passed: true, values: null }];
    assert.equal(evidenceProblem('evidence.slot_attempt', { ...base, verdicts }), null);
  });

  it('the attempt validator refuses a verdicts list of the wrong shape', () => {
    const base = { slot: 'plan', outcome: 'passed', coached: null, failed: [], answer: {} };
    const bad = [
      [{ criterion: '', check: 'c', passed: true, values: null }],
      [{ criterion: 'c', check: 'c', passed: 'yes', values: null }],
      [{ criterion: 'c', check: 'c', passed: true, values: { a: 1 } }],
      [{ criterion: 'c', check: 'c', passed: false, values: 'text' }],
    ];
    for (const verdicts of bad) {
      assert.notEqual(evidenceProblem('evidence.slot_attempt', { ...base, verdicts }), null);
    }
    assert.notEqual(evidenceProblem('evidence.slot_attempt', { ...base, verdicts: 'no' }), null);
  });
});

// A task case in Execute with a code port (spec 7.4, 10.2 bullet 10). The code port runs once, with the reply given.
function codeWorld(t, runReply) {
  const record = openEventRecord(tmpDir(t));
  const plan = [{ id: 'w1', objective: 'do w1', files: ['a.js'], dependsOn: [], covers: [] }];
  const calls = { run: 0 };
  const ports = {
    propose: { fill: () => ({ kind: 'answer', body: { workItems: plan } }) },
    triage: { choose: ({ candidates }) => ({ model: 'fake-gauge', choice: candidates[0] }) },
    graph: { hasFile: () => true },
    ontology: { check: () => null },
    code: {
      run: () => {
        calls.run += 1;
        return runReply;
      },
    },
  };
  const engine = createEngine({ ...storeEgress(record), record, ports });
  seed(record, 'c1', USER, 'change.created');
  seed(record, 'c1', USER, 'change.accepted');
  seed(record, 'c1', SYSTEM, 'evidence.slot_filled', { slot: 'requirements' });
  seed(record, 'c1', USER, 'change.requirements_approved');
  seed(record, 'c1', SYSTEM, 'evidence.plan', { workItems: plan });
  seed(record, 'c1', SYSTEM, 'evidence.slot_filled', { slot: 'plan' });
  seed(record, 'c1', USER, 'change.plan_approved');
  seed(record, 'k1', SYSTEM, 'task.created', { parentCaseId: 'c1', workItemId: 'w1' });
  return { record, engine, calls };
}

describe('U18 code records (spec 10.2 bullet 12)', () => {
  it('a code call is recorded with the role code and the code port name when its reply names no model', (t) => {
    const { record, engine } = codeWorld(t, { done: true, evidence: [] });
    engine.submit(cmd('task.scope_recorded', 'k1', ROLE_PROPOSE));
    // The first code call is the Implement step, which transitions on done (its target is task.change_complete).
    const [code] = callsOf(record, 'k1').filter((c) => c.role === 'code');
    assert.equal(code.model, 'code port');
    assert.deepEqual(code.input, { method: 'run', target: 'task.change_complete' });
    assert.deepEqual(code.result, { ok: true, reason: null });
  });

  it('a code reply that names its model keeps that model in the record', (t) => {
    const { record, engine } = codeWorld(t, { done: true, evidence: [], model: 'fake-code' });
    engine.submit(cmd('task.scope_recorded', 'k1', ROLE_PROPOSE));
    const [code] = callsOf(record, 'k1').filter((c) => c.role === 'code');
    assert.equal(code.model, 'fake-code');
  });

  it('a code reply of the wrong shape is recorded with ok false, then the TypeError is thrown', (t) => {
    const { record, engine } = codeWorld(t, { done: 'yes', evidence: [] });
    assert.throws(() => engine.submit(cmd('task.scope_recorded', 'k1', ROLE_PROPOSE)), /code port must return/);
    const code = callsOf(record, 'k1').filter((c) => c.role === 'code');
    assert.equal(code.length, 1);
    assert.deepEqual(code[0].result, { ok: false, reason: 'code reply is not of the expected shape' });
  });
});

describe('U18 refused triage reply (the U17 gap; spec 10.2 bullet 12; Navigator decision, task k0nv1rnqv)', () => {
  it('a triage reply that the secret check refuses is recorded redacted, then secret_refused, and the secret is stored nowhere', (t) => {
    const record = openEventRecord(tmpDir(t));
    // Not a candidates list, so the reply is malformed. Its raw copy holds the secret, so the model_call record is refused.
    const reply = { model: 'fake-gauge', extra: SECRET };
    const ports = {
      triage: { interpret: () => reply, choose: () => ({ model: 'fake-gauge', choice: null }) },
      models: { propose: 'fake-propose', gauge: 'fake-gauge' },
    };
    const engine = createEngine({ ...storeEgress(record), record, ports });
    assert.equal(engine.submit(cmd('change.created', 'c1')).ok, true);
    const result = engine.submitText({ caseId: 'c1', actor: USER, text: 'yes, go ahead' });
    assert.equal(result.outcome.status, 'blocked');
    assert.equal(result.outcome.reason, 'secret_in_payload');
    assert.deepEqual(callsOf(record, 'c1'), [{
      role: 'triage',
      model: 'fake-gauge',
      input: { redacted: true },
      output: { refused: true },
      result: { ok: false, reason: 'secret_in_payload' },
    }]);
    assert.deepEqual(eventsOf(record, 'c1', 'evidence.secret_refused').map((e) => e.payload), [
      { path: 'payload.output.raw', pattern: 'aws_access_key', source: 'evidence.model_call' },
    ]);
    assert.equal(JSON.stringify(record.all()).includes(SECRET), false, 'no stored event holds the secret');
  });
});
