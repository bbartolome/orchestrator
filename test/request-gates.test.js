import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { ANSWER_MAX_LENGTH, evidenceProblem } from '../src/engine.js';

// U9 request records and answers (spec 9.5, 9.6, 10.3 bullets 14 to 18). The validators are checked here with no model call.
// The gates, the paths and the answer command have their own test files.

const gate = (n, result = 'pass', detail = 'checked') => ({ gate: n, result, detail });
// A waiting ask_user record: gates 1 to 4 pass (gate 4 reports the graph half as not built, U12), and gate 5 passes.
const waiting = (over = {}) => ({
  requestId: 'req-1',
  slot: 'plan',
  kind: 'ask_user',
  reason: { criterion_id: 'plan_files_in_graph', unknown: 'the page name' },
  key: 'ask:plan_files_in_graph:the page name',
  question: 'Which page is meant?',
  gates: [gate(1), gate(2), gate(3), gate(4, 'not_built', 'graph not built (U12)'), gate(5)],
  outcome: 'waiting',
  ...over,
});
// A sent tool_request record: every gate passes, and the result of the call is stored.
const sent = (over = {}) => ({
  requestId: 'req-2',
  slot: 'plan',
  kind: 'tool_request',
  reason: { criterion_id: 'plan_verifiable', unknown: 'current tests' },
  key: 'tool:search_graph:{"query":"page"}',
  tool: 'search_graph',
  args: { query: 'page' },
  gates: [gate(1), gate(2), gate(3), gate(4, 'not_built', 'graph not built (U12)'), gate(5)],
  outcome: 'sent',
  tool_result: { hits: [] },
  ...over,
});
const refused = (over = {}) => ({
  ...waiting(),
  gates: [gate(1), gate(2, 'refuse', 'budget used up')],
  outcome: 'refused',
  ...over,
});
const known = (over = {}) => ({
  ...waiting(),
  gates: [gate(1), gate(2), gate(3), gate(4, 'known', 'the answer is in the case file')],
  outcome: 'known',
  known: 'Pages live under /src/pages.',
  ...over,
});

const requestProblem = (payload) => evidenceProblem('evidence.request', payload);
const answerProblem = (payload) => evidenceProblem('evidence.answer', payload);

describe('U9 request records: the validator (spec 10.3 bullet 18; U9)', () => {
  it('the answer length cap is a named constant of 2000 characters (U9)', () => {
    assert.equal(ANSWER_MAX_LENGTH, 2000);
  });

  it('a waiting ask_user record, a sent tool_request record and a refused record each pass (spec 10.3 bullet 18)', () => {
    assert.equal(requestProblem(waiting()), null);
    assert.equal(requestProblem(sent()), null);
    assert.equal(requestProblem(refused()), null);
  });

  it('a known record passes only with known and ends at a known gate 4 (spec 9.6 gate 4)', () => {
    assert.equal(requestProblem(known()), null);
    assert.equal(requestProblem(known({ known: undefined })), 'a known request needs known');
    assert.equal(requestProblem(known({ gates: [gate(1), gate(2), gate(3)] })), 'a known request ends at a known result');
  });

  it('the request kind, the ids and the key are checked (spec 10.3 bullet 14)', () => {
    assert.equal(requestProblem(waiting({ kind: 'answer' })), "kind must be 'ask_user' or 'tool_request'");
    assert.equal(requestProblem(waiting({ requestId: '' })), 'requestId must be a non-empty string');
    assert.equal(requestProblem(waiting({ slot: '' })), 'slot must be a non-empty string');
    assert.equal(requestProblem(waiting({ key: undefined })), 'key must be a non-empty string');
  });

  it('the request reason names a criterion and an unknown (spec 10.3 bullet 14)', () => {
    const msg = 'reason must hold a non-empty criterion_id and unknown';
    assert.equal(requestProblem(waiting({ reason: { criterion_id: 'plan_verifiable' } })), msg);
    assert.equal(requestProblem(waiting({ reason: { criterion_id: '', unknown: 'x' } })), msg);
    assert.equal(requestProblem(waiting({ reason: 'plan_verifiable' })), msg);
  });

  it('gates run in order, the last gate is the one that decided, and a refusal is last (spec 9.6)', () => {
    assert.equal(requestProblem(waiting({ gates: [gate(2), gate(1), gate(3)] })), 'gates must run in order');
    assert.equal(requestProblem(refused({ gates: [gate(1, 'refuse'), gate(2)] })), 'a refusal must be the last gate');
    assert.equal(requestProblem(waiting({ gates: [gate(6)] })), 'each gate needs a gate number from 1 to 5');
    assert.equal(requestProblem(waiting({ gates: [] })), 'gates must be a non-empty array');
    assert.equal(requestProblem(waiting({ gates: [gate(1, 'maybe')] })), 'gate result must be pass, refuse, known or not_built');
  });

  it('not_built is for gate 4 only, and a gate detail is a string (U12 limitation)', () => {
    assert.equal(requestProblem(waiting({ gates: [gate(1), gate(2), gate(3, 'not_built'), gate(5)] })), 'only gate 4 may report not_built');
    assert.equal(requestProblem(waiting({ gates: [gate(1), gate(2), gate(3), gate(4), gate(5), { gate: 5, result: 'pass' }] })),
      'gates must run in order');
    assert.equal(requestProblem(waiting({ gates: [gate(1), gate(2), gate(3), gate(4), { gate: 5, result: 'pass', detail: 3 }] })),
      'gate detail must be a string');
  });

  it('a sent or waiting request has passed gate 5 (spec 9.6 gate 5 is reached only after gates 1 to 4 pass)', () => {
    const msg = 'a sent or waiting request has passed gate 5';
    assert.equal(requestProblem(waiting({ gates: [gate(1), gate(2), gate(3), gate(4, 'not_built')] })), msg);
    assert.equal(requestProblem(sent({ gates: [gate(1), gate(2), gate(3), gate(4, 'not_built'), gate(5, 'refuse')] })), msg);
  });

  it('an ask_user request has a question, is never sent, and carries no tool (spec 9.5)', () => {
    assert.equal(requestProblem(waiting({ question: '' })), 'an ask_user request needs a question');
    assert.equal(requestProblem(waiting({ outcome: 'sent', tool_result: {} })), 'an ask_user request is never sent');
    assert.equal(requestProblem(waiting({ tool: 'search_graph' })), 'an ask_user request has no tool or args');
  });

  it('a tool_request has a tool and plain-object args, is never waiting, and has no question (spec 9.6)', () => {
    assert.equal(requestProblem(sent({ tool: '' })), 'a tool_request needs a tool and plain-object args');
    assert.equal(requestProblem(sent({ args: [] })), 'a tool_request needs a tool and plain-object args');
    assert.equal(requestProblem(sent({ outcome: 'waiting' })), 'a tool_request is never waiting');
    assert.equal(requestProblem(sent({ question: 'Which page?' })), 'a tool_request has no question');
  });

  it('tool_result is stored only for a sent request, and a sent request needs it (spec 9.6 result)', () => {
    assert.equal(requestProblem(sent({ tool_result: undefined })), 'a sent request needs tool_result');
    assert.equal(requestProblem(refused({ tool_result: {} })), 'tool_result is only for a sent request');
    assert.equal(requestProblem(known({ tool_result: {} })), 'tool_result is only for a sent request');
    assert.equal(requestProblem(waiting({ known: 'x' })), 'known is only for a known request');
  });
});

describe('U9 answer records: the validator (spec 9.5, 10.7; U9 decision 3)', () => {
  const answer = { requestId: 'req-1', key: 'ask:plan_files_in_graph:the page name', answer: 'The page is /about.' };

  it('a non-empty answer that refers to its request passes (spec 9.5)', () => {
    assert.equal(answerProblem(answer), null);
  });

  it('the answer is a non-empty string; a blank one is refused (decision 3)', () => {
    assert.equal(answerProblem({ ...answer, answer: '' }), 'answer must be a non-empty string');
    assert.equal(answerProblem({ ...answer, answer: '   ' }), 'answer must be a non-empty string');
    assert.equal(answerProblem({ ...answer, answer: 5 }), 'answer must be a non-empty string');
  });

  it('the answer length is capped at ANSWER_MAX_LENGTH characters (decision 3)', () => {
    assert.equal(answerProblem({ ...answer, answer: 'a'.repeat(ANSWER_MAX_LENGTH) }), null);
    assert.equal(answerProblem({ ...answer, answer: 'a'.repeat(ANSWER_MAX_LENGTH + 1) }),
      `answer must be at most ${ANSWER_MAX_LENGTH} characters`);
  });

  it('the answer names its request by requestId, and carries the key of that request (parent condition 2)', () => {
    assert.equal(answerProblem({ ...answer, requestId: '' }), 'requestId must be a non-empty string');
    assert.equal(answerProblem({ ...answer, key: undefined }), 'key must be a non-empty string');
  });
});
