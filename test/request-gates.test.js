import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { ANSWER_MAX_LENGTH, evidenceProblem } from '../src/engine.js';
import { READ_ONLY_TOOLS, canonicalJson, requestKey, runGates } from '../src/request-gates.js';
import { NECESSITY_CRITERION, REQUEST_REFUSED_COACH, SLOT_DEFINITIONS } from '../src/slot-contracts.js';
import { fillCoachText } from '../src/code-criteria.js';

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

// The request gates as a pure module (spec 9.6 gates 1 to 4, spec 10.3 bullets 14 to 17; U9). Gate 5 is the engine's, and is
// tested in test/request-paths.test.js with a fake gauge.
describe('U9 request gates: the pure module (spec 9.6, 10.3 bullets 14 to 17; U9)', () => {
  const slotDef = {
    criteria: [{ id: 'plan_verifiable' }, { id: 'plan_single_purpose' }],
    budget: { tool_requests: 2, user_questions: 2 },
  };
  const question = (over = {}) => ({
    kind: 'ask_user',
    question: 'Which page is meant?',
    request_reason: { criterion_id: 'plan_verifiable', unknown: 'the page name' },
    ...over,
  });
  const toolCall = (over = {}) => ({
    kind: 'tool_request',
    tool: 'search_graph',
    arguments: { query: 'page' },
    request_reason: { criterion_id: 'plan_verifiable', unknown: 'current tests' },
    ...over,
  });
  // A case file of { event, index } entries, as the engine's view holds them.
  const caseFile = (...events) => ({ evidence: events.map((event, index) => ({ event, index })) });
  const ev = (type, payload) => ({ type, payload });
  const run = (request, over = {}) => runGates({ request, slotDef, view: caseFile(), used: 0, allowlist: ['search_graph'], ...over });

  it('a question key is its criterion and its unknown, not its text (decision 4)', () => {
    assert.equal(requestKey(question({ question: 'A?' })), requestKey(question({ question: 'B?' })));
    assert.notEqual(requestKey(question()), requestKey(question({ request_reason: { criterion_id: 'plan_verifiable', unknown: 'x' } })));
  });

  it('a tool key is the tool and its arguments exactly, with sorted keys, and never the slot (decision 4)', () => {
    assert.equal(requestKey(toolCall({ arguments: { b: 1, a: 2 } })), requestKey(toolCall({ arguments: { a: 2, b: 1 } })));
    assert.notEqual(requestKey(toolCall({ arguments: { query: 'page' } })), requestKey(toolCall({ arguments: { query: 'Page' } })));
    assert.notEqual(requestKey(toolCall()), requestKey(toolCall({ tool: 'read_file' })));
  });

  it('a question and a tool request never share a key (decision 4)', () => {
    assert.match(requestKey(question()), /^\["ask_user"/);
    assert.match(requestKey(toolCall()), /^\["tool_request"/);
  });

  it('canonicalJson sorts nested object keys, keeps array order and skips undefined object values', () => {
    assert.equal(canonicalJson({ z: [{ b: 1, a: 2 }], a: undefined, m: 'x' }), '{"m":"x","z":[{"a":2,"b":1}]}');
    assert.equal(canonicalJson([3, 1]), '[3,1]');
  });

  it('gate 1: an empty allowlist refuses every tool request; a read-only tool on the allowlist passes (spec 10.3 bullet 17)', () => {
    const refusedByEmpty = run(toolCall(), { allowlist: [] });
    assert.equal(refusedByEmpty.outcome, 'refused');
    assert.deepEqual(refusedByEmpty.gates.map((g) => [g.gate, g.result]), [[1, 'refuse']]);
    assert.equal(run(toolCall()).gates[0].result, 'pass');
    assert.equal(run(question(), { allowlist: [] }).gates[0].result, 'pass');
  });

  it('gate 2: a slot budget used up refuses; a request that counts below the limit passes (spec 10.3 bullet 11)', () => {
    const full = run(toolCall(), { used: 2 });
    assert.equal(full.outcome, 'refused');
    assert.deepEqual(full.gates.at(-1), { gate: 2, result: 'refuse', detail: 'the tool_requests budget of 2 is used up' });
    assert.equal(run(toolCall(), { used: 1 }).outcome, 'proceed');
    assert.equal(run(question(), { used: 2 }).gates.at(-1).detail, 'the user_questions budget of 2 is used up');
  });

  it('gate 2: a question must be one question: one line and at most one question mark', () => {
    assert.equal(run(question({ question: 'Which page? And which tab?' })).gates.at(-1).detail, 'the question is not one question');
    assert.equal(run(question({ question: 'A?\nB?' })).gates.at(-1).detail, 'the question is not one question');
    assert.equal(run(question({ question: 'Which page is meant?' })).outcome, 'proceed');
  });

  it('gate 3: the named criterion must belong to the slot; another one refuses (spec 10.3 bullet 14)', () => {
    const other = toolCall({ request_reason: { criterion_id: 'plan_nowhere', unknown: 'x' } });
    const refused = run(other);
    assert.equal(refused.outcome, 'refused');
    assert.deepEqual(refused.gates.at(-1), { gate: 3, result: 'refuse', detail: 'the request reason does not name a criterion of this slot' });
    assert.ok(!refused.gates.at(-1).detail.includes('plan_nowhere'), 'the model-supplied id is not echoed into the detail');
    assert.equal(run(toolCall()).gates[2].result, 'pass');
  });

  it('gate 4: a known answer in the case file is the known result, and no call is made (spec 9.5)', () => {
    const answered = caseFile(ev('evidence.answer', { requestId: 'r0', key: requestKey(question()), answer: 'The page is /about.' }));
    const out = run(question(), { view: answered });
    assert.equal(out.outcome, 'known');
    assert.equal(out.known, 'The page is /about.');
    assert.deepEqual(out.gates.map((g) => g.gate), [1, 2, 3, 4]);
    assert.equal(out.gates.at(-1).result, 'known');
  });

  it('gate 4: a known tool result is the stored result of a sent request with the same key; a refused one is not (spec 9.6 gate 4)', () => {
    const sentBefore = caseFile(ev('evidence.request', {
      key: requestKey(toolCall()), outcome: 'sent', tool_result: { hits: [] },
    }));
    const out = run(toolCall(), { view: sentBefore });
    assert.equal(out.outcome, 'known');
    assert.deepEqual(out.known, { hits: [] });
    const refusedBefore = caseFile(ev('evidence.request', { key: requestKey(toolCall()), outcome: 'refused' }));
    assert.equal(run(toolCall(), { view: refusedBefore }).outcome, 'proceed');
  });

  it('gate 4: a waiting or refused request is never known; with no graph port the graph gate is recorded as not built (U12)', () => {
    const waitingBefore = caseFile(ev('evidence.request', { key: requestKey(question()), outcome: 'waiting' }));
    const out = run(question(), { view: waitingBefore });
    assert.equal(out.outcome, 'proceed');
    assert.deepEqual(out.gates.at(-1), {
      gate: 4, result: 'not_built', detail: 'the code graph port is not configured',
    });
  });

  it('gate 4 reads the whole case file: an answer from any earlier state is still found (spec 3 case file; U9)', () => {
    const early = caseFile(
      ev('evidence.answer', { requestId: 'r0', key: requestKey(question()), answer: 'earlier' }),
      ev('evidence.slot_attempt', { slot: 'plan' }),
    );
    assert.equal(run(question(), { view: early }).known, 'earlier');
  });

  it('the read-only allowlist is exactly the six graph tools, frozen (spec 9.7, 10.3 bullet 17, 10.5 bullet 3; U12)', () => {
    assert.equal(Object.isFrozen(READ_ONLY_TOOLS), true);
    assert.deepEqual([...READ_ONLY_TOOLS], [
      'graph_locate', 'graph_impact', 'graph_verify', 'graph_precedent', 'graph_constraint', 'graph_risk',
    ]);
  });

  it('gate 4 graph half: with no graph query the gate is not_built for a tool request, and gate 5 is still to run (U12)', () => {
    const out = run(toolCall());
    assert.equal(out.outcome, 'proceed');
    assert.deepEqual(out.gates.at(-1), { gate: 4, result: 'not_built', detail: 'the code graph port is not configured' });
  });

  it('gate 4 graph half: an answered result with items is known, and the result is the known value (spec 9.6 gate 4; U12)', () => {
    const answer = { status: 'answered', query: 'graph_locate', items: ['x'], values: {}, provenance: {} };
    const seen = [];
    const out = run(toolCall(), { graphQuery: (req) => { seen.push(req); return answer; } });
    assert.equal(out.outcome, 'known');
    assert.equal(out.known, answer);
    assert.deepEqual(out.gates.at(-1), { gate: 4, result: 'known', detail: 'the code graph answers this request' });
    assert.deepEqual(seen, [toolCall()], 'the graph query gets the request');
  });

  it('gate 4 graph half: an answer with no items is a miss, so gate 5 runs and the outcome is proceed (U12)', () => {
    const out = run(toolCall(), {
      graphQuery: () => ({ status: 'answered', query: 'graph_locate', items: [], values: {}, provenance: {} }),
    });
    assert.equal(out.outcome, 'proceed');
    assert.deepEqual(out.gates.at(-1), { gate: 4, result: 'pass', detail: 'the code graph has no answer for this request' });
  });

  it('gate 4 graph half: a typed not_built is a pass, and its reason is never echoed into the detail (spec 10.3 bullet 15; U12)', () => {
    const reason = 'no graph row names this criterion';
    const out = run(question(), {
      graphQuery: () => ({ status: 'not_built', query: 'Precedent', reason }),
    });
    assert.equal(out.outcome, 'proceed');
    assert.deepEqual(out.gates.at(-1), { gate: 4, result: 'pass', detail: 'the code graph has no answer for this request' });
    assert.ok(!out.gates.at(-1).detail.includes(reason), 'the port reason is not in the detail');
  });

  it('gate 4 graph half: a case-file answer is known before the graph is asked, so the graph query is not called (spec 9.5)', () => {
    let calls = 0;
    const answered = caseFile(ev('evidence.answer', { requestId: 'r0', key: requestKey(question()), answer: 'The page is /about.' }));
    const out = run(question(), { view: answered, graphQuery: () => { calls += 1; return { status: 'rejected', query: 'x', reason: 'y' }; } });
    assert.equal(out.outcome, 'known');
    assert.equal(calls, 0);
  });

  it('gate 4 graph tools: a stored sent result of a graph tool is never known; the live graph is asked (batch 4, option B; U12)', () => {
    const graphCall = toolCall({ tool: 'graph_locate', arguments: { symbol: 'alpha' } });
    const stored = caseFile(ev('evidence.request', {
      key: requestKey(graphCall), outcome: 'sent', tool_result: { status: 'answered', items: [{ file: 'src/a.js', symbol: 'alpha' }] },
    }));
    const empty = { status: 'answered', query: 'graph_locate', items: [], values: {}, provenance: {} };
    const out = runGates({ request: graphCall, slotDef, view: stored, used: 0, allowlist: READ_ONLY_TOOLS, graphQuery: () => empty });
    assert.equal(out.outcome, 'proceed', 'a stored graph result does not make the repeat known');
    assert.deepEqual(out.gates.at(-1), { gate: 4, result: 'pass', detail: 'the code graph has no answer for this request' });
    const live = { status: 'answered', query: 'graph_locate', items: [{ file: 'src/b.js', symbol: 'alpha' }], values: {}, provenance: {} };
    const hit = runGates({ request: graphCall, slotDef, view: stored, used: 0, allowlist: READ_ONLY_TOOLS, graphQuery: () => live });
    assert.equal(hit.outcome, 'known');
    assert.equal(hit.known, live, 'the known value is the live answer, not the stored one');
  });

  it('gate 4 graph half: a rejected graph answer refuses at gate 4, so gate 5 (a model call) never runs (spec 9.6: code decides permission; U12)', () => {
    const graphCall = toolCall({ tool: 'graph_locate', arguments: { symbol: 'a-b' } });
    const rejected = { status: 'rejected', query: 'graph_locate', reason: 'the symbol argument is not an identifier' };
    const out = runGates({ request: graphCall, slotDef, view: caseFile(), used: 0, allowlist: READ_ONLY_TOOLS, graphQuery: () => rejected });
    assert.equal(out.outcome, 'refused');
    assert.equal(out.gates.length, 4, 'gate 5 is not in the run');
    assert.deepEqual(out.gates.at(-1), { gate: 4, result: 'refuse', detail: 'the code graph refuses the arguments of this request' });
    assert.equal(out.gates.some((g) => g.gate === 5), false);
  });

  it('a stopped run gives only the gates it ran, and a proceed run gives gates 1 to 4 for gate 5 to follow', () => {
    assert.deepEqual(run(toolCall(), { allowlist: [] }).gates.map((g) => g.gate), [1]);
    const proceed = run(question());
    assert.equal(proceed.outcome, 'proceed');
    assert.deepEqual(proceed.gates.map((g) => g.gate), [1, 2, 3, 4]);
  });

  it('the gate list of a run is a valid request record (decisions 1 to 4; the record validator accepts it)', () => {
    const base = { requestId: 'req-9', slot: 'plan', reason: toolCall().request_reason };
    const refused = run(toolCall(), { allowlist: [] });
    assert.equal(evidenceProblem('evidence.request', {
      ...base, kind: 'tool_request', tool: 'search_graph', args: { query: 'page' }, key: refused.key,
      gates: refused.gates, outcome: 'refused',
    }), null);
    const known = run(question(), {
      view: caseFile(ev('evidence.answer', { requestId: 'r0', key: requestKey(question()), answer: 'a' })),
    });
    assert.equal(evidenceProblem('evidence.request', {
      ...base, kind: 'ask_user', question: 'Which page is meant?', reason: question().request_reason,
      key: known.key, gates: known.gates, outcome: 'known', known: known.known,
    }), null);
  });
});

// The fixed texts of the request paths (U9; spec 10.3 bullet 8 and bullet 19: the coach texts and criteria are data).
describe('U9 request texts: the refusal coach and the necessity criterion (spec 9.6, 10.3 bullets 8 and 16; U9)', () => {
  it('the refusal coach is fixed, frozen, with one placeholder, and fills with the gate reason', () => {
    assert.equal(Object.isFrozen(REQUEST_REFUSED_COACH), true);
    assert.deepEqual(REQUEST_REFUSED_COACH.placeholders, ['reason']);
    assert.equal(
      fillCoachText(REQUEST_REFUSED_COACH, { reason: 'the tool_requests budget of 2 is used up' }),
      'The request was not carried out: the tool_requests budget of 2 is used up. ' +
        'Continue with the known data, or give a better request reason.',
    );
  });

  it('the necessity criterion is a gauge criterion that is not one of any slot criteria (decision 1)', () => {
    assert.equal(Object.isFrozen(NECESSITY_CRITERION), true);
    assert.equal(NECESSITY_CRITERION.kind, 'gauge');
    assert.equal(NECESSITY_CRITERION.id, 'necessity');
    for (const slot of Object.values(SLOT_DEFINITIONS.slots)) {
      assert.equal(slot.criteria.some((c) => c.id === NECESSITY_CRITERION.id), false);
    }
  });
});
