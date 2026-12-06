import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { CODE_CALL_MAX_TURNS, CODE_WORK_MAX_ATTEMPTS, createEngine, evidenceProblem } from '../src/engine.js';
import { legalSteps } from '../src/legal-steps.js';
import { openEventRecord } from '../src/event-record.js';
import { answerStringsOf } from '../src/gauge.js';
import { getSlotDefinitions } from '../src/slot-contracts.js';
import { TEST_REPO, localEgress, storeEgress } from './egress-helper.js';

// U23 (spec 10.8 bullet 3): every covered block site writes one evidence.block, and engine.blockJustification reads it from the record.
// Covered sites: slot stop, egress refusal, secret refusal and tool block (the request gate with the graph port missing). The open-child
// block is read from the children (its own tests are in engine-sessions.test.js). Every port is a fake and the record is real. No test makes a
// model, network or clock call. The secret fixture is built at run time from fragments.

const USER = { kind: 'user' };
const SYSTEM = { kind: 'system' };
const SECRET = 'AK' + 'IA' + 'A'.repeat(16);
const REQUIREMENTS = getSlotDefinitions().slots.requirements;
const RCRITERION = REQUIREMENTS.criteria[0].id;

const cmd = (type, caseId, actor = USER, payload = {}) => ({ type, caseId, actor, payload });
const eventsOf = (record, caseId, type) => record.byCase(caseId).filter((e) => e.type === type);
const requirementsBody = (text) => ({ requirements: [{ id: 'r1', text }] });
const PASSING = { kind: 'answer', body: requirementsBody('The page loads.') };
const yesVerdict = (answer) => ({ verdict: 'Yes', reason: 'checkable', quote: answerStringsOf(answer)[0] });
const graphRequest = () => ({
  kind: 'tool_request',
  tool: 'graph_locate',
  arguments: { name: 'page' },
  request_reason: { criterion_id: RCRITERION, unknown: 'where page is declared' },
});

function tmpDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'orch-block-justification-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

// A change case engine. The propose role replies in order, the last reply repeats. The gauge answers with gaugeReply, Yes by default.
// withGraph false leaves out the graph port. The record is real.
function world(t, {
  proposeReplies = [PASSING],
  gaugeReply = (arg) => ({ model: 'fake-gauge', verdict: yesVerdict(arg.answer) }),
  withGraph = true,
  triage,
  legalStepsOf,
  code,
  workArea,
} = {}) {
  const record = openEventRecord(tmpDir(t));
  const calls = { propose: 0, gauge: 0, tool: 0, triage: 0 };
  let seq = 0;
  const ports = {
    ...(withGraph ? { graph: { hasFile: () => true } } : {}),
    ontology: { check: () => null },
    models: { propose: 'fake-propose', gauge: 'fake-gauge' },
    propose: {
      fill: () => {
        calls.propose += 1;
        return proposeReplies[Math.min(calls.propose, proposeReplies.length) - 1];
      },
    },
    gauge: {
      judge: (arg) => {
        calls.gauge += 1;
        return gaugeReply(arg);
      },
    },
    tool: { call: () => { calls.tool += 1; return { hits: [] }; } },
  };
  if (code !== undefined) ports.code = code;
  if (triage !== undefined) {
    ports.triage = Object.fromEntries(Object.entries(triage).map(([name, fn]) => [name, (arg) => { calls.triage += 1; return fn(arg); }]));
  }
  const engine = createEngine({
    repositoryId: TEST_REPO,
    record,
    ports,
    newRequestId: () => `req-${++seq}`,
    ...(legalStepsOf !== undefined ? { legalStepsOf } : {}),
    ...(workArea !== undefined ? { workArea } : {}),
  });
  return { record, engine, calls };
}

// Cloud for every class and role, so the gauge and the propose calls are allowed (the egress gate then passes).
function allowAll(w) {
  const result = w.engine.setRepositorySetting({
    repositoryId: TEST_REPO,
    profile: 'mixed',
    setting: { cloud: ['repository', 'user', 'case'] },
    kinds: { triage: 'cloud', gauge: 'cloud', propose: 'cloud', code: 'cloud' },
    actor: USER,
  });
  assert.equal(result.ok, true, result.reason);
  return w;
}

// A tie at Intake (spec 10.2 bullet 4): the triage role chooses between two offered steps. The rules never tie, so the test makes one.
const TIE = [
  { action: 'ask_user', target: 'change.accepted' },
  { action: 'ask_user', target: 'change.rejected' },
];
const tieRules = (state, lastEvent, facts) => (state.state === 'Intake' ? TIE : legalSteps(state, lastEvent, facts));

// Cloud with no class allowed for the triage role: a free-text call to the triage model is refused (the other roles stay local).
function denyTriage(w) {
  const result = w.engine.setRepositorySetting({
    repositoryId: TEST_REPO,
    profile: 'mixed',
    setting: { cloud: [] },
    kinds: { triage: 'cloud', gauge: 'local', propose: 'local', code: 'local' },
    actor: USER,
  });
  assert.equal(result.ok, true, result.reason);
  return w;
}

// Creates the change case and submits its acceptance, which runs the first requirements fill.
function accept(w, caseId = 'c1') {
  w.record.append({ caseId, actor: USER, type: 'change.created', payload: {} });
  return w.engine.submit(cmd('change.accepted', caseId));
}

// The one evidence.block of a case, with its keys checked. Returns its payload.
function blockOf(record, caseId) {
  const blocks = eventsOf(record, caseId, 'evidence.block');
  assert.equal(blocks.length, 1, 'exactly one evidence.block is written');
  assert.deepEqual(Object.keys(blocks[0].payload).sort(), ['kind', 'reason', 'refs']);
  return blocks[0].payload;
}

describe('U23 evidence.block payload: closed shape (spec 10.8 bullet 3; spec 10.7 bullet 6)', () => {
  it('accepts each of the five kinds, with refs of event ids; tool_block and secret_refusal may have empty refs', () => {
    const valid = [
      { kind: 'slot_stop', reason: 'slot no progress: requirements', refs: ['e1', 'e2'] },
      { kind: 'egress_refusal', reason: 'no_egress_context', refs: ['e3'] },
      { kind: 'secret_refusal', reason: 'secret_in_payload', refs: [] },
      { kind: 'tool_block', reason: 'graph port not configured: the tool needs the code graph (U12)', refs: [] },
      { kind: 'attempt_cap', reason: 'code work attempts exhausted: Implement', refs: ['e4'] },
    ];
    for (const payload of valid) assert.equal(evidenceProblem('evidence.block', payload), null, JSON.stringify(payload));
  });

  it('refuses a kind outside the five, a missing or extra key, an empty reason, and refs that are not a list of ids', () => {
    const bad = [
      { kind: 'open_child', reason: 'open child case: c2', refs: [] },
      { kind: 'slot_stop', reason: 'slot no progress: requirements' },
      { kind: 'slot_stop', reason: 'slot no progress: requirements', refs: [], caseId: 'c1' },
      { kind: 'slot_stop', reason: '', refs: [] },
      { kind: 'slot_stop', reason: 'slot no progress: requirements', refs: 'e1' },
      { kind: 'slot_stop', reason: 'slot no progress: requirements', refs: [''] },
    ];
    for (const payload of bad) assert.notEqual(evidenceProblem('evidence.block', payload), null, JSON.stringify(payload));
  });
});

describe('U23 egress_refusal: a refused gauge pre-flight is justified from the refusal (spec 10.7 bullet 5; spec 10.8 bullet 3)', () => {
  it('the block refers to the refusal by id, and engine.blockJustification returns the object while the block is the last event', (t) => {
    const w = world(t);
    const result = accept(w);
    assert.deepEqual(result.outcome, { status: 'blocked', caseId: 'c1', reason: 'no_egress_context' });
    const [refusal] = eventsOf(w.record, 'c1', 'evidence.egress_refused');
    const payload = blockOf(w.record, 'c1');
    assert.deepEqual(payload, { kind: 'egress_refusal', reason: 'no_egress_context', refs: [refusal.id] });
    assert.equal(w.record.byCase('c1').at(-1).type, 'evidence.block', 'nothing is written after the block in the same run');
    const justification = w.engine.blockJustification('c1');
    assert.deepEqual(justification, { kind: 'egress_refusal', caseId: 'c1', reason: 'no_egress_context', refs: [refusal.id] });
    assert.equal(Array.isArray(justification), false, 'the evidence shape is an object, not the open-child array');
  });

  it('a rerun with nothing in between writes no second block, and another event after the block makes the justification null', (t) => {
    const w = world(t);
    accept(w);
    assert.equal(w.engine.resume('c1').ok, true);
    assert.equal(eventsOf(w.record, 'c1', 'evidence.block').length, 1, 'a rerun with nothing in between writes nothing');
    w.record.append({ caseId: 'c1', actor: SYSTEM, type: 'evidence.attempts_exhausted', payload: { state: 'Requirements' } });
    assert.equal(w.engine.blockJustification('c1'), null, 'the block is no longer the last event, so it is not the answer');
    assert.equal(w.engine.resume('c1').ok, true);
    assert.equal(eventsOf(w.record, 'c1', 'evidence.block').length, 2, 'block, other event, same block: a fresh block is written');
    assert.equal(w.engine.blockJustification('c1').kind, 'egress_refusal');
  });
});

describe('U23 slot_stop: no progress from repeated failing answers (spec 10.3 bullet 12; spec 10.8 bullet 3)', () => {
  it('the block refers to the slot attempts since entry, in record order', (t) => {
    const w = allowAll(world(t, {
      gaugeReply: () => ({ model: 'fake-gauge', verdict: { verdict: 'No', reason: 'no test named', quote: 'The page' } }),
    }));
    const result = accept(w);
    assert.equal(result.outcome.status, 'blocked');
    assert.equal(result.outcome.reason, 'slot no progress: requirements');
    const attempts = eventsOf(w.record, 'c1', 'evidence.slot_attempt').map((e) => e.id);
    assert.equal(attempts.length, 2, 'two failing attempts before the stop');
    assert.deepEqual(blockOf(w.record, 'c1'), { kind: 'slot_stop', reason: 'slot no progress: requirements', refs: attempts });
    assert.equal(w.engine.blockJustification('c1').kind, 'slot_stop');
    assert.equal(w.record.byCase('c1').at(-1).type, 'evidence.block');
  });
});

describe('U23 secret_refusal: a write that holds a secret blocks the case (spec 10.7 bullet 6; spec 10.8 bullet 3)', () => {
  it('the block refers to the evidence.secret_refused event and no stored event holds the secret value', (t) => {
    const w = allowAll(world(t, {
      proposeReplies: [{ kind: 'answer', body: requirementsBody(`the key is ${SECRET}`) }],
    }));
    const result = accept(w);
    assert.equal(result.outcome.status, 'blocked');
    assert.equal(result.outcome.reason, 'secret_in_payload');
    const [refusal] = eventsOf(w.record, 'c1', 'evidence.secret_refused');
    assert.deepEqual(blockOf(w.record, 'c1'), { kind: 'secret_refusal', reason: 'secret_in_payload', refs: [refusal.id] });
    assert.equal(JSON.stringify(w.record.all()).includes(SECRET), false, 'no stored event holds the secret value');
    assert.equal(w.engine.blockJustification('c1').refs[0], refusal.id);
  });
});

describe('U23 tool_block: the request gate blocks with no record when the graph port is missing (spec 10.3 bullet 17; spec 10.8 bullet 3)', () => {
  it('the block has kind tool_block, the reason of the outcome and no refs', (t) => {
    const w = allowAll(world(t, { proposeReplies: [graphRequest(), PASSING], withGraph: false }));
    const result = accept(w);
    assert.deepEqual(result.outcome, {
      status: 'blocked',
      caseId: 'c1',
      reason: 'graph port not configured: the tool needs the code graph (U12)',
    });
    assert.deepEqual(blockOf(w.record, 'c1'), {
      kind: 'tool_block',
      reason: 'graph port not configured: the tool needs the code graph (U12)',
      refs: [],
    });
    assert.equal(w.calls.tool, 0, 'no tool call is made');
    assert.equal(w.engine.blockJustification('c1').refs.length, 0);
  });
});

describe('U23 readers: the attach summary and the query give the same justification (spec 10.8 bullets 2 and 3)', () => {
  it('an attach to a case blocked by an egress refusal carries the object in its summary', (t) => {
    const w = world(t);
    accept(w);
    const attached = w.engine.attachSession({ actor: USER, caseId: 'c1', sessionId: 's1' });
    assert.equal(attached.ok, true, attached.reason);
    assert.deepEqual(attached.summary.justification, w.engine.blockJustification('c1'));
    assert.equal(attached.summary.justification.kind, 'egress_refusal');
  });
});

describe('U23 a refused free-text call is not a block (spec 10.8 bullet 3; Navigator Q8)', () => {
  const triage = { interpret: () => ({ model: 'fake-gauge', candidates: [] }) };

  it('submitText refused by the egress gate writes egress_refused and no evidence.block, and the justification is null', (t) => {
    const w = denyTriage(world(t, { triage }));
    w.record.append({ caseId: 'c1', actor: USER, type: 'change.created', payload: {} });
    const result = w.engine.submitText({ caseId: 'c1', actor: USER, text: 'please continue' });
    assert.deepEqual(result, { ok: false, reason: 'egress_denied' });
    assert.equal(w.calls.triage, 0, 'the triage port is not called');
    assert.equal(eventsOf(w.record, 'c1', 'evidence.egress_refused').length, 1);
    assert.equal(eventsOf(w.record, 'c1', 'evidence.block').length, 0, 'no block is written for a case that is not blocked');
    assert.equal(w.engine.blockJustification('c1'), null);
  });

  it('a block, then a free-text refusal with the same role and reason: nothing is written, and the block stays the answer (Navigator Q9)', (t) => {
    // A tie at Intake: the triage choose call is refused, so the case is blocked at Intake. Free text at Intake reaches the triage interpret
    // call, which is refused with the same role and reason. The egress dedupe skips the refusal, so no event is written and the block is still
    // the case's last event. The case is still blocked by the same refusal, so the answer does not change.
    const w = denyTriage(world(t, { legalStepsOf: tieRules, triage: { choose: () => ({ model: 'fake-gauge', choice: TIE[0] }), interpret: () => ({ model: 'fake-gauge', candidates: [] }) } }));
    const blocked = w.engine.submit(cmd('change.created', 'c1'));
    assert.equal(blocked.outcome.status, 'blocked');
    const before = w.record.byCase('c1').length;
    const answer = w.engine.blockJustification('c1');
    assert.equal(answer.kind, 'egress_refusal');
    const result = w.engine.submitText({ caseId: 'c1', actor: USER, text: 'please continue' });
    assert.deepEqual(result, { ok: false, reason: 'egress_denied' });
    assert.equal(w.record.byCase('c1').length, before, 'the repeated refusal writes no event');
    assert.deepEqual(w.engine.blockJustification('c1'), answer);
    assert.equal(eventsOf(w.record, 'c1', 'evidence.block').length, 1, 'the earlier block is the only block');
  });
});

// A request for a tool that is not on the allowlist: gate 1 refuses it, so the request is refused and spends the tool_requests budget.
const offListRequest = () => ({
  kind: 'tool_request',
  tool: 'write_file',
  arguments: { path: 'a.js' },
  request_reason: { criterion_id: RCRITERION, unknown: 'the file contents' },
});
// A read-only request, the same each time: the first is sent, a repeat is known (gate 4).
const readRequest = () => ({
  kind: 'tool_request',
  tool: 'read_file',
  arguments: { path: 'a.js' },
  request_reason: { criterion_id: RCRITERION, unknown: 'the file contents' },
});

describe('U23 slot_stop, requests exhausted: the refs are the attempts, then the slot requests, in record order (spec 10.3 bullet 12; spec 10.8 bullet 3)', () => {
  it('two refused requests spend the budget, and the block refers to both request records, after the attempts', (t) => {
    const w = allowAll(world(t, { proposeReplies: [offListRequest(), offListRequest()] }));
    const result = accept(w);
    assert.equal(result.outcome.reason, 'slot requests exhausted: requirements');
    const requests = eventsOf(w.record, 'c1', 'evidence.request').map((e) => e.id);
    assert.ok(requests.length >= 2, 'the request budget is used up');
    const attempts = eventsOf(w.record, 'c1', 'evidence.slot_attempt').map((e) => e.id);
    assert.deepEqual(blockOf(w.record, 'c1'), {
      kind: 'slot_stop', reason: 'slot requests exhausted: requirements', refs: [...attempts, ...requests],
    });
    assert.equal(w.record.byCase('c1').at(-1).type, 'evidence.block', 'the block is the last write of the step');
  });
});

// The code_work cap (spec 6, 10.3; U8) with an egress change in between (Navigator Q10, re-decided: kind attempt_cap).
const PROPOSE_ROLE = { kind: 'role', role: 'propose' };
const seedEvent = (record, caseId, actor, type, payload = {}) => record.append({ caseId, actor, type, payload });
function seedPlanned(record, caseId, files = []) {
  seedEvent(record, caseId, USER, 'change.created');
  seedEvent(record, caseId, USER, 'change.accepted');
  seedEvent(record, caseId, SYSTEM, 'evidence.slot_filled', { slot: 'requirements' });
  seedEvent(record, caseId, USER, 'change.requirements_approved');
  seedEvent(record, caseId, SYSTEM, 'evidence.plan', { workItems: [{ id: 'w1', objective: 'first', files, dependsOn: [], covers: [] }] });
  seedEvent(record, caseId, SYSTEM, 'evidence.slot_filled', { slot: 'plan' });
}

describe('U23 attempt_cap: the code work cap blocks with its own justification, also after an egress change (spec 10.8 bullet 3; Q10)', () => {
  // resume runs a case again only when it has an egress refusal in its history, so the egress refusal comes first in this order. The
  // cap-then-egress order of the review is the same code path: the cap return writes its own block whatever block came before it.
  it('egress refused, then the cap, then egress refused again, then the cap: each return writes its own block, and a repeat cap writes nothing', (t) => {
    const record = openEventRecord(tmpDir(t));
    const engine = createEngine({ ...storeEgress(record), record, ports: { code: { run: () => ({ done: false, evidence: [] }) } } });
    seedPlanned(record, 'c1');
    seedEvent(record, 'c1', USER, 'change.plan_approved');
    seedEvent(record, 'k1', SYSTEM, 'task.created', { parentCaseId: 'c1', workItemId: 'w1' });
    const setCode = (cloudSetting, codeKind) => {
      const result = engine.setRepositorySetting({
        repositoryId: TEST_REPO, profile: 'mixed', setting: cloudSetting, kinds: { ...localEgress.modelKinds, code: codeKind }, actor: USER,
      });
      assert.equal(result.ok, true, result.reason);
    };
    const deny = () => setCode({ cloud: [] }, 'cloud');
    const allow = () => setCode(localEgress.setting, 'local');

    // Step 1: code is refused. The egress block is the last event, and the case is blocked.
    deny();
    const refused = engine.submit(cmd('task.scope_recorded', 'k1', PROPOSE_ROLE));
    assert.equal(refused.outcome.status, 'blocked');
    assert.equal(engine.blockJustification('k1').kind, 'egress_refusal');

    // Step 2: code is allowed. The cap is reached and blocks; its block is the last event.
    allow();
    engine.resume('k1');
    const [exhausted] = eventsOf(record, 'k1', 'evidence.attempts_exhausted');
    assert.deepEqual(engine.blockJustification('k1'), {
      kind: 'attempt_cap', caseId: 'k1', reason: 'code work attempts exhausted: Implement', refs: [exhausted.id],
    });

    // Step 3: code is refused again. The refusal is not written again, but its block is, since the last event is the cap block.
    deny();
    engine.resume('k1');
    assert.equal(engine.blockJustification('k1').kind, 'egress_refusal');

    // Step 4: code is allowed. The cap blocks again, and the cap block is the answer.
    allow();
    engine.resume('k1');
    assert.equal(engine.blockJustification('k1').kind, 'attempt_cap');
    assert.equal(eventsOf(record, 'k1', 'evidence.attempts_exhausted').length, 1, 'the cap is recorded once');

    // A repeat cap with nothing in between writes no second block.
    const before = record.byCase('k1').length;
    engine.resume('k1');
    assert.equal(record.byCase('k1').length, before, 'a repeat cap run with nothing in between writes nothing');
  });
});

describe('U23 new kinds, each with its own test (spec 10.8 bullet 3; Navigator decisions cb97a6ef00e24fe2828ad125119f319f)', () => {
  it('no_legal_step: no step is legal and no open child explains the block, so the block has kind no_legal_step and refs []', (t) => {
    const w = world(t, { legalStepsOf: () => [] });
    const result = w.engine.submit(cmd('change.created', 'c1'));
    assert.deepEqual(result.outcome, { status: 'blocked', caseId: 'c1', reason: 'no legal step' });
    assert.deepEqual(blockOf(w.record, 'c1'), { kind: 'no_legal_step', reason: 'no legal step', refs: [] });
    assert.equal(w.engine.blockJustification('c1').kind, 'no_legal_step');
  });

  it('transition_refused: a record step the rules refuse blocks the case with the rules reason, kind transition_refused and refs []', (t) => {
    const w = world(t, { legalStepsOf: (state) => (state.state === 'Intake' ? [{ action: 'record', target: 'change.requirements_approved' }] : []) });
    const result = w.engine.submit(cmd('change.created', 'c1'));
    assert.equal(result.outcome.status, 'blocked');
    assert.ok(result.outcome.reason.length > 0, 'the rules give a reason');
    assert.deepEqual(blockOf(w.record, 'c1'), { kind: 'transition_refused', reason: result.outcome.reason, refs: [] });
  });

  it('criterion_unavailable: a plan check that needs the graph port, with no graph port, blocks with kind criterion_unavailable and refs []', (t) => {
    const w = allowAll(world(t, {
      withGraph: false,
      proposeReplies: [{ kind: 'answer', body: { workItems: [{ id: 'w1', objective: 'first', files: ['a.js'], dependsOn: [], covers: [] }] } }],
    }));
    w.record.append({ caseId: 'c1', actor: USER, type: 'change.created', payload: {} });
    w.record.append({ caseId: 'c1', actor: USER, type: 'change.accepted', payload: {} });
    w.record.append({ caseId: 'c1', actor: SYSTEM, type: 'evidence.slot_filled', payload: { slot: 'requirements', requirementIds: ['r1'] } });
    const result = w.engine.submit(cmd('change.requirements_approved', 'c1'));
    assert.deepEqual(result.outcome, { status: 'blocked', caseId: 'c1', reason: 'plan_files_in_graph needs the code graph (U12)' });
    assert.deepEqual(blockOf(w.record, 'c1'), {
      kind: 'criterion_unavailable', reason: 'plan_files_in_graph needs the code graph (U12)', refs: [],
    });
  });

  it('work_area_refused: a refused work area blocks the code step before any record, with kind work_area_refused and refs []', (t) => {
    const w = world(t, { workArea: null });
    seedPlanned(w.record, 'c1');
    seedEvent(w.record, 'c1', USER, 'change.plan_approved');
    seedEvent(w.record, 'k1', SYSTEM, 'task.created', { parentCaseId: 'c1', workItemId: 'w1' });
    const result = w.engine.submit(cmd('task.scope_recorded', 'k1', PROPOSE_ROLE));
    assert.deepEqual(result.outcome, {
      status: 'blocked', caseId: 'k1', reason: 'work area refused: the descriptor is missing or malformed',
    });
    assert.deepEqual(blockOf(w.record, 'k1'), {
      kind: 'work_area_refused', reason: 'work area refused: the descriptor is missing or malformed', refs: [],
    });
    assert.equal(eventsOf(w.record, 'k1', 'evidence.attempt').length, 0, 'no attempt is written before the block');
  });

  it('call_turns_exhausted: each code run that runs out of turns writes a block whose refs are that run\'s scope records, in order; the attempt cap then ends the step', (t) => {
    const w = allowAll(world(t, {
      code: { next: () => ({ call: { tool: 'read_file', arguments: { path: 'a.js' } } }) },
    }));
    seedPlanned(w.record, 'c1', ['a.js']);
    seedEvent(w.record, 'c1', USER, 'change.plan_approved');
    seedEvent(w.record, 'k1', SYSTEM, 'task.created', { parentCaseId: 'c1', workItemId: 'w1' });
    const result = w.engine.submit(cmd('task.scope_recorded', 'k1', PROPOSE_ROLE));
    // A turn-cap block is retried through the attempt cap (documented limit), so the step ends with the attempt cap.
    assert.deepEqual(result.outcome, { status: 'blocked', caseId: 'k1', reason: 'code work attempts exhausted: Implement' });
    const scopes = eventsOf(w.record, 'k1', 'evidence.scope').map((e) => e.id);
    assert.equal(scopes.length, CODE_CALL_MAX_TURNS * CODE_WORK_MAX_ATTEMPTS, 'one scope record per turn, in every run');
    const turnBlocks = eventsOf(w.record, 'k1', 'evidence.block').filter((e) => e.payload.kind === 'call_turns_exhausted');
    assert.equal(turnBlocks.length, CODE_WORK_MAX_ATTEMPTS, 'one turn block per run');
    turnBlocks.forEach((e, run) => {
      assert.equal(e.payload.reason, 'code call turns exhausted: Implement');
      assert.deepEqual(e.payload.refs, scopes.slice(run * CODE_CALL_MAX_TURNS, (run + 1) * CODE_CALL_MAX_TURNS));
    });
    assert.equal(w.engine.blockJustification('k1').kind, 'attempt_cap', 'the last block is the cap that ended the step');
    assert.equal(w.record.byCase('k1').at(-1).type, 'evidence.block', 'the block is the last write of the step');
  });
});
