import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createEngine, RemovedOptionError, SettingsCaseError } from '../src/engine.js';
import { openEventRecord } from '../src/event-record.js';
import { answerStringsOf } from '../src/gauge.js';
import { getSlotDefinitions } from '../src/slot-contracts.js';
import { settingsCaseId } from '../src/profiles.js';
import { TEST_REPO } from './egress-helper.js';

// U19 engine tests: the settings command, the per-repository store, the profiles and resume. Every port is a fake and the record is
// real, in a temp directory. No test makes a model, network or clock call.

const USER = { kind: 'user' };
const SYSTEM = { kind: 'system' };
const REQUIREMENTS = getSlotDefinitions().slots.requirements;
const PASSING = { kind: 'answer', body: { requirements: [{ id: 'r1', text: 'The page loads.' }] } };
const PLAN = { kind: 'answer', body: { workItems: [{ id: 'w1', objective: 'first', files: [], dependsOn: [], covers: [] }] } };
const yesVerdict = (answer) => ({ verdict: 'Yes', reason: 'checkable', quote: answerStringsOf(answer)[0] });
const cmd = (type, caseId, actor = USER, payload = {}) => ({ type, caseId, actor, payload });
const eventsOf = (record, caseId, type) => record.byCase(caseId).filter((e) => e.type === type);
const ALL_LOCAL = { triage: 'local', gauge: 'local', propose: 'local', code: 'local' };
const ALL_CLOUD = { triage: 'cloud', gauge: 'cloud', propose: 'cloud', code: 'cloud' };
const NAMES = { propose: 'fake-propose', gauge: 'fake-gauge' };
const WORK_NAMES = { propose: 'work', gauge: 'small', triage: 'small', code: 'work' };
// A token-shaped fixture, built at run time so that no secret-shaped literal sits in this file. It is not a real credential.
const FAKE_TOKEN = ['ghp', 'A'.repeat(36)].join('_');

function tmpDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'orch-engine-profiles-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

// A change case engine with fake ports. The record is real; the engine is for TEST_REPO and starts with no setting.
function world(t, { models = NAMES, repositoryId = TEST_REPO, dir = tmpDir(t), replies = [PASSING] } = {}) {
  const record = openEventRecord(dir);
  const calls = { propose: [], gauge: [] };
  let seq = 0;
  const ports = {
    graph: { hasFile: () => true },
    ontology: { check: () => null },
    ...(models === null ? {} : { models }),
    propose: {
      fill: (arg) => {
        calls.propose.push(arg);
        return replies[Math.min(calls.propose.length, replies.length) - 1];
      },
    },
    gauge: { judge: (arg) => { calls.gauge.push(arg); return { model: models?.gauge ?? 'fake-gauge', verdict: yesVerdict(arg.answer) }; } },
  };
  const engine = createEngine({ repositoryId, record, ports, newRequestId: () => `req-${++seq}` });
  return { dir, record, engine, calls };
}

// Writes a setting through the engine's command, and checks that it was accepted.
function set(w, profile, setting, kinds, actor = USER) {
  const payload = kinds === undefined
    ? { repositoryId: TEST_REPO, profile, setting, actor }
    : { repositoryId: TEST_REPO, profile, setting, kinds, actor };
  const result = w.engine.setRepositorySetting(payload);
  assert.equal(result.ok, true, result.reason);
  return result;
}

// Drives a change case to its first approval step: created, then accepted.
const accept = (w, caseId = 'c1') => {
  w.record.append({ caseId, actor: USER, type: 'change.created', payload: {} });
  return w.engine.submit(cmd('change.accepted', caseId));
};

describe('U19 settings command (decision b): an accepted setting is one settings.changed event and the store changes', () => {
  it('the command appends one settings.changed event on the settings case, with the payload and the user actor', (t) => {
    const w = world(t);
    set(w, 'mixed', { cloud: ['repository', 'user', 'case'] }, ALL_CLOUD);
    const events = w.record.all();
    assert.deepEqual(events.map((e) => e.type), ['settings.changed']);
    assert.equal(events[0].caseId, settingsCaseId(TEST_REPO));
    assert.deepEqual(events[0].actor, USER);
    assert.deepEqual(events[0].payload, { repositoryId: TEST_REPO, profile: 'mixed', setting: { cloud: ['repository', 'user', 'case'] }, kinds: ALL_CLOUD });
  });
});

describe('U19 settings event creates no case (parent condition 1)', () => {
  it('the settings case has no state, no facts and no steps: each call throws SettingsCaseError', (t) => {
    const w = world(t);
    set(w, 'cloud', { cloud: [] });
    const id = settingsCaseId(TEST_REPO);
    assert.throws(() => w.engine.state(id), SettingsCaseError);
    assert.throws(() => w.engine.facts(id), SettingsCaseError);
    assert.throws(() => w.engine.steps(id), SettingsCaseError);
    assert.throws(() => w.engine.resume(id), SettingsCaseError);
  });

  it('the settings case takes no command: submit and submitText refuse it, and nothing is written', (t) => {
    const w = world(t);
    set(w, 'cloud', { cloud: [] });
    const id = settingsCaseId(TEST_REPO);
    const before = w.record.all().length;
    assert.deepEqual(w.engine.submit(cmd('change.created', id)), { ok: false, reason: 'a settings case takes no command (U19)' });
    assert.deepEqual(w.engine.submitText({ caseId: id, actor: USER, text: 'hello' }), { ok: false, reason: 'a settings case takes no command (U19)' });
    assert.equal(w.record.all().length, before);
  });

  it('a settings event leaves a work case alone: the case state and its events are the same with and without it', (t) => {
    const w = world(t);
    w.record.append({ caseId: 'c1', actor: USER, type: 'change.created', payload: {} });
    const stateBefore = w.engine.state('c1');
    const eventsBefore = w.record.byCase('c1').length;
    set(w, 'cloud', { cloud: [] });
    assert.deepEqual(w.engine.state('c1'), stateBefore);
    assert.equal(w.record.byCase('c1').length, eventsBefore);
  });
});

describe('U19 settings command: a refused command writes nothing (parent conditions 1 and 2)', () => {
  it('a system actor and a role actor are refused, and nothing is written', (t) => {
    const w = world(t);
    const before = w.record.all().length;
    for (const actor of [SYSTEM, { kind: 'role', role: 'triage' }]) {
      const result = w.engine.setRepositorySetting({ repositoryId: TEST_REPO, profile: 'cloud', setting: { cloud: [] }, actor });
      assert.equal(result.ok, false);
      assert.match(result.reason, /must be the user/);
    }
    assert.equal(w.record.all().length, before);
  });

  it('a foreign repository id is refused, and nothing is written', (t) => {
    const w = world(t);
    const before = w.record.all().length;
    assert.deepEqual(
      w.engine.setRepositorySetting({ repositoryId: 'other-repo', profile: 'cloud', setting: { cloud: [] }, actor: USER }),
      { ok: false, reason: "repositoryId is not this engine's repository" },
    );
    assert.equal(w.record.all().length, before);
  });

  it('an unknown profile, an extra key and an unknown content class are refused, and nothing is written', (t) => {
    const w = world(t);
    const before = w.record.all().length;
    assert.match(w.engine.setRepositorySetting({ repositoryId: TEST_REPO, profile: 'mixed-x', setting: { cloud: [] }, actor: USER }).reason, /unknown profile/);
    assert.match(w.engine.setRepositorySetting({ repositoryId: TEST_REPO, profile: 'cloud', setting: { cloud: ['secrets'] }, actor: USER }).reason, /not known/);
    assert.match(w.engine.setRepositorySetting({ repositoryId: TEST_REPO, profile: 'cloud', setting: { cloud: [] }, extra: 1, actor: USER }).reason, /key that is not known/);
    assert.equal(w.record.all().length, before);
  });

  it('a secret in a value is refused by the secret check; the reason holds no value, and nothing is written', (t) => {
    const w = world(t, { repositoryId: FAKE_TOKEN });
    const before = w.record.all().length;
    const result = w.engine.setRepositorySetting({ repositoryId: FAKE_TOKEN, profile: 'cloud', setting: { cloud: [] }, actor: USER });
    assert.equal(result.ok, false);
    assert.match(result.reason, /secret check/);
    assert.equal(result.reason.includes(FAKE_TOKEN), false);
    assert.equal(w.record.all().length, before);
  });

  it('a preset that takes kinds, and mixed without kinds, are refused', (t) => {
    const w = world(t);
    assert.match(w.engine.setRepositorySetting({ repositoryId: TEST_REPO, profile: 'local-two', setting: { cloud: [] }, kinds: ALL_LOCAL, actor: USER }).reason, /preset profile takes no kinds/);
    assert.match(w.engine.setRepositorySetting({ repositoryId: TEST_REPO, profile: 'mixed', setting: { cloud: [] }, actor: USER }).reason, /mixed needs kinds/);
  });
});

describe('U19 names (decision e): checked at construction when ports.models is given, and in the command', () => {
  it('a stored local-two setting with no code name is refused when the engine is created with the names', (t) => {
    const dir = tmpDir(t);
    const w = world(t, { dir, models: null });
    set(w, 'local-two', { cloud: [] });
    assert.throws(
      () => createEngine({ repositoryId: TEST_REPO, record: openEventRecord(dir), ports: { models: { propose: 'work', gauge: 'small', triage: 'small' }, propose: {}, gauge: {} } }),
      /the code model name must be a non-empty string/,
    );
  });

  it('the command refuses a local-two setting whose names do not share the propose model', (t) => {
    const w = world(t, { models: { propose: 'work', gauge: 'small', triage: 'small', code: 'other' } });
    const result = w.engine.setRepositorySetting({ repositoryId: TEST_REPO, profile: 'local-two', setting: { cloud: [] }, actor: USER });
    assert.equal(result.ok, false);
    assert.match(result.reason, /code model must be the propose model/);
    assert.equal(w.record.all().length, 0);
  });
});

describe('U19 replay (decision f): a restart gives the same store, last by seq wins, and an invalid event throws', () => {
  it('after a restart, the replayed store holds the last setting by seq: the call is made with no refusal', (t) => {
    const dir = tmpDir(t);
    const w = world(t, { dir });
    set(w, 'mixed', { cloud: [] }, ALL_CLOUD);
    set(w, 'mixed', { cloud: ['repository', 'user', 'case'] }, ALL_LOCAL);
    const restarted = world(t, { dir });
    accept(restarted);
    assert.equal(restarted.calls.propose.length, 1, 'the replayed setting is all local: the propose call is made');
    assert.equal(eventsOf(restarted.record, 'c1', 'evidence.egress_refused').length, 0, 'no refusal: the store was rebuilt from the record');
  });

  it('an invalid settings event on the record makes createEngine throw, before any call', (t) => {
    const dir = tmpDir(t);
    const record = openEventRecord(dir);
    record.append({
      caseId: settingsCaseId(TEST_REPO),
      type: 'settings.changed',
      actor: USER,
      payload: { repositoryId: TEST_REPO, profile: 'mixed-x', setting: { cloud: [] } },
    });
    assert.throws(() => createEngine({ repositoryId: TEST_REPO, record, ports: {} }), /refused on replay: unknown profile/);
  });

  it('a settings event by a role actor on the record makes createEngine throw', (t) => {
    const dir = tmpDir(t);
    const record = openEventRecord(dir);
    record.append({
      caseId: settingsCaseId(TEST_REPO),
      type: 'settings.changed',
      actor: { kind: 'role', role: 'propose' },
      payload: { repositoryId: TEST_REPO, profile: 'cloud', setting: { cloud: [] } },
    });
    assert.throws(() => createEngine({ repositoryId: TEST_REPO, record, ports: {} }), /must be the user/);
  });
});

describe('U19 engine construction (decision d; parent condition 3)', () => {
  it('a missing or malformed repository id is refused at construction', (t) => {
    const record = openEventRecord(tmpDir(t));
    assert.throws(() => createEngine({ record, ports: {} }), /repositoryId must be a non-empty string/);
    assert.throws(() => createEngine({ repositoryId: 'a:b', record, ports: {} }), /colon/);
    assert.throws(() => createEngine({ repositoryId: 'a b', record, ports: {} }), /whitespace/);
  });

  it('the removed egress option is refused with the named error RemovedOptionError', (t) => {
    const record = openEventRecord(tmpDir(t));
    assert.throws(() => createEngine({ repositoryId: TEST_REPO, record, ports: {}, egress: {} }), (err) => err instanceof RemovedOptionError);
  });
});

describe('U19 gate reads the stored kind (decisions a and g; spec 4, spec 10.7 bullet 5)', () => {
  it('a mixed setting with propose cloud refuses propose only: the propose port is not called', (t) => {
    const w = world(t);
    set(w, 'mixed', { cloud: [] }, { triage: 'local', gauge: 'local', propose: 'cloud', code: 'local' });
    const result = accept(w);
    assert.equal(w.calls.propose.length, 0, 'the propose port is not called');
    const [refusal] = eventsOf(w.record, 'c1', 'evidence.egress_refused');
    assert.equal(refusal.payload.role, 'propose');
    assert.equal(refusal.payload.reason, 'egress_denied');
    assert.equal(result.outcome.status, 'blocked');
  });

  it('a local preset makes every role local: the calls go through with no refusal (spec 10.9 bullet 2)', (t) => {
    const w = world(t, { models: WORK_NAMES });
    set(w, 'local-two', { cloud: [] });
    const result = accept(w);
    assert.equal(w.calls.propose.length, 1);
    assert.equal(w.calls.gauge.length, 1);
    assert.equal(eventsOf(w.record, 'c1', 'evidence.egress_refused').length, 0);
    assert.equal(result.outcome.status, 'waiting');
  });

  it('no stored setting refuses every model-role call as no_egress_context, as before U19', (t) => {
    const w = world(t);
    const result = accept(w);
    assert.equal(w.calls.propose.length, 0);
    assert.deepEqual(result.outcome, { status: 'blocked', caseId: 'c1', reason: 'no_egress_context' });
  });
});

describe('U19 resume (decision c; parent condition 4): a refused call runs again only after a setting change', () => {
  it('resume without a change repeats the refusal as no second record; after a change it makes the call', (t) => {
    const w = world(t);
    accept(w);
    assert.equal(eventsOf(w.record, 'c1', 'evidence.egress_refused').length, 1);
    const again = w.engine.resume('c1');
    assert.equal(again.ok, true);
    assert.equal(w.calls.propose.length, 0, 'the same refusal: no call');
    assert.equal(eventsOf(w.record, 'c1', 'evidence.egress_refused').length, 1, 'no second refusal is written');
    set(w, 'mixed', { cloud: [] }, ALL_LOCAL);
    const after = w.engine.resume('c1');
    assert.equal(after.ok, true);
    assert.equal(w.calls.propose.length, 1, 'the call is made after the change');
    assert.equal(eventsOf(w.record, 'c1', 'evidence.egress_refused').length, 1);
  });

  it('resume refuses an unknown case, a closed case and a case with no egress refusal', (t) => {
    const w = world(t);
    assert.deepEqual(w.engine.resume('nope'), { ok: false, reason: 'unknown case' });
    w.record.append({ caseId: 'c2', actor: USER, type: 'change.created', payload: {} });
    assert.deepEqual(w.engine.resume('c2'), { ok: false, reason: 'the case has no egress refusal in its history' });
    w.record.append({ caseId: 'c3', actor: USER, type: 'change.created', payload: {} });
    assert.equal(w.engine.submit(cmd('change.withdrawn', 'c3')).ok, true, 'the case is withdrawn and closed');
    assert.equal(w.engine.state('c3').state, 'Closed');
    assert.deepEqual(w.engine.resume('c3'), { ok: false, reason: 'case is closed and must not open again' });
  });

  it('the review sequence: after the case moves on, a refusal of the same role and reason is not written again, and resume still runs the case once the setting allows it (Navigator decision h)', (t) => {
    const w = world(t, { replies: [PASSING, PLAN] });
    set(w, 'mixed', { cloud: ['repository'] }, ALL_CLOUD);
    accept(w);
    set(w, 'mixed', { cloud: [] }, ALL_LOCAL);
    assert.equal(w.engine.resume('c1').ok, true, 'resume runs the case once the setting allows it');
    assert.equal(w.calls.propose.length, 1, 'the call is made after the change');
    set(w, 'mixed', { cloud: ['repository'] }, ALL_CLOUD);
    const approved = w.engine.submit(cmd('change.requirements_approved', 'c1'));
    assert.equal(approved.outcome.status, 'blocked');
    const refusals = eventsOf(w.record, 'c1', 'evidence.egress_refused').length;
    set(w, 'mixed', { cloud: [] }, ALL_LOCAL);
    const proposeBefore = w.calls.propose.length;
    const after = w.engine.resume('c1');
    assert.equal(after.ok, true, 'resume accepts the case: it has a refusal in its history');
    assert.equal(eventsOf(w.record, 'c1', 'evidence.egress_refused').length, refusals, 'no second refusal is written');
    assert.ok(w.calls.propose.length > proposeBefore, 'the plan propose call is made once the setting allows it');
  });

  it('resume on the settings case id throws SettingsCaseError', (t) => {
    const w = world(t);
    set(w, 'cloud', { cloud: [] });
    assert.throws(() => w.engine.resume(settingsCaseId(TEST_REPO)), SettingsCaseError);
  });
});
