import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { SessionCaseError, createEngine } from '../src/engine.js';
import { openEventRecord } from '../src/event-record.js';
import { CHILD_CLOSING_STATEMENT } from '../src/case-state.js';
import { storeEgress } from './egress-helper.js';

// U20 engine tests (spec 7.6 and 10.8; the Navigator rulings for U20). The record is real, in a temp directory. The ports are empty, so no
// model, network or clock call can be made. No existing assertion is changed: the blocked outcome keeps its shape (parent condition 6).

const USER = { kind: 'user' };
const SYSTEM = { kind: 'system' };
const ROLE = { kind: 'role', role: 'propose' };
const seed = (record, caseId, actor, type, payload = {}) => record.append({ caseId, actor, type, payload });
const cmd = (type, caseId, actor = USER, payload = {}) => ({ type, caseId, actor, payload });
const attachCmd = (sessionId, caseId, actor = USER) => ({ sessionId, caseId, actor });

function tmpDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'orch-engine-sessions-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

// An engine on a record in dir. The settings event of the test repository is written once, by storeEgress, as in the other engine tests.
function world(dir) {
  const record = openEventRecord(dir);
  const engine = createEngine({ ...storeEgress(record), record, ports: {} });
  return { record, engine };
}

// A change case in Plan with its requirements and plan filled, written as the events of its happy path (as engine-loop does).
function seedPlanned(record, caseId) {
  seed(record, caseId, USER, 'change.created');
  seed(record, caseId, USER, 'change.accepted');
  seed(record, caseId, SYSTEM, 'evidence.slot_filled', { slot: 'requirements' });
  seed(record, caseId, USER, 'change.requirements_approved');
  seed(record, caseId, SYSTEM, 'evidence.plan', { workItems: [{ id: 'w1', objective: 'first', files: [], dependsOn: [], covers: [] }] });
  seed(record, caseId, SYSTEM, 'evidence.slot_filled', { slot: 'plan' });
}

// A planned change case whose plan is approved and whose work item has an open child task case, written as events. No submit runs, so no
// port is called (the empty ports would throw at propose.fill). The child is open in Understand, which blocks the parent.
function seedBlocked(record, caseId, childId = 'child-1') {
  seedPlanned(record, caseId);
  seed(record, caseId, USER, 'change.plan_approved');
  seed(record, childId, SYSTEM, 'task.created', { parentCaseId: caseId, workItemId: 'w1' });
}

describe('U20 attach (spec 10.8 bullets 1 and 2; spec 7.6)', () => {
  it('attach binds the session, writes one session.attached on its own stream, and returns the summary and the next step', (t) => {
    const { record, engine } = world(tmpDir(t));
    seedPlanned(record, 'c1');
    const result = engine.attachSession(attachCmd('s1', 'c1'));
    assert.equal(result.ok, true);
    assert.equal(result.events.length, 1);
    assert.equal(result.events[0].type, 'session.attached');
    assert.equal(result.events[0].caseId, 'session:s1');
    assert.deepEqual(result.events[0].payload, { sessionId: 's1', caseId: 'c1' });
    assert.deepEqual(result.events[0].actor, { kind: 'user' });
    assert.equal(engine.sessionCase('s1'), 'c1');
    assert.equal(result.summary.caseId, 'c1');
    assert.equal(result.summary.kind, 'change');
    assert.equal(result.summary.state, 'Plan');
    assert.equal(result.summary.justification, null);
    assert.equal(result.nextStep.outcome, 'step');
    assert.equal(engine.steps('c1').some((s) => isDeepStrictEqual(s, result.nextStep.step)), true);
  });

  it('attach runs no step and changes no case: the case state and its events are the same before and after', (t) => {
    const { record, engine } = world(tmpDir(t));
    seedPlanned(record, 'c1');
    const stateBefore = engine.state('c1');
    const caseBefore = record.byCase('c1').length;
    const allBefore = record.all().length;
    const result = engine.attachSession(attachCmd('s1', 'c1'));
    assert.equal(result.ok, true);
    assert.deepEqual(engine.state('c1'), stateBefore);
    assert.equal(record.byCase('c1').length, caseBefore);
    assert.equal(record.all().length, allBefore + 1);
    assert.equal(record.byCase('session:s1').length, 1);
  });

  it('a second attach to a different change case is refused, and nothing is written', (t) => {
    const { record, engine } = world(tmpDir(t));
    seedPlanned(record, 'c1');
    seedPlanned(record, 'c2');
    assert.equal(engine.attachSession(attachCmd('s1', 'c1')).ok, true);
    const before = record.all().length;
    const refused = engine.attachSession(attachCmd('s1', 'c2'));
    assert.equal(refused.ok, false);
    assert.match(refused.reason, /detach it first/);
    assert.equal(record.all().length, before);
    assert.equal(engine.sessionCase('s1'), 'c1');
  });

  it('attaching again to the case it is already attached to is idempotent: no event is written', (t) => {
    const { record, engine } = world(tmpDir(t));
    seedPlanned(record, 'c1');
    engine.attachSession(attachCmd('s1', 'c1'));
    const before = record.all().length;
    const again = engine.attachSession(attachCmd('s1', 'c1'));
    assert.equal(again.ok, true);
    assert.deepEqual(again.events, []);
    assert.equal(record.all().length, before);
    assert.equal(record.byCase('session:s1').length, 1);
  });

  it('after a detach, the session may attach to another change case', (t) => {
    const { record, engine } = world(tmpDir(t));
    seedPlanned(record, 'c1');
    seedPlanned(record, 'c2');
    engine.attachSession(attachCmd('s1', 'c1'));
    const detach = engine.detachSession(attachCmd('s1', 'c1'));
    assert.equal(detach.ok, true);
    assert.equal(detach.events[0].type, 'session.detached');
    assert.equal(engine.sessionCase('s1'), null);
    assert.equal(engine.attachSession(attachCmd('s1', 'c2')).ok, true);
    assert.equal(engine.sessionCase('s1'), 'c2');
  });

  it('attach refuses an unknown case, a settings id, a session id and a malformed session id', (t) => {
    const { record, engine } = world(tmpDir(t));
    seedPlanned(record, 'c1');
    const before = record.all().length;
    assert.deepEqual(engine.attachSession(attachCmd('s1', 'nope')), { ok: false, reason: 'unknown case' });
    assert.match(engine.attachSession(attachCmd('s1', 'settings:test-repo')).reason, /change case only/);
    assert.match(engine.attachSession(attachCmd('s1', 'session:s2')).reason, /change case only/);
    assert.match(engine.attachSession(attachCmd('a:b', 'c1')).reason, /no colon/);
    assert.equal(record.all().length, before);
  });

  it('the actor must be the user, for attach and for a repeated attach, and nothing is written', (t) => {
    const { record, engine } = world(tmpDir(t));
    seedPlanned(record, 'c1');
    const before = record.all().length;
    assert.match(engine.attachSession(attachCmd('s1', 'c1', SYSTEM)).reason, /must be the user/);
    assert.match(engine.attachSession(attachCmd('s1', 'c1', ROLE)).reason, /must be the user/);
    assert.equal(engine.attachSession(attachCmd('s1', 'c1')).ok, true);
    const mid = record.all().length;
    assert.match(engine.attachSession(attachCmd('s1', 'c1', SYSTEM)).reason, /must be the user/);
    assert.equal(record.all().length, mid);
    assert.equal(mid, before + 1);
  });
});

describe('U20 detach (Navigator detach option A)', () => {
  it('detach with no binding is refused, and detach to another case than the bound one is refused; nothing is written', (t) => {
    const { record, engine } = world(tmpDir(t));
    seedPlanned(record, 'c1');
    const before = record.all().length;
    assert.match(engine.detachSession(attachCmd('s9', 'c1')).reason, /not attached to a case/);
    engine.attachSession(attachCmd('s1', 'c1'));
    const mid = record.all().length;
    assert.match(engine.detachSession(attachCmd('s1', 'c2')).reason, /attached to another case/);
    assert.equal(record.all().length, mid);
    assert.equal(mid, before + 1);
  });

  it('detach writes one session.detached with the user actor and touches no case stream', (t) => {
    const { record, engine } = world(tmpDir(t));
    seedPlanned(record, 'c1');
    engine.attachSession(attachCmd('s1', 'c1'));
    const caseBefore = record.byCase('c1').length;
    const detach = engine.detachSession(attachCmd('s1', 'c1'));
    assert.equal(detach.ok, true);
    assert.equal(detach.events.length, 1);
    assert.deepEqual(detach.events[0].actor, { kind: 'user' });
    assert.equal(record.byCase('c1').length, caseBefore);
    assert.equal(record.byCase('c1').some((e) => e.type.startsWith('session.')), false);
  });

  it('detach with a non-user actor is refused, and nothing is written', (t) => {
    const { record, engine } = world(tmpDir(t));
    seedPlanned(record, 'c1');
    engine.attachSession(attachCmd('s1', 'c1'));
    const before = record.all().length;
    assert.match(engine.detachSession(attachCmd('s1', 'c1', SYSTEM)).reason, /must be the user/);
    assert.match(engine.detachSession(attachCmd('s1', 'c1', ROLE)).reason, /must be the user/);
    assert.equal(record.all().length, before);
    assert.equal(engine.sessionCase('s1'), 'c1');
  });

  it('a session may bind a closed change case; its next step is none; it must detach explicitly', (t) => {
    const { record, engine } = world(tmpDir(t));
    seed(record, 'c3', USER, 'change.created');
    seed(record, 'c3', USER, 'change.rejected');
    const attach = engine.attachSession(attachCmd('s1', 'c3'));
    assert.equal(attach.ok, true);
    assert.equal(attach.summary.state, 'Closed');
    assert.deepEqual(attach.nextStep, { outcome: 'none' });
    assert.equal(engine.sessionCase('s1'), 'c3');
    assert.equal(engine.detachSession(attachCmd('s1', 'c3')).ok, true);
    assert.equal(engine.sessionCase('s1'), null);
  });
});

describe('U20 the session stream is not a case (spec 10.1 bullet 1; spec 12 items 1 and 2)', () => {
  it('a session stream takes no command, and has no state, facts, steps or resume', (t) => {
    const { record, engine } = world(tmpDir(t));
    seedPlanned(record, 'c1');
    engine.attachSession(attachCmd('s1', 'c1'));
    assert.deepEqual(engine.submit(cmd('change.plan_approved', 'session:s1')), {
      ok: false,
      reason: 'a session stream takes no command (U20)',
    });
    assert.throws(() => engine.state('session:s1'), SessionCaseError);
    assert.throws(() => engine.facts('session:s1'), SessionCaseError);
    assert.throws(() => engine.steps('session:s1'), SessionCaseError);
    assert.throws(() => engine.resume('session:s1'), SessionCaseError);
    assert.equal(engine.submit(cmd('session.attached', 'c1')).ok, false);
  });

  it('a session event is not in the case history, and the case state is the same after a detach', (t) => {
    const { record, engine } = world(tmpDir(t));
    seedPlanned(record, 'c1');
    const stateBefore = engine.state('c1');
    engine.attachSession(attachCmd('s1', 'c1'));
    engine.detachSession(attachCmd('s1', 'c1'));
    assert.equal(record.byCase('c1').some((e) => e.type.startsWith('session.')), false);
    assert.deepEqual(engine.state('c1'), stateBefore);
  });
});

describe('U20 changes since the last session (spec 7.6; parent condition 1)', () => {
  it('with no earlier session.detached, the changes say so explicitly and list every event of the case', (t) => {
    const { record, engine } = world(tmpDir(t));
    seedPlanned(record, 'c1');
    const result = engine.attachSession(attachCmd('s1', 'c1'));
    assert.equal(result.changes.bounded, false);
    assert.equal(result.changes.since, null);
    assert.equal(result.changes.events.length, record.byCase('c1').length);
    assert.equal(result.changes.events[0].type, 'change.created');
  });

  it('after a detach, the changes list only the case events written after that detach, by record index', (t) => {
    const { record, engine } = world(tmpDir(t));
    seedPlanned(record, 'c1');
    engine.attachSession(attachCmd('s1', 'c1'));
    engine.detachSession(attachCmd('s1', 'c1'));
    const detachIndex = record.all().findIndex((e) => e.type === 'session.detached');
    seed(record, 'c1', USER, 'change.plan_approved');
    const expected = record.all()
      .map((event, index) => ({ event, index }))
      .filter(({ event, index }) => event.caseId === 'c1' && index > detachIndex)
      .map(({ event, index }) => ({ recordIndex: index, seq: event.seq, type: event.type }));
    const result = engine.attachSession(attachCmd('s2', 'c1'));
    assert.equal(result.changes.bounded, true);
    assert.equal(result.changes.since, detachIndex);
    assert.ok(expected.length > 0);
    assert.deepEqual(
      result.changes.events.map(({ recordIndex, seq, type }) => ({ recordIndex, seq, type })),
      expected,
    );
  });
});

// A block as U23 writes it: the payload is exactly kind, reason and refs, and the kind is one of the closed set.
const BLOCK = { kind: 'slot_stop', reason: 'the slot stopped with no progress', refs: [] };

describe('U24 changes with child task cases (spec 7.6; parent conditions 1 to 3; the U23 block event)', () => {
  it('the cursor is the change case\'s: a child event before its last detach is not listed, and one after it is', (t) => {
    const { record, engine } = world(tmpDir(t));
    seedBlocked(record, 'c1', 'child-1');
    seed(record, 'child-1', SYSTEM, 'evidence.block', BLOCK);
    engine.attachSession(attachCmd('s1', 'c1'));
    engine.detachSession(attachCmd('s1', 'c1'));
    const detachIndex = record.all().findIndex((e) => e.type === 'session.detached');
    seed(record, 'child-1', SYSTEM, 'evidence.block', { ...BLOCK, reason: 'blocked again after the detach' });
    const afterIndex = record.all().length - 1;
    const result = engine.attachSession(attachCmd('s2', 'c1'));
    assert.equal(result.changes.bounded, true);
    assert.equal(result.changes.since, detachIndex);
    const childEvents = result.changes.events.filter((e) => e.caseId === 'child-1');
    assert.deepEqual(childEvents.map((e) => [e.recordIndex, e.type]), [[afterIndex, 'evidence.block']]);
  });

  it('a child block is listed under the child\'s caseId, with the same record index that the record holds', (t) => {
    const { record, engine } = world(tmpDir(t));
    seedBlocked(record, 'c1', 'child-1');
    seed(record, 'child-1', SYSTEM, 'evidence.block', BLOCK);
    const blockIndex = record.all().findIndex((e) => e.type === 'evidence.block');
    const result = engine.attachSession(attachCmd('s1', 'c1'));
    const entry = result.changes.events.find((e) => e.type === 'evidence.block');
    assert.deepEqual(entry, {
      caseId: 'child-1',
      recordIndex: blockIndex,
      seq: record.all()[blockIndex].seq,
      type: 'evidence.block',
      actor: { kind: 'system' },
    });
    assert.equal(engine.blockJustification('child-1').kind, BLOCK.kind);
  });

  it('two child task cases interleave by record index, each entry with its caseId, in exact record order', (t) => {
    const { record, engine } = world(tmpDir(t));
    seedPlanned(record, 'c1');
    seed(record, 'c1', USER, 'change.plan_approved');
    seed(record, 'child-a', SYSTEM, 'task.created', { parentCaseId: 'c1', workItemId: 'w1' });
    seed(record, 'child-b', SYSTEM, 'task.created', { parentCaseId: 'c1', workItemId: 'w2' });
    seed(record, 'child-b', SYSTEM, 'evidence.block', BLOCK);
    seed(record, 'child-a', SYSTEM, 'evidence.block', BLOCK);
    const result = engine.attachSession(attachCmd('s1', 'c1'));
    const inRecordOrder = record.all()
      .map((event, index) => ({ event, index }))
      .filter(({ event }) => ['c1', 'child-a', 'child-b'].includes(event.caseId))
      .map(({ event, index }) => [index, event.caseId, event.type]);
    assert.deepEqual(
      result.changes.events.map((e) => [e.recordIndex, e.caseId, e.type]),
      inRecordOrder,
    );
    const children = result.changes.events.filter((e) => e.caseId !== 'c1').map((e) => `${e.caseId}:${e.type}`);
    assert.deepEqual(children, [
      'child-a:task.created',
      'child-b:task.created',
      'child-b:evidence.block',
      'child-a:evidence.block',
    ]);
  });

  it('a session stream and a settings stream never enter the list, and no child is taken from either', (t) => {
    const { record, engine } = world(tmpDir(t));
    seedBlocked(record, 'c1', 'child-1');
    engine.attachSession(attachCmd('s1', 'c1'));
    engine.attachSession(attachCmd('s2', 'c1'));
    const result = engine.attachSession(attachCmd('s3', 'c1'));
    assert.ok(record.byCase('session:s1').length > 0);
    assert.ok(record.all().some((e) => e.caseId.startsWith('settings:')));
    assert.equal(result.changes.events.some((e) => /^(session|settings):/.test(e.caseId)), false);
    assert.deepEqual(result.summary.children.map((c) => c.caseId), ['child-1']);
    assert.ok(result.changes.events.some((e) => e.caseId === 'child-1'));
  });

  it('an unrelated change case and its child never appear in the list of this case', (t) => {
    const { record, engine } = world(tmpDir(t));
    seedBlocked(record, 'c1', 'child-1');
    seedBlocked(record, 'c2', 'child-2');
    seed(record, 'child-2', SYSTEM, 'evidence.block', BLOCK);
    const result = engine.attachSession(attachCmd('s1', 'c1'));
    assert.ok(result.changes.events.some((e) => e.caseId === 'child-1'));
    assert.equal(result.changes.events.some((e) => e.caseId === 'c2' || e.caseId === 'child-2'), false);
  });
});

describe('U20 block justification (spec 3 and 10.8 bullet 3; the blocked outcome keeps its shape)', () => {
  it('a case blocked by an open child: its justification names the child, through the query and the attach summary', (t) => {
    const { record, engine } = world(tmpDir(t));
    seedBlocked(record, 'c1', 'child-1');
    const expected = ['open child case: child-1', CHILD_CLOSING_STATEMENT];
    assert.deepEqual(engine.blockJustification('c1'), expected);
    assert.deepEqual(engine.attachSession(attachCmd('s1', 'c1')).summary.justification, expected);
    assert.equal(engine.attachSession(attachCmd('s1', 'c1')).summary.openChildren, 1);
  });

  it('the justification query writes nothing; an unknown case has none; a session stream is refused', (t) => {
    const { record, engine } = world(tmpDir(t));
    seedBlocked(record, 'c1');
    const before = record.all().length;
    engine.blockJustification('c1');
    engine.sessionCase('s9');
    assert.equal(engine.blockJustification('nope'), null);
    assert.equal(record.all().length, before);
    assert.throws(() => engine.blockJustification('session:s1'), SessionCaseError);
  });

  it('a case that is not blocked has no justification', (t) => {
    const { record, engine } = world(tmpDir(t));
    seedPlanned(record, 'c1');
    assert.equal(engine.blockJustification('c1'), null);
  });
});

describe('U20 restart (spec 10.1 bullet 2; spec 12 item 1)', () => {
  it('a fresh engine on the same store reads the same binding', (t) => {
    const dir = tmpDir(t);
    const first = world(dir);
    seedPlanned(first.record, 'c1');
    first.engine.attachSession(attachCmd('s1', 'c1'));
    const second = world(dir);
    assert.equal(second.engine.sessionCase('s1'), 'c1');
    assert.equal(second.engine.attachSession(attachCmd('s1', 'c1')).ok, true);
  });
});
