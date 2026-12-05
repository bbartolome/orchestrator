import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createEgressStore, settingsEventProblem, SETTINGS_EVENT } from '../src/egress-store.js';

const CLOUD_KINDS = { triage: 'cloud', gauge: 'cloud', propose: 'cloud', code: 'cloud' };
const LOCAL_KINDS = { triage: 'local', gauge: 'local', propose: 'local', code: 'local' };

// A settings event as the record holds it: the case id, the type, the seq, the actor and the payload.
const settingsEvent = (repositoryId, overrides = {}) => ({
  caseId: `settings:${repositoryId}`,
  type: SETTINGS_EVENT,
  seq: 1,
  actor: { kind: 'user' },
  payload: { repositoryId, profile: 'cloud', setting: { cloud: ['repository', 'user', 'case'] } },
  ...overrides,
});

// A token-shaped fixture, built at run time so that no secret-shaped literal sits in this file. It is not a real credential.
const FAKE_TOKEN = ['ghp', 'A'.repeat(36)].join('_');

test('U19 egress store (decision a): an unknown repository gives undefined; an applied preset event gives a frozen {profile, setting, kinds}', () => {
  const store = createEgressStore();
  assert.equal(store.get('repo-a'), undefined);
  assert.deepEqual(store.apply(settingsEvent('repo-a')), { ok: true });
  const view = store.get('repo-a');
  assert.deepEqual(view, { profile: 'cloud', setting: { cloud: ['repository', 'user', 'case'] }, kinds: CLOUD_KINDS });
  assert.ok(Object.isFrozen(view));
  assert.ok(Object.isFrozen(view.setting));
  assert.ok(Object.isFrozen(view.setting.cloud));
  assert.ok(Object.isFrozen(view.kinds));
});

test('U19 egress store (Navigator g): a mixed event carries its own kinds; a preset event refuses kinds', () => {
  const store = createEgressStore();
  const kinds = { triage: 'local', gauge: 'local', propose: 'cloud', code: 'local' };
  const mixed = settingsEvent('repo-a', { payload: { repositoryId: 'repo-a', profile: 'mixed', setting: { cloud: ['case'] }, kinds } });
  assert.deepEqual(store.apply(mixed), { ok: true });
  assert.deepEqual(store.get('repo-a').kinds, kinds);
  const presetWithKinds = settingsEvent('repo-b', { payload: { repositoryId: 'repo-b', profile: 'local-two', setting: { cloud: [] }, kinds: LOCAL_KINDS } });
  assert.match(store.apply(presetWithKinds).reason, /preset profile takes no kinds/);
  assert.equal(store.get('repo-b'), undefined);
});

test('U19 egress store (decision a): the store keeps a copy, so a later change to the caller’s event changes nothing', () => {
  const store = createEgressStore();
  const event = settingsEvent('repo-a');
  store.apply(event);
  event.payload.setting.cloud.push('secrets');
  event.payload.profile = 'local-two';
  assert.deepEqual(store.get('repo-a'), { profile: 'cloud', setting: { cloud: ['repository', 'user', 'case'] }, kinds: CLOUD_KINDS });
});

test('U19 egress store (decision f): the last event by seq wins for a repository; a seq that does not rise is refused and changes nothing', () => {
  const store = createEgressStore();
  store.apply(settingsEvent('repo-a', { seq: 1 }));
  const later = settingsEvent('repo-a', { seq: 2, payload: { repositoryId: 'repo-a', profile: 'local-two', setting: { cloud: [] } } });
  assert.deepEqual(store.apply(later), { ok: true });
  assert.deepEqual(store.get('repo-a'), { profile: 'local-two', setting: { cloud: [] }, kinds: LOCAL_KINDS });
  const stale = settingsEvent('repo-a', { seq: 2 });
  assert.match(store.apply(stale).reason, /seq above/);
  assert.deepEqual(store.get('repo-a'), { profile: 'local-two', setting: { cloud: [] }, kinds: LOCAL_KINDS });
});

test('U19 egress store: a seq must be a positive integer', () => {
  const store = createEgressStore();
  assert.equal(store.apply(settingsEvent('repo-a', { seq: 0 })).ok, false);
  assert.equal(store.apply(settingsEvent('repo-a', { seq: 1.5 })).ok, false);
  assert.equal(store.apply(settingsEvent('repo-a', { seq: undefined })).ok, false);
  assert.equal(store.get('repo-a'), undefined);
});

test('U19 egress store: each repository has its own entry', () => {
  const store = createEgressStore();
  store.apply(settingsEvent('repo-a'));
  store.apply(settingsEvent('repo-b', { payload: { repositoryId: 'repo-b', profile: 'local-three', setting: { cloud: [] } } }));
  assert.equal(store.get('repo-a').profile, 'cloud');
  assert.equal(store.get('repo-b').profile, 'local-three');
  assert.equal(store.get('repo-c'), undefined);
});

test('U19 egress store (decision a): the store has no write path other than apply (spec 12.2 decision 2)', () => {
  const store = createEgressStore();
  assert.equal(typeof store.set, 'undefined');
  assert.equal(Object.isFrozen(store), true);
});

test('U19 settings event (parent condition 2): the actor must be the user with only a kind; a system or role actor is refused', () => {
  assert.equal(settingsEventProblem(settingsEvent('repo-a')), null);
  assert.match(settingsEventProblem(settingsEvent('repo-a', { actor: { kind: 'system' } })), /must be the user/);
  assert.match(settingsEventProblem(settingsEvent('repo-a', { actor: { kind: 'role', role: 'triage' } })), /must be the user/);
  assert.match(settingsEventProblem(settingsEvent('repo-a', { actor: { kind: 'user', id: 'x' } })), /must be the user/);
  assert.match(settingsEventProblem(settingsEvent('repo-a', { actor: undefined })), /must be the user/);
});

test('U19 settings event (parent condition 1): exactly the payload keys; an extra key is refused', () => {
  const event = settingsEvent('repo-a', { payload: { repositoryId: 'repo-a', profile: 'cloud', setting: { cloud: [] }, extra: 1 } });
  assert.match(settingsEventProblem(event), /no other key except kinds/);
});

test('U19 settings event (parent condition 1): a value that holds a secret shape is refused by the secret check, and the reason names no value', () => {
  const event = settingsEvent(FAKE_TOKEN);
  const why = settingsEventProblem(event);
  assert.match(why, /secret check/);
  assert.equal(why.includes(FAKE_TOKEN), false);
  const store = createEgressStore();
  assert.equal(store.apply(event).ok, false);
  assert.equal(store.get(FAKE_TOKEN), undefined);
});

test('U19 settings event (decision b): the case id must be the settings case of the payload repository', () => {
  assert.match(settingsEventProblem(settingsEvent('repo-a', { caseId: 'settings:repo-b' })), /caseId must be the settings case/);
  assert.match(settingsEventProblem(settingsEvent('repo-a', { caseId: 'change-1' })), /caseId must be the settings case/);
});

test('U19 settings event (decision b): only the settings.changed type is accepted; no other event type is a settings event', () => {
  assert.match(settingsEventProblem(settingsEvent('repo-a', { type: 'change.created' })), /event type must be settings.changed/);
  assert.match(settingsEventProblem(settingsEvent('repo-a', { type: 'evidence.egress_refused' })), /event type must be settings.changed/);
  assert.match(settingsEventProblem(null), /plain object/);
});

test('U19 egress store (decision a): an unknown profile or an egress class that is not known is refused, and the store is unchanged', () => {
  const store = createEgressStore();
  assert.match(store.apply(settingsEvent('repo-a', { payload: { repositoryId: 'repo-a', profile: 'mixed-x', setting: { cloud: [] } } })).reason, /unknown profile/);
  assert.match(store.apply(settingsEvent('repo-a', { payload: { repositoryId: 'repo-a', profile: 'cloud', setting: { cloud: ['x'] } } })).reason, /not known/);
  assert.equal(store.get('repo-a'), undefined);
});
