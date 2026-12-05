import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ANSWER_MAX_LENGTH, INTERPRET_QUESTION_LIMIT, MODEL_NAME_LIMIT, RAW_REPLY_LIMIT, createEngine } from '../src/engine.js';
import { openEventRecord } from '../src/event-record.js';
import { answerStringsOf } from '../src/gauge.js';
import { NO_ACTION_TEXT, QUESTION_TEXT, REASON_TEXT } from '../src/interpret.js';
import { localEgress, storeEgress } from './egress-helper.js';

// U11: free text goes through engine.submitText (spec 6, 7.2, 10.2 bullets 6 and 12). The triage role maps a reply to a closed
// list of events with confidences: a high-confidence mapping is applied through submit, a low-confidence or malformed reading asks
// the user one question. Fake ports only: the record is real, and no test makes a model, network or clock call. The helpers are
// copies of the ones in test/approval.test.js, so this file does not depend on that file.
const USER = { kind: 'user' };
const SYSTEM = { kind: 'system' };
const ROLE = { kind: 'role', role: 'propose' };
const GAUGE = 'fake-gauge';

const cmd = (type, caseId, actor = USER, payload = {}) => ({ type, caseId, actor, payload });
const candidate = (type, confidence) => ({ type, confidence });
const replyOf = (candidates, model = GAUGE) => ({ model, candidates });
const seed = (record, caseId, actor, type, payload = {}) => record.append({ caseId, actor, type, payload });
const eventsOf = (record, caseId, type) => record.byCase(caseId).filter((e) => e.type === type);
const countOf = (record, caseId, type) => eventsOf(record, caseId, type).length;
const changeTypesOf = (record, caseId) => record.byCase(caseId).map((e) => e.type).filter((type) => type.startsWith('change.'));
const lastModelCall = (record, caseId) => eventsOf(record, caseId, 'evidence.model_call').at(-1).payload;

function tmpDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'orch-engine-interpret-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

// Fake ports. triage.interpret returns box.reply and counts its calls in calls.triage; triage.choose counts in calls.choose.
// The propose fake fills the requirements slot and the plan slot. With withGauge the fake gauge says Yes to every criterion, so
// an approval waits. models: null leaves ports.models out (the triage port is then not configured).
function fakePorts({ withGauge = false, models = { propose: 'fake-propose', gauge: GAUGE } } = {}) {
  const calls = { triage: 0, choose: 0, propose: 0, gauge: 0, fills: [] };
  const box = { reply: replyOf([candidate('change.accepted', 0.9)]) };
  const ports = {
    calls,
    triage: {
      choose: ({ candidates }) => {
        calls.choose += 1;
        return { model: GAUGE, choice: candidates[0] };
      },
      interpret: () => {
        calls.triage += 1;
        return box.reply;
      },
    },
    propose: {
      fill: (arg) => {
        calls.propose += 1;
        calls.fills.push(arg);
        if (arg.step.slot === 'plan') {
          return { kind: 'answer', body: { workItems: [{ id: 'w1', objective: 'first', files: [], dependsOn: [], covers: [] }] } };
        }
        return { kind: 'answer', body: { requirements: [{ id: 'r1', text: 'The page loads.' }] } };
      },
    },
    graph: { hasFile: () => true },
    ontology: { check: () => null },
  };
  if (models !== null) ports.models = models;
  if (withGauge) {
    ports.gauge = {
      judge: ({ criterion, answer }) => {
        calls.gauge += 1;
        return { model: GAUGE, verdict: { verdict: 'Yes', reason: 'checkable', quote: answerStringsOf(answer)[0] } };
      },
    };
  }
  return { ports, box };
}

function setup(t, options) {
  const record = openEventRecord(tmpDir(t));
  const { ports, box } = fakePorts(options);
  const engine = createEngine({ ...storeEgress(record), record, ports });
  return { record, engine, ports, calls: ports.calls, box };
}

// A change case in Intake, made by the user.
function openIntake(engine, caseId) {
  assert.equal(engine.submit(cmd('change.created', caseId)).ok, true);
  assert.equal(engine.state(caseId).state, 'Intake');
}

// A case in Define with the requirements approval waiting. Needs the gauge port (withGauge), or the slot stays unfilled.
function openDefineWaiting(engine, caseId) {
  openIntake(engine, caseId);
  assert.equal(engine.submit(cmd('change.accepted', caseId)).ok, true);
  assert.equal(engine.state(caseId).state, 'Define');
  assert.equal(engine.facts(caseId).slotFilled, true);
}

// An interpret request, waiting or answered, in the record shape the engine writes (spec 6). Seeded, so no reply is needed.
function seedInterpret(record, caseId, { requestId, slot, answered = false }) {
  seed(record, caseId, SYSTEM, 'evidence.request', { requestId, slot, kind: 'interpret', key: 'interpret', question: QUESTION_TEXT, outcome: 'waiting' });
  if (answered) seed(record, caseId, USER, 'evidence.answer', { requestId, key: 'interpret', answer: 'an earlier answer' });
}

// A waiting ask_user request (spec 9.5), for the refusal of free text while it waits.
function seedAskUser(record, caseId, { requestId, slot }) {
  seed(record, caseId, SYSTEM, 'evidence.request', {
    requestId,
    slot,
    kind: 'ask_user',
    reason: { criterion_id: 'requirements_testable', unknown: 'the test' },
    key: 'requirements_testable',
    question: 'Which test shows the page loads?',
    gates: [{ gate: 5, result: 'pass', detail: 'sent to the user' }],
    outcome: 'waiting',
  });
}

describe('U11 free text is accepted from the user actor only (spec 7.2)', () => {
  it('spec 7.2: a role actor and a system actor are refused with "free text is accepted from the user actor only", and triage is not called', (t) => {
    const { record, engine, calls } = setup(t);
    openIntake(engine, 'c1');
    for (const actor of [ROLE, SYSTEM]) {
      assert.deepEqual(engine.submitText({ caseId: 'c1', actor, text: 'yes, go ahead' }), {
        ok: false,
        reason: 'free text is accepted from the user actor only',
      });
    }
    assert.equal(calls.triage, 0);
    assert.equal(countOf(record, 'c1', 'evidence.model_call'), 0);
    assert.equal(engine.state('c1').state, 'Intake');
  });
});

describe('U11 free text length (spec 7.2; capped like an answer)', () => {
  it('spec 7.2: empty, whitespace-only and 2001-character text are refused with no triage call; exactly 2000 characters is accepted', (t) => {
    const { engine, calls } = setup(t);
    openIntake(engine, 'c1');
    assert.equal(ANSWER_MAX_LENGTH, 2000);
    assert.deepEqual(engine.submitText({ caseId: 'c1', actor: USER, text: '' }), { ok: false, reason: 'text must be a non-empty string' });
    assert.deepEqual(engine.submitText({ caseId: 'c1', actor: USER, text: '   ' }), { ok: false, reason: 'text must be a non-empty string' });
    assert.deepEqual(engine.submitText({ caseId: 'c1', actor: USER, text: 'a'.repeat(2001) }), {
      ok: false,
      reason: 'text must be at most 2000 characters',
    });
    assert.equal(calls.triage, 0);

    const accepted = engine.submitText({ caseId: 'c1', actor: USER, text: 'a'.repeat(2000) });
    assert.equal(accepted.ok, true);
    assert.equal(calls.triage, 1);
  });
});

describe('U11 structured commands do not reach triage (spec 10.2 bullet 6)', () => {
  it('spec 10.2 bullet 6: a structured change.accepted by the user makes no triage call; a command with a text key is refused with "free text goes through submitText (U11), never through submit"', (t) => {
    const { engine, calls } = setup(t);
    openIntake(engine, 'c1');
    assert.equal(engine.submit(cmd('change.accepted', 'c1')).ok, true);
    assert.equal(engine.state('c1').state, 'Define');
    assert.equal(calls.triage, 0);
    assert.equal(calls.choose, 0);

    openIntake(engine, 'c2');
    assert.deepEqual(engine.submit({ type: 'change.accepted', caseId: 'c2', actor: USER, payload: {}, text: 'yes' }), {
      ok: false,
      reason: 'free text goes through submitText (U11), never through submit',
    });
    assert.equal(calls.triage, 0);
  });
});

describe('U11 Intake: a high-confidence reply applies the event (spec 7.2)', () => {
  it('spec 7.2: a change.accepted mapping at 0.9 applies through submit: the state is Define, and the model_call holds the user text and an ok result', (t) => {
    const { record, engine, box, calls } = setup(t);
    openIntake(engine, 'c1');
    box.reply = replyOf([candidate('change.accepted', 0.9)]);
    const result = engine.submitText({ caseId: 'c1', actor: USER, text: 'yes, go ahead' });
    assert.equal(result.ok, true);
    assert.equal(result.question, undefined);
    assert.equal(calls.triage, 1);
    assert.equal(engine.state('c1').state, 'Define');
    assert.equal(countOf(record, 'c1', 'change.accepted'), 1);

    // The propose call of the Define fill that the acceptance starts is recorded after the triage call (U18), so there are two records.
    const modelCalls = eventsOf(record, 'c1', 'evidence.model_call');
    assert.equal(modelCalls.length, 2);
    assert.equal(modelCalls[0].payload.role, 'triage');
    assert.equal(modelCalls[0].payload.model, GAUGE);
    assert.equal(modelCalls[0].payload.input.text, 'yes, go ahead');
    assert.deepEqual(modelCalls[0].payload.result, { ok: true, reason: null });
    assert.ok(result.events.some((e) => e.type === 'evidence.model_call' && e.payload.input.text === 'yes, go ahead'));
  });
});

describe('U11 Intake: a low-confidence reply asks one question (spec 6)', () => {
  it('spec 6: a change.accepted mapping at 0.5 asks one question: the text and reason come back, one interpret request waits in Intake, and the state stays Intake', (t) => {
    const { record, engine, box } = setup(t);
    openIntake(engine, 'c1');
    box.reply = replyOf([candidate('change.accepted', 0.5)]);
    const result = engine.submitText({ caseId: 'c1', actor: USER, text: 'maybe' });
    assert.equal(result.ok, true);
    assert.equal(result.question.text, QUESTION_TEXT);
    assert.equal(result.question.reason, REASON_TEXT['below threshold']);
    assert.equal(typeof result.question.requestId, 'string');

    const requests = eventsOf(record, 'c1', 'evidence.request');
    assert.equal(requests.length, 1);
    assert.deepEqual(requests[0].payload, {
      requestId: result.question.requestId,
      slot: 'Intake',
      kind: 'interpret',
      key: 'interpret',
      question: QUESTION_TEXT,
      outcome: 'waiting',
    });
    assert.equal(countOf(record, 'c1', 'change.accepted'), 0);
    assert.equal(engine.state('c1').state, 'Intake');
  });

  it('spec 6: a second low-confidence reply while the question waits calls triage once more, writes no second request, and returns the first requestId', (t) => {
    const { record, engine, box, calls } = setup(t);
    openIntake(engine, 'c1');
    box.reply = replyOf([candidate('change.accepted', 0.5)]);
    const first = engine.submitText({ caseId: 'c1', actor: USER, text: 'maybe' });
    const before = calls.triage;

    const second = engine.submitText({ caseId: 'c1', actor: USER, text: 'still unsure' });
    assert.equal(second.ok, true);
    assert.equal(calls.triage - before, 1);
    assert.equal(countOf(record, 'c1', 'evidence.request'), 1);
    assert.equal(second.question.requestId, first.question.requestId);
  });
});

describe('U11 Intake: a malformed or foreign reply, and a type outside the list (spec 6, 10.2 bullet 12)', () => {
  it('spec 6, 10.2 bullet 12: a malformed reply records the call with its bounded raw output and a failed result, asks with the malformed reason, and writes no change event', (t) => {
    const { record, engine, box } = setup(t);
    openIntake(engine, 'c1');
    box.reply = { model: GAUGE, candidates: 'x' };
    const result = engine.submitText({ caseId: 'c1', actor: USER, text: 'x' });
    assert.equal(result.ok, true);
    assert.equal(result.question.reason, REASON_TEXT.malformed);
    assert.equal(typeof result.question.requestId, 'string');

    const call = lastModelCall(record, 'c1');
    assert.deepEqual(call.output, { raw: JSON.stringify({ model: GAUGE, candidates: 'x' }), truncated: false });
    assert.equal(call.result.ok, false);
    assert.equal(typeof call.result.reason, 'string');
    assert.ok(call.result.reason.length > 0);
    assert.deepEqual(changeTypesOf(record, 'c1'), ['change.created']);
    assert.equal(engine.state('c1').state, 'Intake');
  });

  it('spec 6, 10.2 bullet 12: a reply from another model is treated as malformed: the call is recorded with a failed result and the question has the malformed reason', (t) => {
    const { record, engine, box } = setup(t);
    openIntake(engine, 'c1');
    box.reply = { model: 'other', candidates: [] };
    const result = engine.submitText({ caseId: 'c1', actor: USER, text: 'x' });
    assert.equal(result.ok, true);
    assert.equal(result.question.reason, REASON_TEXT.malformed);

    const call = lastModelCall(record, 'c1');
    assert.equal(call.model, 'other', 'the record names the model that answered, not the gauge model');
    assert.deepEqual(call.output, { raw: JSON.stringify({ model: 'other', candidates: [] }), truncated: false });
    assert.equal(call.result.ok, false);
    assert.ok(call.result.reason.length > 0);
    assert.deepEqual(changeTypesOf(record, 'c1'), ['change.created']);
  });

  it('spec 7.2: a type outside the closed list is dropped, nothing is applied, and the question has the no-candidate reason', (t) => {
    const { record, engine, box } = setup(t);
    openIntake(engine, 'c1');
    box.reply = replyOf([candidate('change.rejected', 0.99)]);
    const result = engine.submitText({ caseId: 'c1', actor: USER, text: 'reject it' });
    assert.equal(result.ok, true);
    assert.equal(result.question.reason, REASON_TEXT['no candidate']);

    const call = lastModelCall(record, 'c1');
    assert.deepEqual(call.output, { candidates: [], droppedCount: 1 });
    assert.deepEqual(call.result, { ok: true, reason: null });
    assert.deepEqual(changeTypesOf(record, 'c1'), ['change.created']);
    assert.equal(engine.state('c1').state, 'Intake');
  });
});

describe('U11 Intake: triage not configured, and a closed case (spec 7.2, 10.1 bullet 5)', () => {
  it('spec 7.2: with no models in the ports, submitText is refused with "the triage port or model is not configured" and triage is not called', (t) => {
    const { record, engine, calls } = setup(t, { models: null });
    openIntake(engine, 'c1');
    assert.deepEqual(engine.submitText({ caseId: 'c1', actor: USER, text: 'yes' }), {
      ok: false,
      reason: 'the triage port or model is not configured',
    });
    assert.equal(calls.triage, 0);
    assert.equal(countOf(record, 'c1', 'evidence.model_call'), 0);
  });

  it('spec 10.1 bullet 5: a closed case refuses free text with "case is closed and must not open again" and triage is not called', (t) => {
    const { engine, calls } = setup(t);
    openIntake(engine, 'c1');
    assert.equal(engine.submit(cmd('change.rejected', 'c1')).ok, true);
    assert.equal(engine.state('c1').state, 'Closed');
    assert.deepEqual(engine.submitText({ caseId: 'c1', actor: USER, text: 'yes' }), {
      ok: false,
      reason: 'case is closed and must not open again',
    });
    assert.equal(calls.triage, 0);
  });
});

describe('U11 a waiting question (spec 6, 9.5)', () => {
  it('spec 6, 9.5: free text is refused while an ask_user request waits, the reason names its requestId and the Answer command, and triage is not called', (t) => {
    const { record, engine, calls } = setup(t);
    openIntake(engine, 'c1');
    seedAskUser(record, 'c1', { requestId: 'ask-1', slot: 'Intake' });
    const result = engine.submitText({ caseId: 'c1', actor: USER, text: 'yes' });
    assert.equal(result.ok, false);
    assert.ok(result.reason.includes('ask-1'), result.reason);
    assert.ok(result.reason.includes('Answer command'), result.reason);
    assert.equal(calls.triage, 0);
  });

  it('spec 6: a high-confidence reply after a low-confidence question applies the event and answers the question with the user text and key interpret; the state is Define', (t) => {
    const { record, engine, box } = setup(t);
    openIntake(engine, 'c1');
    box.reply = replyOf([candidate('change.accepted', 0.5)]);
    const asked = engine.submitText({ caseId: 'c1', actor: USER, text: 'maybe' });
    const requestId = asked.question.requestId;

    box.reply = replyOf([candidate('change.accepted', 0.95)]);
    const applied = engine.submitText({ caseId: 'c1', actor: USER, text: 'yes, go ahead' });
    assert.equal(applied.ok, true);
    assert.equal(engine.state('c1').state, 'Define');
    assert.equal(countOf(record, 'c1', 'change.accepted'), 1);

    const answers = eventsOf(record, 'c1', 'evidence.answer');
    assert.equal(answers.length, 1);
    assert.deepEqual(answers[0].payload, { requestId, key: 'interpret', answer: 'yes, go ahead' });
  });

  it('spec 9.5: the typed answer command refuses an interpret question with "an interpret question is answered in free text" and writes no answer', (t) => {
    const { record, engine, box } = setup(t);
    openIntake(engine, 'c1');
    box.reply = replyOf([candidate('change.accepted', 0.5)]);
    const asked = engine.submitText({ caseId: 'c1', actor: USER, text: 'maybe' });
    assert.deepEqual(engine.submit({ type: 'answer', caseId: 'c1', actor: USER, payload: { requestId: asked.question.requestId, answer: 'x' } }), {
      ok: false,
      reason: 'an interpret question is answered in free text',
    });
    assert.equal(countOf(record, 'c1', 'evidence.answer'), 0);
  });
});

describe('U11 interpret question caps (spec 6)', () => {
  it('spec 6, 10.3: in Intake, with the two interpret questions of the state already answered, a low-confidence reply is refused with "No more questions" and writes one refused request with the budget reason', (t) => {
    const { record, engine, box } = setup(t);
    assert.equal(INTERPRET_QUESTION_LIMIT, 2);
    openIntake(engine, 'c1');
    seedInterpret(record, 'c1', { requestId: 'i1', slot: 'Intake', answered: true });
    seedInterpret(record, 'c1', { requestId: 'i2', slot: 'Intake', answered: true });
    box.reply = replyOf([candidate('change.accepted', 0.5)]);
    const result = engine.submitText({ caseId: 'c1', actor: USER, text: 'maybe' });
    assert.equal(result.ok, false);
    assert.ok(result.reason.includes(REASON_TEXT['below threshold']), result.reason);
    assert.ok(result.reason.includes('No more questions'), result.reason);
    const requests = eventsOf(record, 'c1', 'evidence.request');
    assert.equal(requests.length, 3);
    const refused = requests.at(-1).payload;
    assert.equal(typeof refused.requestId, 'string');
    assert.equal(refused.slot, 'Intake');
    assert.equal(refused.kind, 'interpret');
    assert.equal(refused.outcome, 'refused');
    assert.deepEqual(refused.gates, []);
    assert.equal(refused.refusal, result.reason);
    assert.equal(requests.filter(({ payload }) => payload.outcome === 'waiting').length, 2, 'the two answered questions only; none waits');
    assert.equal(engine.state('c1').state, 'Intake');
  });

  it('spec 6, 9.2: in Define with the requirements slot filled, two answered interpret questions use the user_questions budget of 2, so a low-confidence reply is refused with "No more questions"', (t) => {
    const { record, engine, box } = setup(t, { withGauge: true });
    openDefineWaiting(engine, 'c1');
    seedInterpret(record, 'c1', { requestId: 'd1', slot: 'requirements', answered: true });
    seedInterpret(record, 'c1', { requestId: 'd2', slot: 'requirements', answered: true });
    const before = record.byCase('c1').map((e) => e.type);
    box.reply = replyOf([candidate('amend', 0.5)]);
    const result = engine.submitText({ caseId: 'c1', actor: USER, text: 'the refunds part' });
    assert.equal(result.ok, false);
    assert.ok(result.reason.includes('No more questions'), result.reason);
    assert.equal(countOf(record, 'c1', 'evidence.request'), 3);
    // The triage call (spec 10.2 bullet 12) and the refused request (spec 10.3) are recorded; no other record is written.
    const added = record.byCase('c1').map((e) => e.type).slice(before.length);
    assert.deepEqual(added, ['evidence.model_call', 'evidence.request']);
  });
});

describe('U11 Define: amend and approval by free text (spec 7.2, 10.4 bullet 4)', () => {
  it('spec 7.2, 10.4 bullet 4: with the approval waiting, a reply of amend at 0.92 and approval at 0.88 applies the amend only: an amendment with the user text is written, no approval is written, and the state stays Define', (t) => {
    const { record, engine, box } = setup(t, { withGauge: true });
    openDefineWaiting(engine, 'c1');
    box.reply = replyOf([candidate('amend', 0.92), candidate('change.requirements_approved', 0.88)]);
    const result = engine.submitText({ caseId: 'c1', actor: USER, text: 'Add partial refunds' });
    assert.equal(result.ok, true);

    const amendments = eventsOf(record, 'c1', 'evidence.amendment');
    assert.equal(amendments.length, 1);
    assert.deepEqual(amendments[0].payload, { slot: 'requirements', text: 'Add partial refunds' });
    assert.deepEqual(amendments[0].actor, USER);
    assert.equal(countOf(record, 'c1', 'change.requirements_approved'), 0);
    assert.equal(engine.state('c1').state, 'Define');
  });

  it('spec 7.2, 10.4 bullet 4: with the approval waiting, a reply of change.requirements_approved at 0.9 writes the approval and moves the case to Plan', (t) => {
    const { record, engine, box } = setup(t, { withGauge: true });
    openDefineWaiting(engine, 'c1');
    box.reply = replyOf([candidate('change.requirements_approved', 0.9)]);
    const result = engine.submitText({ caseId: 'c1', actor: USER, text: 'yes, approved' });
    assert.equal(result.ok, true);

    const approvals = eventsOf(record, 'c1', 'change.requirements_approved');
    assert.equal(approvals.length, 1);
    assert.deepEqual(approvals[0].actor, USER);
    assert.notEqual(engine.state('c1').state, 'Define');
    assert.equal(engine.state('c1').state, 'Plan');
  });

  it('spec 6, 10.7: an interpret answer never reaches the propose context: after an amendment by free text and a later rejection, the last fill holds only the amendment and no answer entry', (t) => {
    const { record, engine, box, calls } = setup(t, { withGauge: true });
    openDefineWaiting(engine, 'c1');
    assert.equal(calls.fills.length, 1);

    box.reply = replyOf([candidate('amend', 0.5)]);
    const asked = engine.submitText({ caseId: 'c1', actor: USER, text: 'the refunds part' });
    assert.equal(asked.question.reason, REASON_TEXT['below threshold']);
    assert.equal(calls.fills.length, 1);

    box.reply = replyOf([candidate('amend', 0.92)]);
    const amended = engine.submitText({ caseId: 'c1', actor: USER, text: 'Add partial refunds' });
    assert.equal(amended.ok, true);
    assert.equal(countOf(record, 'c1', 'evidence.amendment'), 1);
    assert.equal(countOf(record, 'c1', 'evidence.answer'), 1, 'the interpret question is answered by the free text');
    assert.equal(calls.fills.length, 2, 'the amendment refills the slot');

    assert.equal(engine.submit(cmd('reject', 'c1', USER, {})).ok, true);
    assert.equal(calls.fills.length, 3, 'the rejection refills the slot again');
    const lastContext = calls.fills.at(-1).context;
    assert.deepEqual(lastContext, [{ kind: 'amendment', text: 'Add partial refunds' }]);
    assert.equal(lastContext.filter((entry) => entry.kind === 'answer').length, 0);
  });
});

describe('U11 no action from free text (spec 6, 7.2; engine.js limit (m))', () => {
  it('spec 6, 7.2, review finding 3: in Define with the requirements slot unfilled the closed list is empty, so submitText is refused with NO_ACTION_TEXT, with no triage call, no triage model_call and no request', (t) => {
    const { record, engine, calls } = setup(t);
    openIntake(engine, 'c1');
    assert.equal(engine.submit(cmd('change.accepted', 'c1')).ok, true);
    assert.equal(engine.state('c1').state, 'Define');
    assert.equal(engine.facts('c1').slotFilled, false);

    assert.deepEqual(engine.submitText({ caseId: 'c1', actor: USER, text: 'yes, go ahead' }), { ok: false, reason: NO_ACTION_TEXT });
    assert.equal(calls.triage, 0);
    // Only the propose record of the acceptance's fill is there (U18); submitText adds no model_call.
    assert.deepEqual(eventsOf(record, 'c1', 'evidence.model_call').map((e) => e.payload.role), ['propose']);
    assert.equal(countOf(record, 'c1', 'evidence.request'), 0);
  });
});

describe('U11 a question of an earlier state is not returned in a later state (spec 6; review finding 1)', () => {
  it('spec 6, review finding 1: a question asked in Intake is superseded by the typed change.accepted (limit r), so the Define question is a new one with its own requestId, written with slot requirements, and the triage call has no question text', (t) => {
    const { record, engine, box } = setup(t, { withGauge: true });
    openIntake(engine, 'c1');
    box.reply = replyOf([candidate('change.accepted', 0.5)]);
    const intake = engine.submitText({ caseId: 'c1', actor: USER, text: 'maybe' });
    assert.equal(intake.ok, true);
    const intakeId = intake.question.requestId;

    assert.equal(engine.submit(cmd('change.accepted', 'c1')).ok, true);
    assert.deepEqual(eventsOf(record, 'c1', 'evidence.answer').filter((e) => e.payload.requestId === intakeId).map((e) => e.payload.answer),
      ['superseded by change.accepted'], 'the typed transition closes the Intake question before the state moves');
    assert.equal(engine.state('c1').state, 'Define');
    assert.equal(engine.facts('c1').slotFilled, true);

    box.reply = replyOf([candidate('change.requirements_approved', 0.5)]);
    const define = engine.submitText({ caseId: 'c1', actor: USER, text: 'approve it?' });
    assert.equal(define.ok, true);
    assert.equal(define.question.reason, REASON_TEXT['below threshold']);
    assert.notEqual(define.question.requestId, intakeId);
    assert.equal(lastModelCall(record, 'c1').input.question, null, 'no question of this state waits, so none is passed to triage');

    const interpretRequests = eventsOf(record, 'c1', 'evidence.request').filter(({ payload }) => payload.kind === 'interpret');
    assert.equal(interpretRequests.length, 2);
    assert.deepEqual(interpretRequests.at(-1).payload, {
      requestId: define.question.requestId,
      slot: 'requirements',
      kind: 'interpret',
      key: 'interpret',
      question: QUESTION_TEXT,
      outcome: 'waiting',
    });
    assert.equal(engine.state('c1').state, 'Define');
  });
});

describe('U11 an interpret question uses the slot budget (spec 10.4 bullet 5; review finding 3)', () => {
  it('spec 10.4 bullet 5, 9.6: with two answered interpret questions on the requirements slot, a propose question is refused with "the user_questions budget of 2 is used up", and no ask_user question waits', (t) => {
    const { record, engine, ports } = setup(t, { withGauge: true });
    openDefineWaiting(engine, 'c1');
    seedInterpret(record, 'c1', { requestId: 'i1', slot: 'requirements', answered: true });
    seedInterpret(record, 'c1', { requestId: 'i2', slot: 'requirements', answered: true });

    // The propose role asks the user a question on the first fill after the rejection. The rejection clears the fill (spec 10.4).
    ports.propose.fill = () => ({
      kind: 'ask_user',
      question: 'Which test shows the page loads?',
      request_reason: { criterion_id: 'requirements_testable', unknown: 'the test' },
    });
    assert.equal(engine.submit(cmd('reject', 'c1')).ok, true);

    const asked = eventsOf(record, 'c1', 'evidence.request').filter(({ payload }) => payload.kind === 'ask_user');
    assert.equal(asked.length, 1);
    assert.equal(asked[0].payload.outcome, 'refused');
    const gate2 = asked[0].payload.gates.find(({ gate }) => gate === 2);
    assert.equal(gate2.result, 'refuse');
    assert.ok(gate2.detail.includes('user_questions budget of 2 is used up'), gate2.detail);
    assert.equal(eventsOf(record, 'c1', 'evidence.request').filter(({ payload }) => payload.outcome === 'waiting' && payload.kind === 'ask_user').length, 0);
    assert.equal(engine.state('c1').state, 'Define');
  });
});

describe('U11 Define: reject by free text (spec 7.2, 10.4 bullet 4)', () => {
  it('spec 7.2, 10.4 bullet 4: with the approval waiting, a reply of reject at 0.9 writes evidence.rejection for requirements and the state stays Define', (t) => {
    const { record, engine, box } = setup(t, { withGauge: true });
    openDefineWaiting(engine, 'c1');
    box.reply = replyOf([candidate('reject', 0.9)]);
    const result = engine.submitText({ caseId: 'c1', actor: USER, text: 'no, not this' });
    assert.equal(result.ok, true);
    assert.equal(result.question, undefined);

    const rejections = eventsOf(record, 'c1', 'evidence.rejection');
    assert.equal(rejections.length, 1);
    assert.deepEqual(rejections[0].payload, { slot: 'requirements' });
    assert.deepEqual(rejections[0].actor, USER);
    assert.equal(engine.state('c1').state, 'Define');
  });
});

describe('U11 Plan: approval by free text (spec 7.2, 10.4 bullet 4)', () => {
  it('spec 7.2, 10.4 bullet 4: in Plan with the plan slot filled and the approval waiting, a reply of change.plan_approved at 0.9 applies the approval, and the state is not Plan', (t) => {
    const { record, engine, box, ports } = setup(t, { withGauge: true });
    openDefineWaiting(engine, 'c1');
    // The plan must cover r1, or the code check plan_criteria_covered refuses the fill. The approval advances the case into
    // Execute, which fills the task scope and runs code work, so those two ports answer here too (no real work is done).
    ports.propose.fill = ({ step }) => {
      if (Array.isArray(step.targets)) return { kind: 'answer', body: { event: 'task.scope_recorded', payload: {} } };
      if (step.slot === 'plan') return { kind: 'answer', body: { workItems: [{ id: 'w1', objective: 'first', files: [], dependsOn: [], covers: ['r1'] }] } };
      return { kind: 'answer', body: { requirements: [{ id: 'r1', text: 'The page loads.' }] } };
    };
    ports.code = { run: () => ({ done: false, evidence: [] }) };
    assert.equal(engine.submit(cmd('change.requirements_approved', 'c1')).ok, true);
    assert.equal(engine.state('c1').state, 'Plan');
    assert.equal(engine.facts('c1').slotFilled, true);

    box.reply = replyOf([candidate('change.plan_approved', 0.9)]);
    const result = engine.submitText({ caseId: 'c1', actor: USER, text: 'the plan is good' });
    assert.equal(result.ok, true);
    assert.equal(countOf(record, 'c1', 'change.plan_approved'), 1);
    assert.deepEqual(eventsOf(record, 'c1', 'change.plan_approved')[0].actor, USER);
    // The approval moves the case on: Execute, blocked on its open child task (spec 10.4). Not Plan any more.
    assert.equal(engine.state('c1').state, 'Execute');
  });
});

describe('U11 Define: an amend question, then a clarifying amend (spec 6, 7.2; engine.js limit (q))', () => {
  it('spec 6, 7.2, review finding 2, limit (q): with the approval waiting, amend at 0.5 asks a question; amend at 0.95 writes an amendment whose text is the reply "yes, change it". This pins the limit (q) in src/engine.js: the amendment is the clarifying reply, not the text the question asked about', (t) => {
    const { record, engine, box } = setup(t, { withGauge: true });
    openDefineWaiting(engine, 'c1');
    box.reply = replyOf([candidate('amend', 0.5)]);
    const asked = engine.submitText({ caseId: 'c1', actor: USER, text: 'the refunds part' });
    assert.equal(asked.question.reason, REASON_TEXT['below threshold']);

    box.reply = replyOf([candidate('amend', 0.95)]);
    const amended = engine.submitText({ caseId: 'c1', actor: USER, text: 'yes, change it' });
    assert.equal(amended.ok, true);

    const amendments = eventsOf(record, 'c1', 'evidence.amendment');
    assert.equal(amendments.length, 1);
    assert.deepEqual(amendments[0].payload, { slot: 'requirements', text: 'yes, change it' });
  });
});

describe('U11 a typed command closes a waiting interpret question (spec 6, 10.4 bullet 4; engine.js limit (r))', () => {
  it('spec 6, limit (r), review finding 2: with an interpret question waiting in Define, a typed amend closes it first with a system evidence.answer "superseded by amend"; the amendment and the new approval follow, and no second question waits', (t) => {
    const { record, engine, box } = setup(t, { withGauge: true });
    openDefineWaiting(engine, 'c1');
    box.reply = replyOf([candidate('change.requirements_approved', 0.5)]);
    const asked = engine.submitText({ caseId: 'c1', actor: USER, text: 'approve it?' });
    assert.equal(asked.ok, true);
    const { requestId } = asked.question;

    assert.equal(engine.submit(cmd('amend', 'c1', USER, { text: 'the refunds part' })).ok, true);

    const closing = eventsOf(record, 'c1', 'evidence.answer').filter((e) => e.payload.requestId === requestId);
    assert.equal(closing.length, 1);
    assert.deepEqual(closing[0].payload, { requestId, key: 'interpret', answer: 'superseded by amend' });
    assert.deepEqual(closing[0].actor, SYSTEM);
    assert.equal(countOf(record, 'c1', 'evidence.amendment'), 1);
    assert.equal(engine.state('c1').state, 'Define');
    assert.equal(engine.facts('c1').slotFilled, true);
    const stillWaiting = eventsOf(record, 'c1', 'evidence.request')
      .filter((e) => e.payload.kind === 'interpret' && e.payload.outcome === 'waiting')
      .filter((e) => !eventsOf(record, 'c1', 'evidence.answer').some((a) => a.payload.requestId === e.payload.requestId));
    assert.deepEqual(stillWaiting, [], 'no interpret question waits after the typed amend');
  });
});

describe('U11 a question of an earlier state does not block free text (spec 6, 9.5; engine.js limit (o))', () => {
  it('spec 6, 9.5, review nit: an ask_user question asked in Intake does not refuse free text in Define; the reply goes on to triage and asks one question', (t) => {
    const { record, engine, box, calls } = setup(t, { withGauge: true });
    openIntake(engine, 'c1');
    seedAskUser(record, 'c1', { requestId: 'stale', slot: 'requirements' });
    assert.equal(engine.submit(cmd('change.accepted', 'c1')).ok, true);
    assert.equal(engine.state('c1').state, 'Define');
    assert.equal(engine.facts('c1').slotFilled, true);

    box.reply = replyOf([candidate('amend', 0.5)]);
    const asked = engine.submitText({ caseId: 'c1', actor: USER, text: 'the refunds part' });
    assert.equal(asked.ok, true, 'the stale ask_user does not refuse the free text');
    assert.equal(calls.triage, 1);
    assert.equal(asked.question.reason, REASON_TEXT['below threshold']);
  });
});

describe('U11 each structured path closes a waiting interpret question (engine.js limit (r); review round 3, finding 3)', () => {
  it('spec 6, limit (r): with an interpret question waiting in Define, a typed change.requirements_approved closes it first with "superseded by change.requirements_approved", and the case moves to Plan', (t) => {
    const { record, engine, box } = setup(t, { withGauge: true });
    openDefineWaiting(engine, 'c1');
    box.reply = replyOf([candidate('change.requirements_approved', 0.5)]);
    const asked = engine.submitText({ caseId: 'c1', actor: USER, text: 'approve it?' });
    assert.equal(asked.ok, true);

    assert.equal(engine.submit(cmd('change.requirements_approved', 'c1')).ok, true);
    const closing = eventsOf(record, 'c1', 'evidence.answer').filter((e) => e.payload.requestId === asked.question.requestId);
    assert.deepEqual(closing.map((e) => e.payload.answer), ['superseded by change.requirements_approved']);
    assert.deepEqual(closing[0].actor, SYSTEM);
    assert.equal(engine.state('c1').state, 'Plan');
  });

  it('spec 9.5, limit (r): with an interpret question and an ask_user question both waiting in Define, a typed Answer to the ask_user closes the interpret question first with "superseded by answer", and the ask_user answer is written', (t) => {
    const { record, engine } = setup(t, { withGauge: true });
    openDefineWaiting(engine, 'c1');
    seedAskUser(record, 'c1', { requestId: 'ask1', slot: 'requirements' });
    seedInterpret(record, 'c1', { requestId: 'int1', slot: 'requirements' });

    assert.equal(engine.submit(cmd('answer', 'c1', USER, { requestId: 'ask1', answer: 'a click shows it' })).ok, true);
    const answers = eventsOf(record, 'c1', 'evidence.answer');
    assert.deepEqual(answers.filter((e) => e.payload.requestId === 'int1').map((e) => e.payload.answer), ['superseded by answer']);
    assert.equal(answers.filter((e) => e.payload.requestId === 'ask1').length, 1);
  });
});

describe('U11 a malformed reply keeps a bounded raw output (spec 10.2 bullet 12; parent ruling 1; engine.js limit (l))', () => {
  it('spec 10.2 bullet 12: a reply longer than RAW_REPLY_LIMIT is kept cut at that length, with truncated true; the validation result sits beside it', (t) => {
    const { record, engine, box } = setup(t);
    openIntake(engine, 'c1');
    const reply = { model: GAUGE, candidates: 'x'.repeat(RAW_REPLY_LIMIT) };
    box.reply = reply;
    assert.equal(engine.submitText({ caseId: 'c1', actor: USER, text: 'x' }).ok, true);

    const call = lastModelCall(record, 'c1');
    const full = JSON.stringify(reply);
    assert.ok(full.length > RAW_REPLY_LIMIT);
    assert.deepEqual(call.output, { raw: full.slice(0, RAW_REPLY_LIMIT), truncated: true });
    assert.equal(call.result.ok, false);
  });

  it('spec 10.2 bullet 12: a reply that cannot be serialised is kept as a fixed marker with truncated false, and the question still asks with the malformed reason', (t) => {
    const { record, engine, box } = setup(t);
    openIntake(engine, 'c1');
    const circular = { model: GAUGE, candidates: 'x' };
    circular.self = circular;
    box.reply = circular;
    const result = engine.submitText({ caseId: 'c1', actor: USER, text: 'x' });
    assert.equal(result.ok, true);
    assert.equal(result.question.reason, REASON_TEXT.malformed);
    assert.deepEqual(lastModelCall(record, 'c1').output, { raw: '[the reply could not be serialised]', truncated: false });
  });

  it('spec 10.2 bullet 12: a model name longer than MODEL_NAME_LIMIT is kept cut at that length, so the record names the model that answered', (t) => {
    const { record, engine, box } = setup(t);
    openIntake(engine, 'c1');
    box.reply = { model: 'm'.repeat(MODEL_NAME_LIMIT + 50), candidates: [] };
    assert.equal(engine.submitText({ caseId: 'c1', actor: USER, text: 'x' }).ok, true);
    const call = lastModelCall(record, 'c1');
    assert.equal(call.model, 'm'.repeat(MODEL_NAME_LIMIT));
    assert.equal(call.result.ok, false);
  });

  it('spec 10.2 bullet 12: a numeric model is named as its text, and a model of another type falls back to the gauge model; the raw copy keeps the value', (t) => {
    const { record, engine, box } = setup(t);
    openIntake(engine, 'c1');
    box.reply = { model: 42, candidates: [] };
    assert.equal(engine.submitText({ caseId: 'c1', actor: USER, text: 'x' }).ok, true);
    assert.equal(lastModelCall(record, 'c1').model, '42');
    assert.equal(lastModelCall(record, 'c1').output.raw, JSON.stringify({ model: 42, candidates: [] }));

    box.reply = { model: { name: 'x' }, candidates: [] };
    assert.equal(engine.submitText({ caseId: 'c1', actor: USER, text: 'x' }).ok, true);
    assert.equal(lastModelCall(record, 'c1').model, GAUGE);
  });
});
