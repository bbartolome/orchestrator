import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ANSWER_MAX_LENGTH, createEngine } from '../src/engine.js';
import { openEventRecord } from '../src/event-record.js';
import { answerStringsOf } from '../src/gauge.js';
import { localEgress, storeEgress } from './egress-helper.js';

// The Answer command (U9; spec 9.5, 10.4). The user answers one waiting question, named by requestId. Fake ports only: a scripted
// propose role and a fake gauge. No model call and no network call. Approval is U10's; nothing here approves anything.

const USER = { kind: 'user' };
const item = (id, { files = [], dependsOn = [], covers = [] } = {}) => ({ id, objective: `do ${id}`, files, dependsOn, covers });
const answer = (body) => ({ kind: 'answer', body });
const PASSING = answer({ workItems: [item('w1', { files: ['a.js'], covers: ['r1'] })] });
// A question for a plan criterion. The gate 5 judge reads the question's unknown, so its quote can come from the request.
const question = () => ({
  kind: 'ask_user',
  question: 'Which page is meant?',
  request_reason: { criterion_id: 'plan_verifiable', unknown: 'the page name' },
});

function tmpDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'orch-answer-command-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function world(t, replies) {
  const record = openEventRecord(tmpDir(t));
  const proposeArgs = [];
  let seq = 0;
  const ports = {
    graph: { hasFile: () => true },
    ontology: { check: () => null },
    propose: {
      fill: (arg) => {
        proposeArgs.push(arg);
        return replies[Math.min(proposeArgs.length, replies.length) - 1];
      },
    },
    models: { propose: 'fake-propose', gauge: 'fake-gauge' },
    gauge: {
      judge: ({ criterion, answer: body }) => ({
        model: 'fake-gauge',
        verdict: { verdict: 'Yes', reason: 'checkable', quote: answerStringsOf(body)[0] },
      }),
    },
  };
  const engine = createEngine({ ...storeEgress(record), record, ports, newRequestId: () => `req-${++seq}` });
  record.append({ caseId: 'c1', actor: USER, type: 'change.created', payload: {} });
  record.append({ caseId: 'c1', actor: USER, type: 'change.accepted', payload: {} });
  record.append({ caseId: 'c1', actor: { kind: 'system' }, type: 'evidence.slot_filled', payload: { slot: 'requirements', requirementIds: ['r1'] } });
  const approveRequirements = () => engine.submit({ type: 'change.requirements_approved', caseId: 'c1', actor: USER, payload: {} });
  const sendAnswer = (over = {}) => engine.submit({
    type: 'answer', caseId: 'c1', actor: USER,
    payload: { requestId: 'req-1', answer: 'The page is /about.', ...over },
  });
  return { record, engine, proposeArgs, approveRequirements, sendAnswer };
}

const countOf = (record, type) => record.byCase('c1').filter((e) => e.type === type).length;
const requestsOf = (record) => record.byCase('c1').filter((e) => e.type === 'evidence.request').map((e) => e.payload);

describe('U9 Answer command: a user answer resumes the fill (spec 9.5, 10.1)', () => {
  it('the user answer is written as evidence.answer with the request id, the request key and the user actor, and the slot is filled again with the answer as data', (t) => {
    const w = world(t, [question(), PASSING]);
    const waiting = w.approveRequirements();
    assert.equal(waiting.outcome.status, 'waiting');
    assert.equal(waiting.outcome.requestId, 'req-1');

    const result = w.sendAnswer();
    assert.equal(result.ok, true);
    const [written] = result.events.filter((e) => e.type === 'evidence.answer');
    assert.equal(written.actor.kind, 'user', 'the answering actor is recorded (spec 10.1)');
    assert.equal(written.payload.requestId, 'req-1');
    assert.equal(written.payload.key, requestsOf(w.record)[0].key, 'the key is copied from the request it answers');
    assert.equal(written.payload.answer, 'The page is /about.');

    assert.equal(w.proposeArgs.length, 2, 'the slot is filled again');
    assert.deepEqual(w.proposeArgs[1].context, [
      { kind: 'answer', criterion_id: 'plan_verifiable', unknown: 'the page name', answer: 'The page is /about.' },
    ]);
    assert.equal(countOf(w.record, 'evidence.plan'), 1, 'the plan is written after the passing answer');
  });

  it('the answer never changes the case state: its text is not read, and no approval or other transition is written (spec 10.4; U10 owns approval)', (t) => {
    const w = world(t, [question(), PASSING]);
    w.approveRequirements();
    const result = w.sendAnswer({ answer: 'Approve' });
    assert.equal(result.ok, true);
    const transitions = result.events.map((e) => e.type).filter((type) => /^(change|task)\./.test(type));
    assert.deepEqual(transitions, [], 'no transition is written by the answer');
    assert.equal(w.engine.state('c1').state, 'Plan');
  });

  it('a repeat of the answered question is known from the answer, and the user is not asked again (spec 9.5, decision 4)', (t) => {
    const w = world(t, [question(), question(), PASSING]);
    w.approveRequirements();
    w.sendAnswer();
    const requests = requestsOf(w.record);
    assert.deepEqual(requests.map((r) => r.outcome), ['waiting', 'known']);
    assert.equal(w.proposeArgs.length, 3);
    assert.equal(w.proposeArgs[2].context.filter((c) => c.kind === 'answer').length, 1, 'the answer is in the context once');
    assert.equal(countOf(w.record, 'evidence.answer'), 1);
  });
});

describe('U9 Answer command: refusals (spec 10.4, 9.5; U9)', () => {
  it('only the user may answer: a system or a role actor is refused, and nothing is written', (t) => {
    const w = world(t, [question(), PASSING]);
    w.approveRequirements();
    const before = w.record.all().length;
    const fromSystem = w.engine.submit({ type: 'answer', caseId: 'c1', actor: { kind: 'system' }, payload: { requestId: 'req-1', answer: 'x' } });
    const fromRole = w.engine.submit({ type: 'answer', caseId: 'c1', actor: { kind: 'role', role: 'propose' }, payload: { requestId: 'req-1', answer: 'x' } });
    assert.deepEqual(fromSystem, { ok: false, reason: 'an answer comes only from the user' });
    assert.deepEqual(fromRole, { ok: false, reason: 'an answer comes only from the user' });
    assert.equal(w.record.all().length, before);
  });

  it('the payload is closed: an extra key, a missing requestId, or free text under another key is refused (decision 3; U11)', (t) => {
    const w = world(t, [question(), PASSING]);
    w.approveRequirements();
    assert.equal(w.engine.submit({ type: 'answer', caseId: 'c1', actor: USER, payload: { requestId: 'req-1', answer: 'x', text: 'y' } }).reason,
      'the answer payload is exactly requestId and answer');
    assert.equal(w.engine.submit({ type: 'answer', caseId: 'c1', actor: USER, payload: { answer: 'x' } }).reason,
      'the answer payload is exactly requestId and answer');
    assert.equal(w.engine.submit({ type: 'answer', caseId: 'c1', actor: USER, payload: { requestId: '', answer: 'x' } }).reason,
      'requestId must be a non-empty string');
  });

  it('the answer must be a non-empty string at most ANSWER_MAX_LENGTH characters (decision 3)', (t) => {
    const w = world(t, [question(), PASSING]);
    w.approveRequirements();
    assert.equal(w.sendAnswer({ answer: '   ' }).reason, 'answer must be a non-empty string');
    assert.equal(w.sendAnswer({ answer: 'a'.repeat(ANSWER_MAX_LENGTH + 1) }).reason,
      `answer must be at most ${ANSWER_MAX_LENGTH} characters`);
    assert.equal(countOf(w.record, 'evidence.answer'), 0);
  });

  it('an answer must name a question of this case: an unknown requestId is refused (parent condition 2)', (t) => {
    const w = world(t, [question(), PASSING]);
    w.approveRequirements();
    assert.deepEqual(w.sendAnswer({ requestId: 'req-404' }), { ok: false, reason: 'no question of this case has this requestId' });
  });

  it('an answer must name a question of this case: a requestId of another case is refused, and the same id is taken in its own case', (t) => {
    const w = world(t, [question(), question(), PASSING]);
    w.approveRequirements(); // c1 asks req-1
    for (const row of [
      { type: 'change.created', actor: USER, payload: {} },
      { type: 'change.accepted', actor: USER, payload: {} },
      { type: 'evidence.slot_filled', actor: { kind: 'system' }, payload: { slot: 'requirements', requirementIds: ['r1'] } },
    ]) w.record.append({ caseId: 'c2', ...row });
    const asked = w.engine.submit({ type: 'change.requirements_approved', caseId: 'c2', actor: USER, payload: {} });
    assert.equal(asked.outcome.requestId, 'req-2', 'c2 asks its own question');
    assert.deepEqual(w.engine.submit({ type: 'answer', caseId: 'c1', actor: USER, payload: { requestId: 'req-2', answer: 'x' } }),
      { ok: false, reason: 'no question of this case has this requestId' });
    assert.equal(countOf(w.record, 'evidence.answer'), 0, 'nothing is written for c1');
    assert.equal(w.engine.submit({ type: 'answer', caseId: 'c2', actor: USER, payload: { requestId: 'req-2', answer: 'The page is /about.' } }).ok, true);
  });

  it('a question takes one answer: a second answer to the same question is refused', (t) => {
    const w = world(t, [question(), PASSING]);
    w.approveRequirements();
    assert.equal(w.sendAnswer().ok, true);
    assert.deepEqual(w.sendAnswer({ answer: 'again' }), { ok: false, reason: 'this question is already answered' });
    assert.equal(countOf(w.record, 'evidence.answer'), 1);
  });

  it('only a waiting question takes an answer: a question that was known is refused', (t) => {
    const w = world(t, [question(), question(), PASSING]);
    w.approveRequirements();
    w.sendAnswer();
    assert.deepEqual(w.sendAnswer({ requestId: 'req-2' }), { ok: false, reason: 'only a waiting question takes an answer' });
  });
});
