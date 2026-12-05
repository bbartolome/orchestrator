import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createEngine } from '../src/engine.js';
import { openEventRecord } from '../src/event-record.js';
import { NECESSITY_CRITERION } from '../src/slot-contracts.js';
import { renderText, viewerModel } from '../src/viewer.js';
import { storeEgress } from './egress-helper.js';

// U21 engine tests (spec.md section 4 table row "Read model and viewer"; spec 10.8 bullets 4 and 5; Navigator decisions Q1 to Q4 and the
// challenge to Q2). The record is real, in a temp directory. The ports are empty, so no model, network or clock call can be made. Each read
// is checked against the event file: its bytes do not change.

const USER = { kind: 'user' };
const SYSTEM = { kind: 'system' };
const seed = (record, caseId, actor, type, payload = {}) => record.append({ caseId, actor, type, payload });

function tmpDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'orch-engine-viewer-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

// An engine on a record in dir. The settings event of the test repository is written once, by storeEgress.
function world(dir) {
  const record = openEventRecord(dir);
  const engine = createEngine({ ...storeEgress(record), record, ports: {} });
  return { record, engine };
}

// A change case in Plan with its requirements and plan filled, approved, as the events of its happy path (as engine-sessions does).
function seedPlanned(record, caseId) {
  seed(record, caseId, USER, 'change.created');
  seed(record, caseId, USER, 'change.accepted');
  seed(record, caseId, SYSTEM, 'evidence.slot_filled', { slot: 'requirements' });
  seed(record, caseId, USER, 'change.requirements_approved');
  seed(record, caseId, SYSTEM, 'evidence.plan', { workItems: [{ id: 'w1', objective: 'first', files: [], dependsOn: [], covers: [] }] });
  seed(record, caseId, SYSTEM, 'evidence.slot_filled', { slot: 'plan' });
  seed(record, caseId, USER, 'change.plan_approved');
}

const idsOf = (nodes) => nodes.map((node) => node.caseId);

describe('U21 case listing (spec 4 table row; spec 10.8 bullet 4)', () => {
  it('lists a change case once and nests its child task case under it', (t) => {
    const { record, engine } = world(tmpDir(t));
    seedPlanned(record, 'c1');
    seed(record, 'child-1', SYSTEM, 'task.created', { parentCaseId: 'c1', workItemId: 'w1' });
    const nodes = engine.caseViews();
    assert.deepEqual(idsOf(nodes), ['c1']);
    const [change] = nodes;
    assert.equal(change.kind, 'change');
    assert.equal(change.state, engine.state('c1').state);
    assert.equal(change.orphan, false);
    assert.equal(change.children.length, 1);
    const [child] = change.children;
    assert.equal(child.caseId, 'child-1');
    assert.equal(child.kind, 'task');
    assert.equal(child.state, engine.state('child-1').state);
    assert.equal(child.parent, 'c1');
    assert.equal(child.orphan, false);
  });

  it('excludes the settings and session pseudo ids, which the record does hold', (t) => {
    const { record, engine } = world(tmpDir(t));
    seedPlanned(record, 'c1');
    const attached = engine.attachSession(attachCmd('s1', 'c1'));
    assert.equal(attached.ok, true);
    // The pseudo ids are in the record; the listing must still leave them out.
    assert.ok(record.byCase('settings:test-repo').length > 0);
    assert.ok(record.byCase('session:s1').length > 0);
    const ids = idsOf(engine.caseViews());
    assert.deepEqual(ids, ['c1']);
    assert.equal(ids.some((id) => id.startsWith('settings:')), false);
    assert.equal(ids.some((id) => id.startsWith('session:')), false);
  });

  it('does not list an id with only evidence, since it has no case kind', (t) => {
    const { record, engine } = world(tmpDir(t));
    seed(record, 'loose', SYSTEM, 'evidence.slot_filled', { slot: 'x' });
    assert.deepEqual(engine.caseViews(), []);
  });

  it('lists a task case with no parent in the record at the top level, flagged as an orphan', (t) => {
    const { record, engine } = world(tmpDir(t));
    seed(record, 'orphan-1', SYSTEM, 'task.created', { parentCaseId: 'missing-parent', workItemId: 'w9' });
    const [orphan] = engine.caseViews();
    assert.equal(orphan.caseId, 'orphan-1');
    assert.equal(orphan.kind, 'task');
    assert.equal(orphan.parent, 'missing-parent');
    assert.equal(orphan.orphan, true);
  });
});

describe('U21 history (spec 10.8 bullet 4)', () => {
  it('gives each case its own events in record order, with the global record index', (t) => {
    const { record, engine } = world(tmpDir(t));
    seedPlanned(record, 'c1');
    seed(record, 'child-1', SYSTEM, 'task.created', { parentCaseId: 'c1', workItemId: 'w1' });
    const [change] = engine.caseViews();
    const own = record.byCase('c1');
    assert.deepEqual(change.history.map((ev) => ev.type), own.map((ev) => ev.type));
    assert.deepEqual(change.history.map((ev) => ev.id), own.map((ev) => ev.id));
    const all = record.all();
    for (const ev of change.history) assert.equal(all[ev.recordIndex].id, ev.id);
  });
});

describe('U21 attempts and verdicts (spec 10.8 bullet 5; Navigator decisions Q2 and the challenge)', () => {
  it('lists an attempt before a state entry and one after it, with sinceEntry false and true', (t) => {
    const { record, engine } = world(tmpDir(t));
    seedPlanned(record, 'c1');
    seed(record, 'child-2', SYSTEM, 'task.created', { parentCaseId: 'c1', workItemId: 'w1' });
    seed(record, 'child-2', SYSTEM, 'evidence.slot_attempt', { slot: 'obj', outcome: 'failed', coached: 'k1', failed: ['k1'], answer: 'early' });
    seed(record, 'child-2', SYSTEM, 'task.scope_recorded');
    seed(record, 'child-2', SYSTEM, 'evidence.slot_attempt', { slot: 'obj', outcome: 'passed', coached: null, failed: [], answer: 'late' });
    const [child] = engine.caseViews()[0].children;
    assert.deepEqual(child.attempts.map((a) => a.answer), ['early', 'late']);
    assert.deepEqual(child.attempts.map((a) => a.sinceEntry), [false, true]);
  });

  it('pairs each gauge call with the next attempt of its slot, lists a refused call as unpaired, and gives a code-failed attempt no gauge calls', (t) => {
    const { record, engine } = world(tmpDir(t));
    seedPlanned(record, 'c1');
    seed(record, 'child-3', SYSTEM, 'task.created', { parentCaseId: 'c1', workItemId: 'w1' });
    seed(record, 'child-3', SYSTEM, 'task.scope_recorded');
    // Gauge Yes on the answer A, then an attempt that passes with no code verdicts recorded (the field is absent).
    seed(record, 'child-3', SYSTEM, 'evidence.model_call', {
      role: 'triage', model: 'gauge-model', input: { criterionId: 'g1', criterionVersion: 1, slot: 'obj', answer: 'A' },
      output: { verdict: 'Yes', reason: 'fits', quote: 'A' }, result: { ok: true },
    });
    seed(record, 'child-3', SYSTEM, 'evidence.slot_attempt', { slot: 'obj', outcome: 'passed', coached: null, failed: [], answer: 'A' });
    // Gauge Not sure on the same answer text A, then a failed attempt with the same answer and one code verdict.
    seed(record, 'child-3', SYSTEM, 'evidence.model_call', {
      role: 'triage', model: 'gauge-model', input: { criterionId: 'g1', criterionVersion: 1, slot: 'obj', answer: 'A' },
      output: { verdict: 'Not sure', reason: 'unclear', quote: null }, result: { ok: true },
    });
    seed(record, 'child-3', SYSTEM, 'evidence.slot_attempt', {
      slot: 'obj', outcome: 'failed', coached: 'g1', failed: ['g1'], answer: 'A',
      verdicts: [{ criterion: 'k1', check: 'contains', passed: true, values: null }],
    });
    // A refused gauge reply for answer B, with no attempt after it: it stays unpaired.
    seed(record, 'child-3', SYSTEM, 'evidence.model_call', {
      role: 'triage', model: 'gauge-model', input: { criterionId: 'g1', criterionVersion: 1, slot: 'obj', answer: 'B' },
      output: { raw: 'not json' }, result: { ok: false, reason: 'gauge reply refused: no verdict' },
    });
    // A code-failed attempt on another slot: no gauge call is made for it.
    seed(record, 'child-3', SYSTEM, 'evidence.slot_attempt', {
      slot: 'other', outcome: 'failed', coached: 'k2', failed: ['k2'], answer: 'C',
      verdicts: [{ criterion: 'k2', check: 'count', passed: false, values: { found: 0 } }],
    });
    const [child] = engine.caseViews()[0].children;
    assert.deepEqual(child.attempts.map((a) => a.slot), ['obj', 'obj', 'other']);
    const [passed, failed, other] = child.attempts;
    assert.equal(passed.verdicts, null);
    assert.deepEqual(passed.gauge.map((g) => [g.criterionId, g.verdict, g.result.ok]), [['g1', 'Yes', true]]);
    assert.equal(failed.gauge.length, 1);
    assert.equal(failed.gauge[0].verdict, 'Not sure');
    assert.equal(failed.gauge[0].quote, null);
    assert.equal(failed.verdicts[0].passed, true);
    assert.deepEqual(other.gauge, []);
    assert.equal(other.verdicts[0].passed, false);
    assert.equal(child.unpairedGauge.length, 1);
    assert.equal(child.unpairedGauge[0].result.ok, false);
    assert.equal(child.unpairedGauge[0].verdict, null);
  });
});

// The pairing rule of Q2, pinned on the order of the record alone: each gauge call goes to the next attempt of its slot, whatever the answer text
// and whatever the state entry. Each case below builds one task case with the events listed, and reads its attempts.
describe('U21 pairing order (Navigator decision Q2; review findings)', () => {
  const gaugeEv = (criterionId, slot, answer, verdict = 'Yes') => ({
    role: 'triage', model: 'gauge-model', input: { criterionId, criterionVersion: 1, slot, answer },
    output: { verdict, reason: 'r', quote: answer }, result: { ok: true },
  });
  const attemptEv = (slot, answer) => ({ slot, outcome: 'passed', coached: null, failed: [], answer });

  // Builds one task case, child-p under c1, from the events given, and returns its node in the engine's listing.
  function childNodeWith(t, events) {
    const { record, engine } = world(tmpDir(t));
    seedPlanned(record, 'c1');
    seed(record, 'child-p', SYSTEM, 'task.created', { parentCaseId: 'c1', workItemId: 'w1' });
    for (const [type, payload] of events) seed(record, 'child-p', SYSTEM, type, payload);
    return engine.caseViews()[0].children[0];
  }

  it('two gauge calls of one answer, one per criterion, both wait on the next attempt of that slot, in order', (t) => {
    const child = childNodeWith(t, [
      ['task.scope_recorded', {}],
      ['evidence.model_call', gaugeEv('g1', 'obj', 'A')],
      ['evidence.model_call', gaugeEv('g2', 'obj', 'A')],
      ['evidence.slot_attempt', attemptEv('obj', 'A')],
    ]);
    assert.equal(child.attempts.length, 1);
    assert.deepEqual(child.attempts[0].gauge.map((g) => g.criterionId), ['g1', 'g2']);
    assert.deepEqual(child.unpairedGauge, []);
  });

  it('a call of one slot does not wait on an attempt of another slot', (t) => {
    const child = childNodeWith(t, [
      ['task.scope_recorded', {}],
      ['evidence.model_call', gaugeEv('g1', 'x', 'A')],
      ['evidence.slot_attempt', attemptEv('obj', 'A')],
      ['evidence.slot_attempt', attemptEv('x', 'A')],
    ]);
    assert.deepEqual(child.attempts.map((a) => [a.slot, a.gauge.length]), [['obj', 0], ['x', 1]]);
    assert.deepEqual(child.unpairedGauge, []);
  });

  it('a call before the state entry is paired with the attempt that follows it, with sinceEntry true', (t) => {
    const child = childNodeWith(t, [
      ['evidence.model_call', gaugeEv('g1', 'obj', 'A')],
      ['task.scope_recorded', {}],
      ['evidence.slot_attempt', attemptEv('obj', 'A')],
    ]);
    assert.equal(child.attempts.length, 1);
    assert.deepEqual(child.attempts[0].gauge.map((g) => g.criterionId), ['g1']);
    assert.equal(child.attempts[0].sinceEntry, true);
  });

  it('the answer text is not a pairing rule: a call with answer X is paired with an attempt whose answer is Y', (t) => {
    const child = childNodeWith(t, [
      ['task.scope_recorded', {}],
      ['evidence.model_call', gaugeEv('g1', 'obj', 'X', 'No')],
      ['evidence.slot_attempt', attemptEv('obj', 'Y')],
    ]);
    assert.equal(child.attempts[0].answer, 'Y');
    assert.deepEqual(child.attempts[0].gauge.map((g) => [g.verdict, g.quote]), [['No', 'X']]);
    assert.deepEqual(child.unpairedGauge, []);
  });
});

// A gate 5 necessity call judges a request, not an answer (Navigator decision, Q2 amended; spec 10.3 bullets 16 and 18). It never pairs with
// an attempt; it is listed as a request verdict with the next request record of its slot.
describe('U21 gate 5 necessity calls (Navigator decision, Q2 amended)', () => {
  const necessityEv = (slot, verdict = 'Yes') => ({
    role: 'triage', model: 'gauge-model',
    input: { criterionId: NECESSITY_CRITERION.id, criterionVersion: NECESSITY_CRITERION.version, slot, answer: { unknown: 'u', question: 'q' } },
    output: { verdict, reason: 'needed', quote: 'q' }, result: { ok: true },
  });

  it('a necessity call goes to the request that follows it, never to a later attempt of its slot; a slot gauge call still pairs', (t) => {
    const { record, engine } = world(tmpDir(t));
    seedPlanned(record, 'c1');
    seed(record, 'child-n', SYSTEM, 'task.created', { parentCaseId: 'c1', workItemId: 'w1' });
    seed(record, 'child-n', SYSTEM, 'task.scope_recorded');
    seed(record, 'child-n', SYSTEM, 'evidence.model_call', necessityEv('obj'));
    const request = seed(record, 'child-n', SYSTEM, 'evidence.request', { requestId: 'r1', slot: 'obj', kind: 'ask_user', outcome: 'waiting' });
    seed(record, 'child-n', SYSTEM, 'evidence.model_call', {
      role: 'triage', model: 'gauge-model', input: { criterionId: 'g1', criterionVersion: 1, slot: 'obj', answer: 'A' },
      output: { verdict: 'Yes', reason: 'r', quote: 'A' }, result: { ok: true },
    });
    seed(record, 'child-n', SYSTEM, 'evidence.slot_attempt', { slot: 'obj', outcome: 'passed', coached: null, failed: [], answer: 'A' });
    const [child] = engine.caseViews()[0].children;
    assert.deepEqual(child.attempts[0].gauge.map((g) => g.criterionId), ['g1']);
    assert.equal(child.requestVerdicts.length, 1);
    const [verdict] = child.requestVerdicts;
    assert.equal(verdict.criterionId, NECESSITY_CRITERION.id);
    assert.equal(verdict.slot, 'obj');
    assert.equal(verdict.verdict, 'Yes');
    assert.equal(verdict.requestIndex, record.all().findIndex((ev) => ev.id === request.id));
    assert.deepEqual(child.unpairedGauge, []);
  });

  it('a necessity call with no later request for its slot has requestIndex null', (t) => {
    const { record, engine } = world(tmpDir(t));
    seedPlanned(record, 'c1');
    seed(record, 'child-n', SYSTEM, 'task.created', { parentCaseId: 'c1', workItemId: 'w1' });
    seed(record, 'child-n', SYSTEM, 'evidence.model_call', necessityEv('obj', 'No'));
    const [child] = engine.caseViews()[0].children;
    assert.deepEqual(child.requestVerdicts.map((v) => [v.verdict, v.requestIndex]), [['No', null]]);
    assert.deepEqual(child.unpairedGauge, []);
  });

  it('a request of another slot leaves a pending necessity call unresolved', (t) => {
    const { record, engine } = world(tmpDir(t));
    seedPlanned(record, 'c1');
    seed(record, 'child-n', SYSTEM, 'task.created', { parentCaseId: 'c1', workItemId: 'w1' });
    seed(record, 'child-n', SYSTEM, 'evidence.model_call', necessityEv('obj'));
    seed(record, 'child-n', SYSTEM, 'evidence.request', { requestId: 'r-x', slot: 'x', kind: 'ask_user', outcome: 'waiting' });
    const [child] = engine.caseViews()[0].children;
    assert.deepEqual(child.requestVerdicts.map((v) => [v.slot, v.requestIndex]), [['obj', null]]);
  });

  it('two pending necessity calls of one slot both resolve to the same following request', (t) => {
    const { record, engine } = world(tmpDir(t));
    seedPlanned(record, 'c1');
    seed(record, 'child-n', SYSTEM, 'task.created', { parentCaseId: 'c1', workItemId: 'w1' });
    seed(record, 'child-n', SYSTEM, 'evidence.model_call', necessityEv('obj', 'Yes'));
    seed(record, 'child-n', SYSTEM, 'evidence.model_call', necessityEv('obj', 'No'));
    const request = seed(record, 'child-n', SYSTEM, 'evidence.request', { requestId: 'r-2', slot: 'obj', kind: 'tool_request', outcome: 'refused' });
    const requestIndex = record.all().findIndex((ev) => ev.id === request.id);
    const [child] = engine.caseViews()[0].children;
    assert.deepEqual(child.requestVerdicts.map((v) => [v.verdict, v.requestIndex]), [['Yes', requestIndex], ['No', requestIndex]]);
  });

  it('a necessity call followed by an attempt of its slot, with no request between, never goes to that attempt', (t) => {
    const { record, engine } = world(tmpDir(t));
    seedPlanned(record, 'c1');
    seed(record, 'child-n', SYSTEM, 'task.created', { parentCaseId: 'c1', workItemId: 'w1' });
    seed(record, 'child-n', SYSTEM, 'task.scope_recorded');
    seed(record, 'child-n', SYSTEM, 'evidence.model_call', necessityEv('obj'));
    seed(record, 'child-n', SYSTEM, 'evidence.slot_attempt', { slot: 'obj', outcome: 'passed', coached: null, failed: [], answer: 'A' });
    const [child] = engine.caseViews()[0].children;
    assert.deepEqual(child.attempts[0].gauge, []);
    assert.deepEqual(child.requestVerdicts.map((v) => [v.verdict, v.requestIndex]), [['Yes', null]]);
  });
});

describe('U21 read model is frozen at every depth (spec 4 table row: the viewer cannot change a case)', () => {
  it('the nodes, the attempts, the gauge calls, the history and the unpaired calls cannot be changed by a caller', (t) => {
    const { record, engine } = world(tmpDir(t));
    seedPlanned(record, 'c1');
    seed(record, 'child-f', SYSTEM, 'task.created', { parentCaseId: 'c1', workItemId: 'w1' });
    seed(record, 'child-f', SYSTEM, 'task.scope_recorded');
    seed(record, 'child-f', SYSTEM, 'evidence.model_call', {
      role: 'triage', model: 'gauge-model', input: { criterionId: 'g1', criterionVersion: 1, slot: 'obj', answer: 'A' },
      output: { verdict: 'Yes', reason: 'r', quote: 'A' }, result: { ok: true },
    });
    seed(record, 'child-f', SYSTEM, 'evidence.slot_attempt', { slot: 'obj', outcome: 'passed', coached: null, failed: [], answer: 'A' });
    seed(record, 'child-f', SYSTEM, 'evidence.model_call', {
      role: 'triage', model: 'gauge-model', input: { criterionId: 'g1', criterionVersion: 1, slot: 'obj', answer: 'B' },
      output: { raw: 'x' }, result: { ok: false, reason: 'refused' },
    });
    seed(record, 'child-f', SYSTEM, 'evidence.model_call', {
      role: 'triage', model: 'gauge-model',
      input: { criterionId: NECESSITY_CRITERION.id, criterionVersion: NECESSITY_CRITERION.version, slot: 'obj', answer: { unknown: 'u', question: 'q' } },
      output: { verdict: 'Yes', reason: 'needed', quote: 'q' }, result: { ok: true },
    });
    seed(record, 'child-f', SYSTEM, 'evidence.request', { requestId: 'r-f', slot: 'obj', kind: 'ask_user', outcome: 'waiting' });
    const [change] = engine.caseViews();
    const [child] = change.children;
    for (const node of [change, child]) {
      assert.equal(Object.isFrozen(node), true);
      assert.equal(Object.isFrozen(node.children), true);
      assert.equal(Object.isFrozen(node.attempts), true);
      assert.equal(Object.isFrozen(node.unpairedGauge), true);
      assert.equal(Object.isFrozen(node.requestVerdicts), true);
      for (const verdict of node.requestVerdicts) assert.equal(Object.isFrozen(verdict), true);
      assert.equal(Object.isFrozen(node.history), true);
      for (const ev of node.history) assert.equal(Object.isFrozen(ev), true);
      for (const attempt of node.attempts) {
        assert.equal(Object.isFrozen(attempt), true);
        assert.equal(Object.isFrozen(attempt.gauge), true);
        for (const call of attempt.gauge) {
          assert.equal(Object.isFrozen(call), true);
          assert.equal(Object.isFrozen(call.result), true);
        }
      }
      for (const call of node.unpairedGauge) {
        assert.equal(Object.isFrozen(call), true);
        assert.equal(Object.isFrozen(call.result), true);
      }
    }
    assert.throws(() => { child.attempts[0].gauge[0].result.ok = false; }, TypeError);
    assert.throws(() => { child.unpairedGauge.push({}); }, TypeError);
  });
});

describe('U21 read-only and no model (spec 4 table row; spec 12 item 2)', () => {
  it('writes nothing: the event file bytes and the record count are the same after the reads', (t) => {
    const dir = tmpDir(t);
    const { record, engine } = world(dir);
    seedPlanned(record, 'c1');
    seed(record, 'child-1', SYSTEM, 'task.created', { parentCaseId: 'c1', workItemId: 'w1' });
    engine.attachSession(attachCmd('s1', 'c1'));
    const file = path.join(dir, 'events.jsonl');
    const before = fs.readFileSync(file);
    const countBefore = record.all().length;
    const nodes = engine.caseViews();
    renderText(viewerModel(nodes));
    assert.deepEqual(fs.readFileSync(file), before);
    assert.equal(record.all().length, countBefore);
  });

  it('reads the state of a listed case the same way engine.state does, with empty ports', (t) => {
    const { record, engine } = world(tmpDir(t));
    seedPlanned(record, 'c1');
    const [change] = engine.caseViews();
    assert.equal(change.state, engine.state('c1').state);
    assert.equal(change.kind, engine.state('c1').kind);
  });

  it('renders the listing of the engine and names no pseudo id', (t) => {
    const { record, engine } = world(tmpDir(t));
    seedPlanned(record, 'c1');
    engine.attachSession(attachCmd('s1', 'c1'));
    seed(record, 'child-1', SYSTEM, 'task.created', { parentCaseId: 'c1', workItemId: 'w1' });
    const text = renderText(viewerModel(engine.caseViews()));
    assert.match(text, /^change c1 \[/m);
    assert.match(text, /^ {4}task child-1 \[Understand\] parent: c1$/m);
    assert.equal(text.includes('settings:'), false);
    assert.equal(text.includes('session:'), false);
  });
});

function attachCmd(sessionId, caseId, actor = USER) {
  return { sessionId, caseId, actor };
}
