import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { CODE_CALL_MAX_TURNS, CODE_WORK_MAX_ATTEMPTS, createEngine } from '../src/engine.js';
import { openEventRecord } from '../src/event-record.js';
import { WORK_AREA, checkToolCall, normalizePath, scopeFiles, workAreaProblem } from '../src/scope.js';
import * as index from '../src/index.js';
import { localEgress, storeEgress } from './egress-helper.js';

// U16 Scope (spec 7.4, 10.7 bullets 3 and 4). Pure checks first, then the engine's per-call path. The record is real; the ports
// are fakes. No network, no model call. Navigator session 771faa89ba2347cd9bcc5e2c44ac3484 decided the rules these tests pin.

const USER = { kind: 'user' };
const SYSTEM = { kind: 'system' };
const PROPOSE = { kind: 'role', role: 'propose' };
const cmd = (type, caseId, actor = USER, payload = {}) => ({ type, caseId, actor, payload });
const seed = (record, caseId, actor, type, payload = {}) => record.append({ caseId, actor, type, payload });
const countOf = (record, caseId, type) => record.byCase(caseId).filter((e) => e.type === type).length;
const scopeRows = (record, caseId) => record.byCase(caseId).filter((e) => e.type === 'evidence.scope').map((e) => e.payload);
const item = (id, files) => ({ id, objective: `do ${id}`, files, dependsOn: [], covers: [] });

function tmpDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'orch-scope-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

// ---- Pure checks (spec 7.4, 10.7 bullets 3 and 4; Navigator Q4 and Q6) ----

describe('U16 normalizePath (spec 10.7 bullet 3: repo-relative paths only)', () => {
  it('returns a repo-relative path with its . and empty segments removed', () => {
    assert.equal(normalizePath('a.js'), 'a.js');
    assert.equal(normalizePath('./src//a.js'), 'src/a.js');
    assert.equal(normalizePath('src/./b/'), 'src/b');
  });

  it('refuses a path that is not a repo-relative file path', () => {
    for (const bad of ['', '.', './', '/etc/x', 'C:/x', '../x', 'src/../x', 'a\\b', 42, undefined, null]) {
      assert.equal(normalizePath(bad), null, JSON.stringify(bad));
    }
  });
});

describe('U16 scopeFiles (Navigator Q1: fail closed)', () => {
  it('holds the normalized paths and drops an entry that does not normalize', () => {
    assert.deepEqual([...scopeFiles(['a.js', './b.js', '/bad', '../x', 5])].sort(), ['a.js', 'b.js']);
  });

  it('is empty when the value is not an array, so every call is out of scope', () => {
    assert.equal(scopeFiles(undefined).size, 0);
    assert.equal(scopeFiles('a.js').size, 0);
  });
});

describe('U16 checkToolCall (spec 7.4 and 10.7 bullet 3; Navigator Q6: exact match on arguments.path)', () => {
  const files = scopeFiles(['a.js', 'src/b.js']);

  it('allows a call whose normalized path is in the scope, whatever its tool name', () => {
    assert.deepEqual(checkToolCall({ tool: 'edit', arguments: { path: 'a.js' } }, files), { allowed: true, path: 'a.js', reason: null });
    assert.deepEqual(checkToolCall({ tool: 'anything', arguments: { path: './src/b.js' } }, files),
      { allowed: true, path: 'src/b.js', reason: null });
  });

  it('refuses a path outside the scope, by exact match and not by prefix', () => {
    assert.deepEqual(checkToolCall({ tool: 'edit', arguments: { path: 'x.js' } }, files),
      { allowed: false, path: 'x.js', reason: 'path is outside the scope' });
    assert.equal(checkToolCall({ tool: 'edit', arguments: { path: 'src' } }, files).reason, 'path is outside the scope');
    assert.equal(checkToolCall({ tool: 'edit', arguments: { path: 'a.js/x' } }, files).reason, 'path is outside the scope');
  });

  it('refuses a call with no path, with a path that is not a string, and with a path that escapes the repository', () => {
    assert.deepEqual(checkToolCall({ tool: 'run-tests', arguments: {} }, files), { allowed: false, path: null, reason: 'no path' });
    assert.deepEqual(checkToolCall({ tool: 'edit' }, files), { allowed: false, path: null, reason: 'no path' });
    assert.equal(checkToolCall({ tool: 'edit', arguments: { path: 5 } }, files).reason, 'path is not a string');
    assert.equal(checkToolCall({ tool: 'edit', arguments: { path: '../a.js' } }, files).reason, 'path is not a repo-relative path');
    assert.equal(checkToolCall({ tool: 'edit', arguments: { path: '/etc/x' } }, files).reason, 'path is not a repo-relative path');
  });

  it('refuses a malformed call, and an empty scope refuses every call', () => {
    assert.equal(checkToolCall({ arguments: { path: 'a.js' } }, files).reason, 'malformed call');
    assert.equal(checkToolCall(null, files).reason, 'malformed call');
    assert.equal(checkToolCall({ tool: 'edit', arguments: { path: 'a.js' } }, scopeFiles([])).allowed, false);
  });
});

describe('U16 work area (spec 10.7 bullet 4; Navigator Q4: frozen, network off, fail closed)', () => {
  it('the default descriptor is frozen with no network', () => {
    assert.equal(workAreaProblem(WORK_AREA), null);
    assert.equal(Object.isFrozen(WORK_AREA), true);
    assert.equal(WORK_AREA.network, false);
  });

  it('refuses a missing, malformed or network-on descriptor without an explicit opt-in', () => {
    for (const bad of [undefined, null, 'off', {}, { network: 'false' }, { network: true }, { network: true, networkOptIn: 'yes' }]) {
      assert.equal(typeof workAreaProblem(bad), 'string', JSON.stringify(bad));
    }
  });

  it('accepts network only with the explicit opt-in (the test seam form)', () => {
    assert.equal(workAreaProblem({ network: true, networkOptIn: true }), null);
  });
});

describe('U16 exports', () => {
  it('the scope checks are exported from the package index', () => {
    assert.equal(index.checkToolCall, checkToolCall);
    assert.equal(index.WORK_AREA, WORK_AREA);
    assert.equal(index.scopeFiles, scopeFiles);
  });
});

// ---- The engine's per-call path (spec 7.4 and 10.7 bullet 3; Navigator Q2, Q3, Q5, Q6, Q7) ----

// A parent change case with an approved plan, and a child task case for work item w1 that is in Implement. The child's scope is
// recorded by a structured command, so no fill runs. The code port's next() is scripted; run() is the single-call path of other states.
function harness(t, { plan = [item('w1', ['a.js'])], script = [{ call: { tool: 'edit', arguments: { path: 'a.js' } } }, { done: true, evidence: [] }],
  workArea, engineOptions = {} } = {}) {
  const record = openEventRecord(tmpDir(t));
  const log = { tool: [], next: [], run: [] };
  let cursor = 0;
  const ports = {
    propose: { fill: () => ({ kind: 'answer', body: { workItems: plan } }) },
    triage: { choose: ({ candidates }) => ({ model: 'fake', choice: candidates[0] }) },
    graph: { hasFile: () => true },
    ontology: { check: () => null },
    code: {
      run: ({ step }) => { log.run.push(step.target); return { done: false, evidence: [] }; },
      next: ({ last }) => { log.next.push(last); const reply = script[Math.min(cursor, script.length - 1)]; cursor += 1; return reply; },
    },
    tool: { call: (arg) => { log.tool.push(arg); return { ok: true, n: log.tool.length }; } },
  };
  const engine = createEngine({ ...storeEgress(record), record, ports, workArea, ...engineOptions });
  seed(record, 'c1', USER, 'change.created');
  seed(record, 'c1', USER, 'change.accepted');
  seed(record, 'c1', SYSTEM, 'evidence.slot_filled', { slot: 'requirements' });
  seed(record, 'c1', USER, 'change.requirements_approved');
  seed(record, 'c1', SYSTEM, 'evidence.plan', { workItems: plan });
  seed(record, 'c1', SYSTEM, 'evidence.slot_filled', { slot: 'plan' });
  seed(record, 'c1', USER, 'change.plan_approved');
  seed(record, 'k1', SYSTEM, 'task.created', { parentCaseId: 'c1', workItemId: 'w1' });
  return { record, engine, log };
}

describe('U16 per-call code work (spec 7.4; 10.7 bullet 3)', () => {
  it('an in-scope call is recorded as allowed, performed, and its result goes back to the code port on the next turn', (t) => {
    const { record, engine, log } = harness(t);
    engine.submit(cmd('task.scope_recorded', 'k1', PROPOSE));
    assert.deepEqual(log.tool, [{ caseId: 'k1', tool: 'edit', arguments: { path: 'a.js' } }]);
    assert.deepEqual(log.next[1], { ok: true, n: 1 });
    assert.deepEqual(scopeRows(record, 'k1')[0], { outOfScope: false, tool: 'edit', path: 'a.js', reason: null });
    assert.equal(countOf(record, 'k1', 'task.change_complete'), 1);
    assert.equal(engine.state('k1').state, 'SelfCheck');
  });

  it('the code port is called with next only in Implement: SelfCheck keeps the single run() call (Navigator Q7)', (t) => {
    const { engine, log } = harness(t);
    engine.submit(cmd('task.scope_recorded', 'k1', PROPOSE));
    assert.equal(log.next.length, 2, 'two Implement turns only');
    assert.ok(log.run.length >= 1, 'SelfCheck uses run()');
  });

  it('an out-of-scope call is refused before it runs: nothing is performed, evidence.scope is outOfScope true, and the case closes Escalated', (t) => {
    const { record, engine, log } = harness(t, { script: [{ call: { tool: 'edit', arguments: { path: 'x.js' } } }] });
    engine.submit(cmd('task.scope_recorded', 'k1', PROPOSE));
    assert.equal(log.tool.length, 0);
    assert.deepEqual(scopeRows(record, 'k1'), [{ outOfScope: true, tool: 'edit', path: 'x.js', reason: 'path is outside the scope' }]);
    assert.equal(countOf(record, 'k1', 'task.scope_violation'), 1);
    assert.equal(engine.state('k1').state, 'Closed');
    assert.equal(engine.state('k1').closure.reason, 'Escalated');
  });

  it('a call with no path, such as a test run, is refused and nothing runs (Navigator Q6 and Q7: no test-run exemption)', (t) => {
    const { record, engine, log } = harness(t, { script: [{ call: { tool: 'run-tests', arguments: {} } }] });
    engine.submit(cmd('task.scope_recorded', 'k1', PROPOSE));
    assert.equal(log.tool.length, 0);
    assert.deepEqual(scopeRows(record, 'k1'), [{ outOfScope: true, tool: 'run-tests', path: null, reason: 'no path' }]);
    assert.equal(engine.state('k1').closure.reason, 'Escalated');
  });

  it('a path that escapes the repository is refused and nothing runs', (t) => {
    const { record, engine, log } = harness(t, { script: [{ call: { tool: 'edit', arguments: { path: '../a.js' } } }] });
    engine.submit(cmd('task.scope_recorded', 'k1', PROPOSE));
    assert.equal(log.tool.length, 0);
    assert.equal(scopeRows(record, 'k1')[0].reason, 'path is not a repo-relative path');
  });

  it('the scope is pinned at the child\'s task.created: a later re-plan that adds a file does not widen it (Navigator challenge kipg3bceu)', (t) => {
    const { record, engine, log } = harness(t, { script: [{ call: { tool: 'edit', arguments: { path: 'b.js' } } }] });
    seed(record, 'c1', SYSTEM, 'evidence.plan', { workItems: [item('w1', ['a.js', 'b.js'])] });
    engine.submit(cmd('task.scope_recorded', 'k1', PROPOSE));
    assert.equal(log.tool.length, 0, 'b.js is not in the plan in force at release');
    assert.equal(scopeRows(record, 'k1')[0].outOfScope, true);
  });

  it('the scope is the work item of the plan in force at release: an allowed file in that plan is performed', (t) => {
    const { record, engine, log } = harness(t, { script: [{ call: { tool: 'edit', arguments: { path: 'a.js' } } }, { done: true, evidence: [] }] });
    seed(record, 'c1', SYSTEM, 'evidence.plan', { workItems: [item('w1', ['b.js'])] });
    engine.submit(cmd('task.scope_recorded', 'k1', PROPOSE));
    assert.equal(log.tool.length, 1, 'a.js is in the plan in force at release');
    assert.equal(scopeRows(record, 'k1')[0].outOfScope, false);
  });

  it('fails closed when the work item is not in the plan: every call is out of scope', (t) => {
    const { record, engine, log } = harness(t, { plan: [item('w2', ['a.js'])] });
    engine.submit(cmd('task.scope_recorded', 'k1', PROPOSE));
    assert.equal(log.tool.length, 0);
    assert.equal(scopeRows(record, 'k1')[0].reason, 'path is outside the scope');
  });

  it('a refused work area blocks code work before any record: no attempt, no port call (Navigator Q4 and Q5)', (t) => {
    const { record, engine, log } = harness(t, { workArea: { network: true } });
    const result = engine.submit(cmd('task.scope_recorded', 'k1', PROPOSE));
    assert.equal(result.outcome.status, 'blocked');
    assert.match(result.outcome.reason, /^work area refused: /);
    assert.equal(countOf(record, 'k1', 'evidence.attempt'), 0);
    assert.equal(countOf(record, 'k1', 'evidence.scope'), 0);
    assert.equal(log.next.length + log.run.length, 0);
  });

  it('a network descriptor with the explicit opt-in is accepted at the test seam (Navigator Q4)', (t) => {
    const { log, engine } = harness(t, { workArea: { network: true, networkOptIn: true } });
    engine.submit(cmd('task.scope_recorded', 'k1', PROPOSE));
    assert.equal(log.tool.length, 1);
  });

  // LIMIT (U16): a turn-cap block is not final by itself. Each evidence.scope write requeues the case, so the step is run again and
  // counts an attempt, until CODE_WORK_MAX_ATTEMPTS is reached. The run is bounded by CODE_WORK_MAX_ATTEMPTS * CODE_CALL_MAX_TURNS calls,
  // and the final outcome is the attempt cap's block.
  it('the turn cap stops a per-call step that never finishes: the step is retried through the attempt cap, so the calls are bounded (Navigator Q2)', (t) => {
    const { record, engine, log } = harness(t, { script: [{ call: { tool: 'edit', arguments: { path: 'a.js' } } }] });
    const result = engine.submit(cmd('task.scope_recorded', 'k1', PROPOSE));
    assert.deepEqual(result.outcome, { status: 'blocked', caseId: 'k1', reason: 'code work attempts exhausted: Implement' });
    assert.equal(log.tool.length, CODE_WORK_MAX_ATTEMPTS * CODE_CALL_MAX_TURNS);
    assert.equal(countOf(record, 'k1', 'evidence.attempt'), CODE_WORK_MAX_ATTEMPTS);
    assert.equal(countOf(record, 'k1', 'evidence.scope'), CODE_WORK_MAX_ATTEMPTS * CODE_CALL_MAX_TURNS);
  });

  it('a next reply that is neither a call nor done is refused with TypeError and no call runs', (t) => {
    const { engine, log } = harness(t, { script: [{}] });
    assert.throws(() => engine.submit(cmd('task.scope_recorded', 'k1', PROPOSE)), TypeError);
    assert.equal(log.tool.length, 0);
  });

  it('a next reply with done false and no call is refused with TypeError: the per-call protocol is a call, or done true', (t) => {
    const { engine, log } = harness(t, { script: [{ done: false, evidence: [] }] });
    assert.throws(() => engine.submit(cmd('task.scope_recorded', 'k1', PROPOSE)), TypeError);
    assert.equal(log.tool.length, 0);
  });

  // Review round 2: a class instance is refused as before, and a reply that cannot be copied is a TypeError, not a DataCloneError.
  it('a next reply that is a class instance is refused with TypeError, and an uncopyable reply is a TypeError with no call', (t) => {
    class Reply { constructor() { this.done = true; this.evidence = []; } }
    const instance = harness(t, { script: [new Reply()] });
    assert.throws(() => instance.engine.submit(cmd('task.scope_recorded', 'k1', PROPOSE)), TypeError);
    const uncopyable = harness(t, { script: [{ call: { tool: 'edit', arguments: { path: 'a.js', fn: () => 1 } } }] });
    assert.throws(() => uncopyable.engine.submit(cmd('task.scope_recorded', 'k1', PROPOSE)), TypeError);
    assert.equal(uncopyable.log.tool.length, 0);
  });

  // Review finding 1: a getter in the port's object must not show the check one path and the tool another.
  it('the check and the tool call read one copy: a getter that changes its value cannot send another path to the tool (review finding 1)', (t) => {
    let reads = 0;
    const args = {};
    Object.defineProperty(args, 'path', { enumerable: true, get() { reads += 1; return reads === 1 ? 'a.js' : '/etc/passwd'; } });
    const { record, engine, log } = harness(t, { script: [{ call: { tool: 'edit', arguments: args } }, { done: true, evidence: [] }] });
    engine.submit(cmd('task.scope_recorded', 'k1', PROPOSE));
    assert.equal(log.tool.length, 1);
    assert.equal(log.tool[0].arguments.path, 'a.js');
    assert.deepEqual(scopeRows(record, 'k1')[0], { outOfScope: false, tool: 'edit', path: 'a.js', reason: null });
  });

  // Review finding 2: the engine is the only writer of evidence.scope in the per-call path.
  it('the per-call path refuses evidence.scope from the port: the engine is the only writer of the scope record (review finding 2)', (t) => {
    const { record, engine, log } = harness(t, { script: [{ done: true, evidence: [{ type: 'evidence.scope', payload: { outOfScope: false } }] }] });
    assert.throws(() => engine.submit(cmd('task.scope_recorded', 'k1', PROPOSE)), TypeError);
    assert.equal(countOf(record, 'k1', 'evidence.scope'), 0);
    assert.equal(log.tool.length, 0);
  });
});
