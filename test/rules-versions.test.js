import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createEngine, evidenceProblem } from '../src/engine.js';
import { TEST_REPO } from './egress-helper.js';
import { openEventRecord } from '../src/event-record.js';
import { ONTOLOGY_VERSION } from '../src/ontology.js';
import { POLICY_VERSION } from '../src/policy-rules.js';
import { foldCase } from '../src/case-state.js';

// U14, spec 10.6 bullet 2. The evidence event evidence.rules_versions {ontology, policy} records the rule versions that one inference
// used (Navigator decision Q1, session 56f3f04cc1964b9ebaa8e16ae0c305f5). The first describe tests that vocabulary entry only.
// U22, spec 10.6 bullet 2 (Navigator Q1 and Q2 on the U22 plan; parent ruling): each opening event, change.created and task.created,
// records versions {ontology, policy}. The second describe tests that write through the real engine. The per-inference write of
// evidence.rules_versions is not built: a later unit. A case opened before U22 has no versions, and caseVersions returns null for it.
const USER = { kind: 'user' };
const SYSTEM = { kind: 'system' };
const VERSIONS = { ontology: ONTOLOGY_VERSION, policy: 'policy-rules-1' };

function tmpDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'orch-rules-versions-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

describe('evidence.rules_versions: the vocabulary entry (spec 10.6 bullet 2; U14)', () => {
  it('accepts a payload of exactly the keys ontology and policy, each a non-empty string, in any key order', () => {
    assert.equal(evidenceProblem('evidence.rules_versions', VERSIONS), null);
    assert.equal(evidenceProblem('evidence.rules_versions', { policy: VERSIONS.policy, ontology: VERSIONS.ontology }), null);
  });

  it('refuses a missing key, an extra key, an empty string, a value that is not a string, and an empty payload, each with a message', () => {
    const payloads = [
      { ontology: VERSIONS.ontology },
      { ...VERSIONS, graph: 'x' },
      { ontology: '', policy: VERSIONS.policy },
      { ontology: VERSIONS.ontology, policy: 7 },
      {},
    ];
    for (const payload of payloads) {
      const problem = evidenceProblem('evidence.rules_versions', payload);
      assert.equal(typeof problem, 'string', JSON.stringify(payload));
      assert.match(problem, /ontology and policy/);
    }
  });

  it('a submitted evidence.rules_versions command is refused before any rule is read: only the engine writes evidence (spec 12 decision 2)', (t) => {
    const record = openEventRecord(tmpDir(t));
    const engine = createEngine({ repositoryId: TEST_REPO, record, ports: {} });
    const result = engine.submit({ type: 'evidence.rules_versions', caseId: 'c1', actor: SYSTEM, payload: VERSIONS });
    assert.deepEqual(result, { ok: false, reason: 'evidence events are written by the engine only' });
    assert.equal(record.all().length, 0);
  });

  it('an old store still folds: a case with evidence.rules_versions has the same state and facts as the same case without it (spec 10.1; spec 12 decision 10)', (t) => {
    const plain = openEventRecord(tmpDir(t));
    const versioned = openEventRecord(tmpDir(t));
    plain.append({ caseId: 'c1', actor: USER, type: 'change.created', payload: {} });
    versioned.append({ caseId: 'c1', actor: USER, type: 'change.created', payload: {} });
    versioned.append({ caseId: 'c1', actor: SYSTEM, type: 'evidence.rules_versions', payload: VERSIONS });
    assert.equal(versioned.byCase('c1').at(-1).type, 'evidence.rules_versions');
    const before = createEngine({ repositoryId: TEST_REPO, record: plain, ports: {} });
    const after = createEngine({ repositoryId: TEST_REPO, record: versioned, ports: {} });
    assert.deepEqual(after.state('c1'), before.state('c1'));
    assert.deepEqual(after.facts('c1'), before.facts('c1'));
  });
});

describe('case versions: the opening event records the versions the case used (spec 10.6 bullet 2; U22)', () => {
  const CASE_VERSIONS = { ontology: ONTOLOGY_VERSION, policy: POLICY_VERSION };
  const cmd = (type, caseId, actor, payload = {}) => ({ type, caseId, actor, payload });
  const seed = (record, caseId, actor, type, payload = {}) => record.append({ caseId, actor, type, payload });

  // A change case through plan approval, with the plan in its record. Nothing advances. The shape follows engine-loop.test.js seedPlanned.
  function seedPlanned(record, caseId) {
    seed(record, caseId, USER, 'change.created');
    seed(record, caseId, USER, 'change.accepted');
    seed(record, caseId, SYSTEM, 'evidence.slot_filled', { slot: 'requirements' });
    seed(record, caseId, USER, 'change.requirements_approved');
    seed(record, caseId, SYSTEM, 'evidence.plan', { workItems: [{ id: 'w1', objective: 'first', files: [], dependsOn: [], covers: [] }] });
    seed(record, caseId, SYSTEM, 'evidence.slot_filled', { slot: 'plan' });
  }

  it('a change.created written through submit records both versions, from the constants, and caseVersions reads them back', (t) => {
    const record = openEventRecord(tmpDir(t));
    const engine = createEngine({ repositoryId: TEST_REPO, record, ports: {} });
    assert.equal(engine.submit(cmd('change.created', 'c1', USER)).ok, true);
    const [opening] = record.byCase('c1');
    assert.equal(opening.type, 'change.created');
    assert.deepEqual(opening.payload.versions, CASE_VERSIONS);
    assert.deepEqual(engine.caseVersions('c1'), CASE_VERSIONS);
    assert.equal(engine.caseVersions('no-such-case'), null);
  });

  it('a task.created written through the submit path records both versions (a task case is a case: spec 10.6 bullet 2)', (t) => {
    const record = openEventRecord(tmpDir(t));
    const engine = createEngine({ repositoryId: TEST_REPO, record, ports: {} });
    seedPlanned(record, 'c4');
    seed(record, 'c4', USER, 'change.plan_approved');
    const accepted = engine.submit(cmd('task.created', 'k5', USER, { parentCaseId: 'c4', workItemId: 'w1' }));
    assert.equal(accepted.ok, true);
    assert.equal(accepted.events[0].type, 'task.created');
    assert.deepEqual(accepted.events[0].payload.versions, CASE_VERSIONS);
    assert.deepEqual(engine.caseVersions('k5'), CASE_VERSIONS);
  });

  it('a task case released by the engine on plan approval records both versions: the releaseWorkItem write path', (t) => {
    const record = openEventRecord(tmpDir(t));
    const engine = createEngine({ repositoryId: TEST_REPO, record, ports: {} });
    seedPlanned(record, 'c1');
    const approved = engine.submit(cmd('change.plan_approved', 'c1', USER));
    const [child] = approved.events.filter((e) => e.type === 'task.created');
    assert.ok(child, 'the plan approval releases the first work item');
    assert.deepEqual(child.payload.versions, CASE_VERSIONS);
    assert.deepEqual(engine.caseVersions(child.caseId), CASE_VERSIONS);
  });

  it('a caller-supplied versions key is refused on change.created and on task.created, before any rule is read, and nothing is written', (t) => {
    const record = openEventRecord(tmpDir(t));
    const engine = createEngine({ repositoryId: TEST_REPO, record, ports: {} });
    const refusal = { ok: false, reason: 'versions are written by the engine only' };
    assert.deepEqual(engine.submit(cmd('change.created', 'c1', USER, { versions: CASE_VERSIONS })), refusal);
    assert.deepEqual(engine.submit(cmd('task.created', 'k1', SYSTEM, { parentCaseId: 'c1', workItemId: 'w1', versions: CASE_VERSIONS })), refusal);
    assert.equal(record.all().length, 0);
  });

  it('an opening event written before U22 has no versions: it folds to the same state as one written by the engine, and caseVersions is null', (t) => {
    const old = openEventRecord(tmpDir(t));
    const fresh = openEventRecord(tmpDir(t));
    old.append({ caseId: 'c1', actor: USER, type: 'change.created', payload: {} });
    createEngine({ repositoryId: TEST_REPO, record: fresh, ports: {} }).submit(cmd('change.created', 'c1', USER));
    const [withoutVersions] = old.byCase('c1');
    const [withVersions] = fresh.byCase('c1');
    assert.equal(Object.hasOwn(withoutVersions.payload, 'versions'), false);
    assert.deepEqual(foldCase('change', [withVersions]), foldCase('change', [withoutVersions]));
    const before = createEngine({ repositoryId: TEST_REPO, record: old, ports: {} });
    assert.equal(before.state('c1').state, 'Intake');
    assert.equal(before.caseVersions('c1'), null);
    old.append({ caseId: 'c2', actor: USER, type: 'change.created', payload: { versions: { ontology: ONTOLOGY_VERSION } } });
    assert.equal(before.caseVersions('c2'), null, 'a versions field that is not exactly ontology and policy reads as no versions');
    old.append({ caseId: 'c3', actor: USER, type: 'change.created', payload: { versions: { ontology: ONTOLOGY_VERSION, policy: POLICY_VERSION, x: 'y' } } });
    assert.equal(before.caseVersions('c3'), null, 'an extra key in the versions field reads as no versions');
  });

  it('the versions a case records are read back from the store after a reopen (spec 10.1: state comes from events)', (t) => {
    const dir = tmpDir(t);
    createEngine({ repositoryId: TEST_REPO, record: openEventRecord(dir), ports: {} }).submit(cmd('change.created', 'c1', USER));
    const reopened = createEngine({ repositoryId: TEST_REPO, record: openEventRecord(dir), ports: {} });
    assert.deepEqual(reopened.caseVersions('c1'), CASE_VERSIONS);
  });
});
