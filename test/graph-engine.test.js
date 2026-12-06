import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createEngine } from '../src/engine.js';
import { openEventRecord } from '../src/event-record.js';
import { answerStringsOf } from '../src/gauge.js';
import { localEgress, storeEgress } from './egress-helper.js';

// The code graph port in the engine (U12; spec 9.5, 9.6, 10.3 bullets 3, 15 and 17, 10.5 bullet 3), with fake ports only: a scripted
// propose role, a fake graph port, a fake tool port and a fake gauge. No model call and no network call. The helpers are copied from
// test/request-paths.test.js, which does not export them.

const USER = { kind: 'user' };
const item = (id, { files = [], dependsOn = [], covers = [] } = {}) => ({ id, objective: `do ${id}`, files, dependsOn, covers });
const answer = (body) => ({ kind: 'answer', body });
// Passes every plan code criterion (the graph has every file, and r1 is a requirement) and every plan gauge criterion (Yes).
const PASSING = answer({ workItems: [item('w1', { files: ['a.js'], covers: ['r1'] })] });
// A tool request for a plan criterion. Its unknown is the text the necessity gauge must find a quote in.
const toolReq = (over = {}) => ({
  kind: 'tool_request',
  tool: 'graph_locate',
  arguments: { query: 'page' },
  request_reason: { criterion_id: 'plan_verifiable', unknown: 'current tests' },
  ...over,
});
const question = (over = {}) => ({
  kind: 'ask_user',
  question: 'Which page is meant?',
  request_reason: { criterion_id: 'plan_verifiable', unknown: 'the page name' },
  ...over,
});
const yesFor = (body) => ({ verdict: 'Yes', reason: 'needed', quote: answerStringsOf(body)[0] });
// A graph port answer with items, and one with none.
const ANSWERED = Object.freeze({ status: 'answered', query: 'graph_locate', items: ['page.js'], values: {}, provenance: {} });
const EMPTY = Object.freeze({ status: 'answered', query: 'graph_locate', items: [], values: {}, provenance: {} });

function tmpDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'orch-graph-engine-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

// A query fake: it counts its calls and returns a fixed result. query is undefined when no graph query is configured.
function counting(result) {
  const calls = [];
  const query = (caseId, tool, args) => {
    calls.push({ caseId, tool, args });
    return result;
  };
  return { calls, query };
}

// A change case in Plan, with requirement r1 approved. The propose role replies in order; the last reply repeats.
function world(t, {
  replies,
  query,
  hasFile = () => true,
  toolResult = { hits: ['page.js'] },
  allowlist,
}) {
  const record = openEventRecord(tmpDir(t));
  const proposeArgs = [];
  const toolCalls = [];
  let seq = 0;
  const ports = {
    graph: query === undefined ? { hasFile } : { hasFile, query },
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
    models: { propose: 'fake-propose', gauge: 'fake-gauge' },
    // Yes for every criterion, including necessity, so gate 5 passes.
    gauge: { judge: ({ answer: body }) => ({ model: 'fake-gauge', verdict: yesFor(body) }) },
  };
  const engine = createEngine({
    ...storeEgress(record),
    record,
    ports,
    ...(allowlist === undefined ? {} : { readOnlyTools: allowlist }),
    newRequestId: () => `req-${++seq}`,
  });
  record.append({ caseId: 'c1', actor: USER, type: 'change.created', payload: {} });
  record.append({ caseId: 'c1', actor: USER, type: 'change.accepted', payload: {} });
  record.append({ caseId: 'c1', actor: { kind: 'system' }, type: 'evidence.slot_filled', payload: { slot: 'requirements', requirementIds: ['r1'] } });
  const fill = () => engine.submit({ type: 'change.requirements_approved', caseId: 'c1', actor: USER, payload: {} });
  return { record, fill, proposeArgs, toolCalls };
}

const requestsOf = (record) => record.byCase('c1').filter((e) => e.type === 'evidence.request').map((e) => e.payload);
const countOf = (record, type) => record.byCase('c1').filter((e) => e.type === type).length;
const necessityCalls = (record) => record.byCase('c1')
  .filter((e) => e.type === 'evidence.model_call' && e.payload.input?.criterionId === 'necessity');

describe('U12 graph port: a graph tool request the graph answers is known (spec 9.6 gate 4; U12)', () => {
  it('an answer with items makes the request known: the graph is asked once, gate 5 does not run, and no sent record is written', (t) => {
    const graph = counting(ANSWERED);
    const w = world(t, { replies: [toolReq(), PASSING], query: graph.query });
    w.fill();
    assert.equal(graph.calls.length, 1, 'gate 4 asks the graph once');
    assert.deepEqual(graph.calls[0], { caseId: 'c1', tool: 'graph_locate', args: { query: 'page' } });
    const [req] = requestsOf(w.record);
    assert.equal(req.outcome, 'known');
    assert.equal(req.gates.at(-1).result, 'known');
    assert.equal(req.gates.at(-1).detail, 'the code graph answers this request');
    assert.deepEqual(req.known, ANSWERED);
    assert.equal(requestsOf(w.record).some((r) => r.outcome === 'sent'), false, 'no sent record');
    assert.equal(necessityCalls(w.record).length, 0, 'gate 5 does not run for a known result');
    assert.equal(w.toolCalls.length, 0, 'the tool port is not used for a graph tool');
    assert.deepEqual(w.proposeArgs[1].context, [
      { kind: 'tool_result', tool: 'graph_locate', arguments: { query: 'page' }, result: ANSWERED },
    ], 'the known answer goes to the next propose call as data');
  });
});

describe('U12 graph port: a graph miss passes to gate 5 and the call is recorded (spec 9.6 gates 4 and 5; U12)', () => {
  it('an answer with no items passes gate 4, gate 5 says Yes, and the call is sent with the port answer stored as tool_result', (t) => {
    const graph = counting(EMPTY);
    const w = world(t, { replies: [toolReq(), PASSING], query: graph.query });
    w.fill();
    assert.equal(graph.calls.length, 2, 'the query runs at gate 4 and again on the sent path (the brief has no cache of a miss)');
    assert.equal(necessityCalls(w.record).length, 1, 'gate 5 runs once');
    const [req] = requestsOf(w.record);
    assert.equal(req.outcome, 'sent');
    assert.deepEqual(req.tool_result, EMPTY, 'the record stores the port answer');
    assert.deepEqual(req.gates.map((g) => [g.gate, g.result]), [[1, 'pass'], [2, 'pass'], [3, 'pass'], [4, 'pass'], [5, 'pass']]);
    assert.equal(req.gates[3].detail, 'the code graph has no answer for this request');
    assert.equal(w.toolCalls.length, 0, 'the tool port is not used for a graph tool');
    assert.deepEqual(w.proposeArgs[1].context, [
      { kind: 'tool_result', tool: 'graph_locate', arguments: { query: 'page' }, result: EMPTY },
    ]);
  });
});

describe('U12 graph port: a rejected query refuses at gate 4, with no gauge call (spec 9.6; U12 review finding 1)', () => {
  it('a graph answer of status rejected refuses the request at gate 4: no necessity call, and the request record ends at gate 4', (t) => {
    const graph = counting({ status: 'rejected', query: 'graph_locate', reason: 'the symbol argument is not an identifier' });
    const w = world(t, { replies: [toolReq(), PASSING], query: graph.query });
    w.fill();
    assert.equal(necessityCalls(w.record).length, 0, 'gate 5 makes no model call for a rejected request');
    const [req] = requestsOf(w.record);
    assert.equal(req.outcome, 'refused');
    assert.deepEqual(req.gates.map((g) => [g.gate, g.result]), [[1, 'pass'], [2, 'pass'], [3, 'pass'], [4, 'refuse']]);
    assert.equal(req.gates[3].detail, 'the code graph refuses the arguments of this request');
    assert.equal(w.toolCalls.length, 0, 'no tool call is made');
  });
});

describe('U12 graph port: no graph query (spec 10.3 bullet 17; U12)', () => {
  it('gate 4 is not_built, and a graph_locate call after gate 5 is blocked with no request record', (t) => {
    const w = world(t, { replies: [toolReq(), PASSING] });
    const before = w.record.byCase('c1').length;
    const result = w.fill();
    assert.equal(result.outcome.status, 'blocked');
    assert.equal(result.outcome.reason, 'graph port not configured: the tool needs the code graph (U12)');
    assert.equal(requestsOf(w.record).length, 0, 'no request record is written');
    assert.equal(w.toolCalls.length, 0, 'no call');
    // The command itself is recorded first; then the propose call's record (U18), then the gate 5 gauge call, which runs before the block.
    const added = w.record.byCase('c1').slice(before).map((e) => e.type);
    assert.deepEqual(added, ['change.requirements_approved', 'evidence.model_call', 'evidence.model_call', 'evidence.block']);
  });
});

describe('U12 graph port: malformed results throw TypeError (spec 10.3 bullet 17; limit (c))', () => {
  it('a result with an unknown status throws TypeError, and no request record is written', (t) => {
    const w = world(t, { replies: [toolReq(), PASSING], query: counting({ status: 'weird' }).query });
    assert.throws(() => w.fill(), (err) => err instanceof TypeError && /known status/.test(err.message));
    assert.equal(requestsOf(w.record).length, 0);
  });

  it('an answered result without an items array throws TypeError', (t) => {
    const w = world(t, { replies: [toolReq(), PASSING], query: counting({ status: 'answered', query: 'x' }).query });
    assert.throws(() => w.fill(), (err) => err instanceof TypeError && /answered without an items array/.test(err.message));
  });
});

describe('U12 graph port: ask_user has no graph rows yet (spec 10.3 bullet 15; U12 limit)', () => {
  it('a question with a graph port goes to the user: gate 4 passes on the miss, and the graph port is not queried', (t) => {
    const graph = counting(ANSWERED);
    const w = world(t, { replies: [question(), PASSING], query: graph.query });
    const result = w.fill();
    assert.equal(result.outcome.status, 'waiting');
    const [req] = requestsOf(w.record);
    assert.equal(req.outcome, 'waiting');
    assert.deepEqual(req.gates[3], { gate: 4, result: 'pass', detail: 'the code graph has no answer for this request' });
    assert.equal(graph.calls.length, 0, 'no criterion row, so the port is not asked (U12 limit)');
  });
});

describe('U12 graph port: plan_files_in_graph still uses hasFile (spec 10.3 bullet 3; U12)', () => {
  it('a file the graph has passes the file check, and a file it lacks is coached on the plan criterion', (t) => {
    const present = world(t, { replies: [PASSING], hasFile: () => true });
    present.fill();
    assert.equal(present.proposeArgs.length, 1, 'the plan passes its code criteria at once');
    assert.equal(countOf(present.record, 'evidence.slot_attempt'), 1, 'the passing answer is an attempt');
    const absent = world(t, { replies: [PASSING], hasFile: () => false });
    absent.fill();
    assert.equal(absent.proposeArgs[1].coach.criterionId, 'plan_files_in_graph');
  });
});

describe('U12 graph port: the allowlist is checked first (spec 10.3 bullet 17; U12)', () => {
  it('a tool that is not on the allowlist is refused at gate 1, and the graph port is not called', (t) => {
    const graph = counting(ANSWERED);
    const w = world(t, { replies: [toolReq({ tool: 'write_file' }), PASSING], query: graph.query });
    w.fill();
    assert.equal(graph.calls.length, 0, 'gate 1 stops before gate 4');
    const [req] = requestsOf(w.record);
    assert.equal(req.outcome, 'refused');
    assert.deepEqual(req.gates, [{ gate: 1, result: 'refuse', detail: 'the requested tool is not permitted in the propose role' }]);
    assert.equal(w.toolCalls.length, 0);
  });

  it('a non-graph tool on a custom allowlist still goes to the tool port, not to the graph call (behaviour unchanged for other tools)', (t) => {
    const graph = counting(EMPTY);
    const w = world(t, {
      replies: [toolReq({ tool: 'search_graph' }), PASSING],
      query: graph.query,
      allowlist: ['search_graph'],
    });
    w.fill();
    assert.equal(w.toolCalls.length, 1, 'the tool port is called once');
    assert.deepEqual(w.toolCalls[0], { caseId: 'c1', tool: 'search_graph', arguments: { query: 'page' } });
    assert.equal(graph.calls.length, 0, 'the graph is not asked for a non-graph tool, at gate 4 or on the sent path');
    const [req] = requestsOf(w.record);
    assert.equal(req.outcome, 'sent');
    assert.deepEqual(req.tool_result, { hits: ['page.js'] });
  });
});
