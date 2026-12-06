import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createEngine } from '../src/engine.js';
import { openEventRecord } from '../src/event-record.js';
import { storeEgress } from './egress-helper.js';

// U25a Part A (spec 10.6 bullet 10, line 891): the engine's fact blockerOpen is computed by the closed check noBlockerOpen
// (src/closed-checks.js). Each value is checked against an inline copy of the fold the engine used before the wiring. The blocker events
// are seeded into the real record: no engine command writes evidence.blocker, and the engine writes evidence only itself. The ports are
// empty, and the engine makes no model or network call on these paths. record.append stamps a time, but no assertion depends on it.

const USER = { kind: 'user' };
const SYSTEM = { kind: 'system' };
const seed = (record, caseId, actor, type, payload = {}) => record.append({ caseId, actor, type, payload });
const cmd = (type, caseId, actor = USER, payload = {}) => ({ type, caseId, actor, payload });

function tmpDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'orch-engine-closed-checks-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

// An engine on a record in dir. The settings event of the test repository is written once, by storeEgress.
function world(dir) {
  const record = openEventRecord(dir);
  const engine = createEngine({ ...storeEgress(record), record, ports: {} });
  return { record, engine };
}

// The old fold, copied from src/engine.js before the wiring (blockerOpen). One set of findingIds: evidence.blocker adds the id,
// evidence.blocker_cleared removes it, in record order. The value is true while the set is not empty.
function oldBlockerOpen(events) {
  const open = new Set();
  for (const event of events) {
    if (event.type === 'evidence.blocker') open.add(event.payload.findingId);
    else if (event.type === 'evidence.blocker_cleared') open.delete(event.payload.findingId);
  }
  return open.size > 0;
}

const BLOCK = (findingId) => ['evidence.blocker', findingId];
const CLEAR = (findingId) => ['evidence.blocker_cleared', findingId];

// The shapes of blocker events in one change case, in record order, each with the value the old fold gives.
const SHAPES = [
  { name: 'no blocker events', steps: [], open: false },
  { name: 'one evidence.blocker', steps: [BLOCK('f1')], open: true },
  { name: 'evidence.blocker then evidence.blocker_cleared with the same findingId', steps: [BLOCK('f1'), CLEAR('f1')], open: false },
  { name: 'two findings, one cleared', steps: [BLOCK('f1'), BLOCK('f2'), CLEAR('f1')], open: true },
  { name: 'evidence.blocker_cleared before evidence.blocker for the same id', steps: [CLEAR('f1'), BLOCK('f1')], open: true },
  { name: 'the same evidence.blocker twice', steps: [BLOCK('f1'), BLOCK('f1')], open: true },
  { name: 'a repeated evidence.blocker_cleared', steps: [BLOCK('f1'), CLEAR('f1'), CLEAR('f1')], open: false },
];

describe('engine fact blockerOpen equals the old fold (spec 10.6 bullet 10, line 891)', () => {
  for (const shape of SHAPES) {
    it(`matches the old fold for ${shape.name} (spec 10.6 bullet 10, line 891)`, (t) => {
      const { record, engine } = world(tmpDir(t));
      seed(record, 'c1', USER, 'change.created');
      seed(record, 'c1', USER, 'change.accepted');
      for (const [type, findingId] of shape.steps) seed(record, 'c1', SYSTEM, type, { findingId });
      const expected = oldBlockerOpen(record.byCase('c1'));
      assert.equal(expected, shape.open, 'the fixture gives the value its shape names');
      assert.equal(engine.facts('c1').blockerOpen, expected);
    });
  }
});

// A change case in Verify with the outcome approval waiting: the plan is approved, the tasks are resolved and the acceptance passes.
// Seeded directly, as approval.test.js does, so nothing advances until a submit.
function seedVerify(record, caseId) {
  seed(record, caseId, USER, 'change.created');
  seed(record, caseId, USER, 'change.accepted');
  seed(record, caseId, SYSTEM, 'evidence.slot_filled', { slot: 'requirements' });
  seed(record, caseId, USER, 'change.requirements_approved');
  seed(record, caseId, SYSTEM, 'evidence.plan', {
    workItems: [{ id: 'w1', objective: 'first', files: [], dependsOn: [], covers: [] }],
  });
  seed(record, caseId, SYSTEM, 'evidence.slot_filled', { slot: 'plan' });
  seed(record, caseId, USER, 'change.plan_approved');
  seed(record, caseId, SYSTEM, 'change.tasks_resolved');
  seed(record, caseId, SYSTEM, 'evidence.acceptance', { passed: true });
}

describe('change.outcome_accepted and the blocker guard (spec 10.6 bullet 10, line 891)', () => {
  it('an open blocker refuses change.outcome_accepted at Verify, and after its clear the same approval closes the case (spec 10.6 bullet 10, line 891)', (t) => {
    const { record, engine } = world(tmpDir(t));
    seedVerify(record, 'c1');
    seed(record, 'c1', SYSTEM, 'evidence.blocker', { findingId: 'f1' });
    // The other guard inputs pass, so the refusal comes from the blocker.
    assert.equal(engine.facts('c1').acceptanceEvidence, true);
    assert.equal(engine.facts('c1').openChildren, 0);
    assert.equal(engine.facts('c1').blockerOpen, true);
    assert.deepEqual(engine.submit(cmd('change.outcome_accepted', 'c1')), {
      ok: false,
      reason: 'guard failed for change.outcome_accepted',
    });
    assert.equal(engine.state('c1').state, 'Verify');

    seed(record, 'c1', SYSTEM, 'evidence.blocker_cleared', { findingId: 'f1' });
    assert.equal(engine.facts('c1').blockerOpen, false);
    const result = engine.submit(cmd('change.outcome_accepted', 'c1'));
    assert.equal(result.ok, true);
    assert.equal(engine.state('c1').state, 'Closed');
    assert.equal(engine.state('c1').closure.reason, 'Resolved');
  });
});
