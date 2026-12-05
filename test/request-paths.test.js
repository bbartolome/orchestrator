import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createEngine } from '../src/engine.js';
import { openEventRecord } from '../src/event-record.js';
import { answerStringsOf } from '../src/gauge.js';
import { requestKey } from '../src/request-gates.js';
import { localEgress, storeEgress } from './egress-helper.js';

// The request paths of U9 (spec 9.4, 9.5, 9.6, 10.3 bullets 16 to 18), with fake ports only: a scripted propose role, a fake tool
// port and a fake gauge. No model call and no network call. The tool request path is at the top; the ask_user path is below it.

const USER = { kind: 'user' };
const item = (id, { files = [], dependsOn = [], covers = [] } = {}) => ({ id, objective: `do ${id}`, files, dependsOn, covers });
const answer = (body) => ({ kind: 'answer', body });
// Passes every plan code criterion (the graph has every file, and r1 is a requirement) and every plan gauge criterion (Yes, quoting
// the answer's first string).
const PASSING = answer({ workItems: [item('w1', { files: ['a.js'], covers: ['r1'] })] });
// A tool request for a plan criterion. Its unknown is the text the necessity gauge must find a quote in.
const toolReq = (over = {}) => ({
  kind: 'tool_request',
  tool: 'search_graph',
  arguments: { query: 'page' },
  request_reason: { criterion_id: 'plan_verifiable', unknown: 'current tests' },
  ...over,
});
const yesFor = (body) => ({ verdict: 'Yes', reason: 'needed', quote: answerStringsOf(body)[0] });

function tmpDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'orch-request-paths-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

// A change case in Plan, with requirement r1 approved. The propose role replies in order; the last reply repeats.
function world(t, {
  replies,
  allowlist = [],
  toolResult = { hits: ['page.js'] },
  necessity = yesFor,
  withGauge = true,
  newRequestId,
  hasFile = () => true,
}) {
  const record = openEventRecord(tmpDir(t));
  const proposeArgs = [];
  const toolCalls = [];
  const judgeCriteria = [];
  let seq = 0;
  const ports = {
    graph: { hasFile },
    ontology: { check: () => null },
    propose: {
      fill: (arg) => {
        proposeArgs.push(arg);
        return replies[Math.min(proposeArgs.length, replies.length) - 1];
      },
    },
    tool: {
      call: (arg) => {
        toolCalls.push(arg);
        return toolResult;
      },
    },
  };
  if (withGauge) {
    ports.models = { propose: 'fake-propose', gauge: 'fake-gauge' };
    ports.gauge = {
      judge: ({ criterion, answer: body }) => {
        judgeCriteria.push(criterion.id);
        const verdict = criterion.id === 'necessity' ? necessity(body) : yesFor(body);
        return { model: 'fake-gauge', verdict };
      },
    };
  }
  const engine = createEngine({
    ...storeEgress(record),
    record,
    ports,
    readOnlyTools: allowlist,
    newRequestId: newRequestId ?? (() => `req-${++seq}`),
  });
  record.append({ caseId: 'c1', actor: USER, type: 'change.created', payload: {} });
  record.append({ caseId: 'c1', actor: USER, type: 'change.accepted', payload: {} });
  record.append({ caseId: 'c1', actor: { kind: 'system' }, type: 'evidence.slot_filled', payload: { slot: 'requirements', requirementIds: ['r1'] } });
  const fill = () => engine.submit({ type: 'change.requirements_approved', caseId: 'c1', actor: USER, payload: {} });
  return { record, engine, fill, proposeArgs, toolCalls, judgeCriteria };
}

const requestsOf = (record) => record.byCase('c1').filter((e) => e.type === 'evidence.request').map((e) => e.payload);
const countOf = (record, type) => record.byCase('c1').filter((e) => e.type === type).length;
const necessityCalls = (record) => record.byCase('c1')
  .filter((e) => e.type === 'evidence.model_call' && e.payload.input?.criterionId === 'necessity');

describe('U9 tool request path: gate 1 and the coach (spec 9.6 gate 1, 10.3 bullets 17 and 18)', () => {
  it('with no read-only tool, a tool request is refused at gate 1, coached, and spends no slot attempt (spec 10.3 bullet 17; U9)', (t) => {
    const w = world(t, { replies: [toolReq(), PASSING] });
    const result = w.fill();
    assert.equal(result.ok, true);
    assert.equal(w.proposeArgs.length, 2, 'the refusal is coached, and the propose role is asked again');
    assert.equal(w.proposeArgs[1].coach.criterionId, 'plan_verifiable');
    assert.equal(
      w.proposeArgs[1].coach.text,
      'The request was not carried out: the requested tool is not permitted in the propose role. ' +
        'Continue with the known data, or give a better request reason.',
    );
    assert.equal(w.toolCalls.length, 0, 'no tool call');
    assert.equal(countOf(w.record, 'evidence.slot_attempt'), 1, 'only the passing answer is an attempt');
    const [req] = requestsOf(w.record);
    assert.equal(req.outcome, 'refused');
    assert.deepEqual(req.gates, [{ gate: 1, result: 'refuse', detail: 'the requested tool is not permitted in the propose role' }]);
  });

  it('a tool name the model sent is not echoed into the refusal coach or the gate detail (U9)', (t) => {
    const sent = 'zz_model_tool_name';
    const w = world(t, { replies: [toolReq({ tool: sent }), PASSING] });
    w.fill();
    assert.ok(!w.proposeArgs[1].coach.text.includes(sent), 'the coach text does not carry the model-supplied tool name');
    const [req] = requestsOf(w.record);
    assert.ok(!req.gates[0].detail.includes(sent), 'the gate 1 detail does not carry the model-supplied tool name');
    assert.equal(req.tool, sent, 'the tool name is kept in the record as the request, not in its text');
  });
});

describe('U9 tool request path: a necessary call, a known repeat and the gauge (spec 9.6, 10.3 bullets 16 and 18)', () => {
  it('a permitted, necessary tool request is called once; its result goes to the next propose call as data; the record holds every gate (U9)', (t) => {
    const w = world(t, { replies: [toolReq(), PASSING], allowlist: ['search_graph'] });
    const result = w.fill();
    assert.equal(result.ok, true);
    assert.deepEqual(w.toolCalls, [{ caseId: 'c1', tool: 'search_graph', arguments: { query: 'page' } }]);
    assert.deepEqual(w.proposeArgs[1].context, [
      { kind: 'tool_result', tool: 'search_graph', arguments: { query: 'page' }, result: { hits: ['page.js'] } },
    ]);
    assert.equal(w.proposeArgs[1].coach, undefined, 'a sent request is not a failure, so no coach');
    const [req] = requestsOf(w.record);
    assert.equal(req.requestId, 'req-1', 'the record id comes from the seam');
    assert.equal(req.outcome, 'sent');
    assert.deepEqual(req.tool_result, { hits: ['page.js'] });
    assert.deepEqual(req.gates.map((g) => [g.gate, g.result]), [[1, 'pass'], [2, 'pass'], [3, 'pass'], [4, 'not_built'], [5, 'pass']]);
    assert.equal(req.gates[3].detail, 'the code graph port is not configured');
  });

  it('the necessity call is a triage model call, recorded with the fixed criterion id; the request spends no slot attempt (spec 10.2 bullet 12)', (t) => {
    const w = world(t, { replies: [toolReq(), PASSING], allowlist: ['search_graph'] });
    w.fill();
    assert.equal(w.judgeCriteria.filter((id) => id === 'necessity').length, 1);
    const [call] = necessityCalls(w.record);
    assert.equal(call.payload.role, 'triage');
    assert.equal(call.payload.model, 'fake-gauge');
    assert.deepEqual(call.payload.result, { ok: true });
    assert.equal(countOf(w.record, 'evidence.slot_attempt'), 1, 'the request is not an attempt; only the passing answer is');
  });

  it('the same call repeated is known from the record: no second call, and gate 5 is not asked again (spec 9.6 gate 4)', (t) => {
    const w = world(t, { replies: [toolReq(), toolReq(), PASSING], allowlist: ['search_graph'] });
    w.fill();
    assert.equal(w.toolCalls.length, 1, 'the second request is known, so the tool is not called again');
    assert.equal(necessityCalls(w.record).length, 1, 'gate 5 runs only for the first request');
    const second = requestsOf(w.record)[1];
    assert.equal(second.outcome, 'known');
    assert.deepEqual(second.known, { hits: ['page.js'] });
    assert.equal(second.gates.at(-1).result, 'known');
    assert.deepEqual(w.proposeArgs[2].context[0].result, { hits: ['page.js'] }, 'the known result is given to the next propose call');
  });

  it('a gauge No on necessity refuses the request, with no call and the refusal coach that names the verdict (spec 10.3 bullets 7 and 16)', (t) => {
    const w = world(t, {
      replies: [toolReq(), PASSING],
      allowlist: ['search_graph'],
      necessity: () => ({ verdict: 'No', reason: 'the page name is not needed', quote: 'current tests' }),
    });
    w.fill();
    assert.equal(w.toolCalls.length, 0);
    const [req] = requestsOf(w.record);
    assert.equal(req.outcome, 'refused');
    assert.deepEqual(req.gates.at(-1), {
      gate: 5, result: 'refuse', detail: 'the unknown is not shown to be necessary (No): the page name is not needed',
    });
    assert.match(w.proposeArgs[1].coach.text, /the unknown is not shown to be necessary \(No\): the page name is not needed/);
  });

  it('a gauge Not sure on necessity also refuses: Not sure never passes (spec 10.3 bullet 7)', (t) => {
    const w = world(t, {
      replies: [toolReq(), PASSING],
      allowlist: ['search_graph'],
      necessity: () => ({ verdict: 'Not sure', reason: 'unclear' }),
    });
    w.fill();
    assert.equal(w.toolCalls.length, 0);
    assert.equal(requestsOf(w.record)[0].outcome, 'refused');
  });

  it('with no gauge port, a request that reaches gate 5 is blocked with no record and no call (U7 pattern)', (t) => {
    const w = world(t, { replies: [toolReq()], allowlist: ['search_graph'], withGauge: false });
    const result = w.fill();
    assert.equal(result.outcome.status, 'blocked');
    assert.equal(result.outcome.reason, 'gauge port not configured: necessity');
    assert.equal(w.toolCalls.length, 0);
    assert.equal(requestsOf(w.record).length, 0);
  });
});

describe('U9 tool request path: the request budget stops the slot (spec 10.3 bullet 11; U9)', () => {
  it('a refused request past the tool_requests budget stops the slot with its best attempt, and no more propose calls follow (U9)', (t) => {
    // The plan budget gives 2 tool requests. Each refusal is recorded. The third refused request is past the budget.
    const w = world(t, { replies: [toolReq(), toolReq(), toolReq(), PASSING] });
    const result = w.fill();
    assert.equal(w.proposeArgs.length, 3, 'no fourth propose call after the stop');
    assert.deepEqual(result.outcome, {
      status: 'blocked',
      caseId: 'c1',
      reason: 'slot requests exhausted: plan',
      slot: 'plan',
      bestAttempt: null,
      criteriaThatFailed: [],
    });
    assert.deepEqual(requestsOf(w.record).map((r) => r.outcome), ['refused', 'refused', 'refused']);
    assert.equal(countOf(w.record, 'evidence.slot_attempt'), 0);
  });

  it('a refused request inside the budget is coached and the loop goes on (U9)', (t) => {
    const w = world(t, { replies: [toolReq(), PASSING] });
    const result = w.fill();
    assert.equal(result.outcome.status, 'waiting', 'the passing answer after one refusal fills the slot');
    assert.equal(requestsOf(w.record)[0].outcome, 'refused');
    assert.equal(w.proposeArgs[1].coach.criterionId, 'plan_verifiable');
    assert.equal(
      w.proposeArgs[1].coach.text,
      'The request was not carried out: the requested tool is not permitted in the propose role. ' +
        'Continue with the known data, or give a better request reason.',
    );
  });
});

describe('U9 tool request path: ids (spec 10.3 bullet 18)', () => {
  it('a request id that is not a non-empty string is refused as a TypeError, as a case id is (U9)', (t) => {
    const w = world(t, { replies: [toolReq()], allowlist: ['search_graph'], newRequestId: () => '' });
    assert.throws(() => w.fill(), (err) => err instanceof TypeError && /newRequestId must return a non-empty string/.test(err.message));
  });
});

// The ask_user path (spec 9.5): a question is checked by the same gates, and then goes to the user with its request id.
const question = (over = {}) => ({
  kind: 'ask_user',
  question: 'Which page is meant?',
  request_reason: { criterion_id: 'plan_verifiable', unknown: 'the page name' },
  ...over,
});
const malformedQuestion = () => question({ question: 'Which page? And which tab?' });

describe('U9 ask_user path: the question goes to the user (spec 9.5, 10.3 bullets 14 and 15)', () => {
  it('a question with no known answer waits for the user: the fill returns the request id, one waiting record holds the question, and no slot attempt is spent (spec 9.5)', (t) => {
    const w = world(t, { replies: [question(), PASSING] });
    const result = w.fill();
    assert.equal(result.outcome.status, 'waiting');
    assert.equal(result.outcome.requestId, 'req-1');
    assert.equal(result.outcome.envelope.kind, 'ask_user');
    assert.equal(w.proposeArgs.length, 1, 'the propose role is not asked again until the user answers');
    assert.equal(w.engine.state('c1').state, 'Plan');
    const [req] = requestsOf(w.record);
    assert.equal(req.outcome, 'waiting');
    assert.equal(req.question, 'Which page is meant?');
    assert.deepEqual(req.gates.map((g) => [g.gate, g.result]), [[1, 'pass'], [2, 'pass'], [3, 'pass'], [4, 'not_built'], [5, 'pass']]);
    assert.equal(countOf(w.record, 'evidence.slot_attempt'), 0);
    assert.equal(w.toolCalls.length, 0);
  });

  it('a question the case file already answers is known: the answer goes to the next propose call as data, and the user is not asked (spec 9.5)', (t) => {
    const w = world(t, { replies: [question(), PASSING] });
    w.record.append({
      caseId: 'c1', actor: { kind: 'system' }, type: 'evidence.answer',
      payload: { requestId: 'earlier', key: requestKey(question()), answer: 'The page is /about.' },
    });
    const result = w.fill();
    assert.equal(w.proposeArgs.length, 2, 'the known answer lets the propose role go on');
    assert.deepEqual(w.proposeArgs[1].context, [
      { kind: 'answer', criterion_id: 'plan_verifiable', unknown: 'the page name', answer: 'The page is /about.' },
    ]);
    assert.equal(requestsOf(w.record)[0].outcome, 'known');
    assert.equal(requestsOf(w.record).length, 1, 'no waiting record: the user was not asked');
    // The fill goes on past the known answer to a filled plan, and the next wait is the approval (spec 10.4), not a question.
    assert.equal(countOf(w.record, 'evidence.plan'), 1);
    assert.equal(result.outcome.step.action, 'ask_approval');
  });

  it('a question that is not one question is refused at gate 2 and coached; past the question budget the slot stops (spec 10.3 bullet 11; U9)', (t) => {
    const w = world(t, { replies: [malformedQuestion(), malformedQuestion(), malformedQuestion(), PASSING] });
    const result = w.fill();
    assert.equal(w.proposeArgs.length, 3, 'no fourth propose call after the stop');
    assert.equal(result.outcome.reason, 'slot requests exhausted: plan');
    assert.deepEqual(requestsOf(w.record).map((r) => r.gates.at(-1).detail), [
      'the question is not one question',
      'the question is not one question',
      'the user_questions budget of 2 is used up',
    ]);
    assert.equal(w.proposeArgs[1].coach.text.startsWith('The request was not carried out: the question is not one question.'), true);
  });

  it('a question that reaches gate 5 with no gauge port is blocked with no record (U7 pattern)', (t) => {
    const w = world(t, { replies: [question()], withGauge: false });
    const result = w.fill();
    assert.equal(result.outcome.status, 'blocked');
    assert.equal(result.outcome.reason, 'gauge port not configured: necessity');
    assert.equal(requestsOf(w.record).length, 0);
  });

  it('a gauge No on necessity refuses a question, and the propose role is coached with the verdict (spec 10.3 bullet 16)', (t) => {
    const w = world(t, {
      replies: [question(), PASSING],
      necessity: () => ({ verdict: 'No', reason: 'the page name is already known', quote: 'the page name' }),
    });
    w.fill();
    const [req] = requestsOf(w.record);
    assert.equal(req.outcome, 'refused');
    assert.match(w.proposeArgs[1].coach.text, /the unknown is not shown to be necessary \(No\): the page name is already known/);
  });
});

// Known requests and the budget (parent ruling B; U9). A known request spends no budget. The first known hit on a request key is
// allowed; a second known hit on the same key in the same state entry is no progress, and the slot stops.
const answerTo = (w, requestId, text) => w.engine.submit({ type: 'answer', caseId: 'c1', actor: USER, payload: { requestId, answer: text } });
const otherQuestion = () => question({ question: 'Which tab is meant?', request_reason: { criterion_id: 'plan_verifiable', unknown: 'the tab' } });

describe('U9 known requests: no budget is spent (spec 10.3 bullet 11; parent ruling B)', () => {
  it('a known question spends no question budget, so the next new question is still asked', (t) => {
    const w = world(t, { replies: [question(), question(), otherQuestion(), PASSING] });
    w.fill();
    const result = answerTo(w, 'req-1', 'The page is /about.');
    assert.equal(result.ok, true);
    assert.equal(result.outcome.status, 'waiting');
    // The known repeat is a record too, so it takes req-2; the new question is req-3. Nothing was refused for the budget.
    assert.equal(result.outcome.requestId, 'req-3', 'the known repeat spent nothing, so the second question is asked');
    assert.deepEqual(requestsOf(w.record).map((r) => r.outcome), ['waiting', 'known', 'waiting']);
    assert.equal(w.proposeArgs.length, 3);
  });
});

describe('U9 known requests: the first known hit is allowed, the second stops the slot (parent ruling B)', () => {
  it('the first known hit on a question goes to the propose role; its second known hit stops the slot as no progress', (t) => {
    const w = world(t, { replies: [question(), question(), question(), PASSING] });
    w.fill();
    const result = answerTo(w, 'req-1', 'The page is /about.');
    assert.deepEqual(result.outcome, {
      status: 'blocked',
      caseId: 'c1',
      reason: 'slot no progress: plan',
      slot: 'plan',
      bestAttempt: null,
      criteriaThatFailed: [],
    });
    assert.deepEqual(requestsOf(w.record).map((r) => r.outcome), ['waiting', 'known', 'known']);
    assert.equal(w.proposeArgs.length, 3, 'the first known hit led to a third propose call; no fourth follows the stop');
    assert.equal(countOf(w.record, 'evidence.plan'), 0);
  });
});

describe('U9 request reason: a criterion outside the slot is refused at gate 3, not thrown (spec 10.3 bullet 14; U9)', () => {
  it('a question naming a criterion the slot does not have is refused at gate 3 and coached, and the fill goes on', (t) => {
    const outside = question({ request_reason: { criterion_id: 'no_such_criterion', unknown: 'the page name' } });
    const w = world(t, { replies: [outside, PASSING] });
    const result = w.fill();
    assert.equal(result.ok, true, 'the reply is read, not thrown');
    const [req] = requestsOf(w.record);
    assert.equal(req.outcome, 'refused');
    assert.deepEqual(req.gates.at(-1), { gate: 3, result: 'refuse', detail: 'the request reason does not name a criterion of this slot' });
    assert.equal(w.proposeArgs[1].coach.criterionId, null, 'a criterion that is not this slot\'s is not named in the coach');
    assert.equal(
      w.proposeArgs[1].coach.text,
      'The request was not carried out: the request reason does not name a criterion of this slot. ' +
        'Continue with the known data, or give a better request reason.',
    );
    assert.ok(!w.proposeArgs[1].coach.text.includes('no_such_criterion'), 'the model-supplied id is not echoed into the coach');
    assert.equal(countOf(w.record, 'evidence.plan'), 1, 'the next answer fills the plan');
  });
});

// The two coaches (spec 10.3 bullet 9; parent ruling C). A plan answer naming a file the graph does not hold fails its code criterion,
// so that attempt is coached. The attempt coach must survive a request that is sent, and a refusal is shown first.
const missingFile = () => answer({ workItems: [item('w1', { files: ['missing.js'], covers: ['r1'] })] });
const hasAllFiles = (p) => p !== 'missing.js';

describe('U9 coaches: the attempt coach of a failed answer survives a request (spec 10.3 bullet 9; parent ruling C)', () => {
  it('a sent request does not drop the coach of an earlier failed attempt: the next propose call still has it', (t) => {
    const w = world(t, { replies: [missingFile(), toolReq(), PASSING], allowlist: ['search_graph'], hasFile: hasAllFiles });
    const result = w.fill();
    assert.equal(result.ok, true);
    assert.ok(w.proposeArgs[1].coach, 'the failed attempt is coached');
    assert.equal(w.toolCalls.length, 1, 'the request was sent');
    assert.deepEqual(w.proposeArgs[2].coach, w.proposeArgs[1].coach, 'the sent request keeps the attempt coach');
  });

  it('a refusal is shown first; a sent request then clears the refusal, and the attempt coach comes back', (t) => {
    const w = world(t, {
      replies: [missingFile(), toolReq({ tool: 'write_file' }), toolReq(), PASSING],
      allowlist: ['search_graph'],
      hasFile: hasAllFiles,
    });
    w.fill();
    assert.match(w.proposeArgs[2].coach.text, /^The request was not carried out: the requested tool is not permitted in the propose role/);
    assert.deepEqual(w.proposeArgs[3].coach, w.proposeArgs[1].coach, 'the sent request cleared the refusal, and the attempt coach is back');
    assert.deepEqual(w.toolCalls, [{ caseId: 'c1', tool: 'search_graph', arguments: { query: 'page' } }]);
  });
});

// The pinned limits (U9; engine header limits (f) and (g)). Each test fixes a behaviour that the header records as a limit.
describe('U9 limits (f) and (g): pinned behaviour', () => {
  it('limit (f): a waiting question drops the attempt coach, as a restart does: the Answer starts a fill with no coach', (t) => {
    const w = world(t, { replies: [missingFile(), question(), PASSING], hasFile: hasAllFiles });
    w.fill();
    assert.ok(w.proposeArgs[1].coach, 'the failed attempt is coached on the next call, which asks a question');
    const result = answerTo(w, 'req-1', 'The page is /about.');
    assert.equal(result.ok, true);
    assert.equal(w.proposeArgs[2].coach, undefined, 'the Answer starts a fill with no attempt coach');
  });

  it('limit (g): a known repeat past a used-up budget is refused at gate 2, and the slot stops', (t) => {
    const w = world(t, { replies: [question(), otherQuestion(), question(), PASSING] });
    w.fill(); // Q1 waits: req-1, 1 of 2
    answerTo(w, 'req-1', 'The page is /about.'); // Q2 waits: req-2, 2 of 2
    const result = answerTo(w, 'req-2', 'The tab is 2.'); // Q1 again: known at gate 4, but gate 2 runs first
    assert.deepEqual(result.outcome, {
      status: 'blocked',
      caseId: 'c1',
      reason: 'slot requests exhausted: plan',
      slot: 'plan',
      bestAttempt: null,
      criteriaThatFailed: [],
    });
    const last = requestsOf(w.record).at(-1);
    assert.equal(last.outcome, 'refused');
    assert.deepEqual(last.gates.at(-1), { gate: 2, result: 'refuse', detail: 'the user_questions budget of 2 is used up' });
  });
});

describe('U9 a waiting question is not asked twice (spec 9.5; parent ruling 3)', () => {
  it('a re-run of the case while the question waits returns the same request id, with no second record and no second spend', (t) => {
    const w = world(t, { replies: [question(), question(), PASSING] });
    w.fill();
    // Closing a child task queues its parent, so the Plan fill runs again while req-1 still waits for the user.
    w.record.append({ caseId: 't1', actor: { kind: 'system' }, type: 'task.created', payload: { parentCaseId: 'c1', workItemId: 'w1' } });
    const closed = w.engine.submit({ type: 'task.abandoned', caseId: 't1', actor: { kind: 'system' }, payload: {} });
    assert.equal(closed.ok, true);
    assert.equal(w.proposeArgs.length, 2, 'the fill ran again, so the propose role was asked again');
    assert.deepEqual(requestsOf(w.record).map((r) => [r.requestId, r.outcome]), [['req-1', 'waiting']], 'no second record for the same question');
    const answered = w.engine.submit({ type: 'answer', caseId: 'c1', actor: USER, payload: { requestId: 'req-1', answer: 'The page is /about.' } });
    assert.equal(answered.ok, true, 'the question that was asked is the one the user answers');
  });
});
