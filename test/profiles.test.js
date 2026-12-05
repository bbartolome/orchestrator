import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  KINDS,
  PRESETS,
  PROFILE_NAMES,
  checkNames,
  isSettingsCaseId,
  kindsOf,
  profileProblem,
  repositoryIdProblem,
  settingProblem,
  settingsCaseId,
  validateSetting,
} from '../src/profiles.js';

const ROLES = ['triage', 'gauge', 'propose', 'code'];
const ALL_LOCAL = { triage: 'local', gauge: 'local', propose: 'local', code: 'local' };
const ALL_CLOUD = { triage: 'cloud', gauge: 'cloud', propose: 'cloud', code: 'cloud' };
const SETTING = { cloud: ['repository', 'user', 'case'] };

test('U19 profiles (spec 4): four profiles, cloud is the default, the presets and the kind values are frozen', () => {
  assert.deepEqual(PROFILE_NAMES, ['cloud', 'local-two', 'local-three', 'mixed']);
  assert.ok(Object.isFrozen(PROFILE_NAMES));
  assert.ok(Object.isFrozen(PRESETS));
  assert.deepEqual(KINDS, ['cloud', 'local']);
  for (const name of ['cloud', 'local-two', 'local-three']) assert.ok(Object.isFrozen(PRESETS[name]), `${name} is frozen`);
  assert.equal(PRESETS.mixed, undefined, 'mixed is not a preset: its kinds come from the setting');
});

test('U19 profiles (spec 4 table): cloud is all cloud; the two local presets are all local', () => {
  assert.deepEqual({ ...kindsOf('cloud') }, ALL_CLOUD);
  assert.deepEqual({ ...kindsOf('local-two') }, ALL_LOCAL);
  assert.deepEqual({ ...kindsOf('local-three') }, ALL_LOCAL);
});

test('U19 profiles (spec 10.9 bullet 2): a local preset has no cloud kind for any role', () => {
  for (const name of ['local-two', 'local-three']) {
    for (const role of ROLES) assert.equal(kindsOf(name)[role], 'local', `${name} ${role}`);
  }
});

test('U19 profiles (spec 10.2 bullet 11, spec 4): the gauge kind follows the triage kind in every preset', () => {
  for (const name of ['cloud', 'local-two', 'local-three']) {
    assert.equal(kindsOf(name).gauge, kindsOf(name).triage, name);
  }
});

test('U19 profiles (spec 4 row Mixed, Navigator g): mixed takes exactly one kind per role from the setting', () => {
  const mixed = { triage: 'local', gauge: 'local', propose: 'cloud', code: 'local' };
  assert.deepEqual({ ...kindsOf('mixed', mixed) }, mixed);
  assert.ok(Object.isFrozen(kindsOf('mixed', mixed)));
  assert.deepEqual({ ...kindsOf('mixed', ALL_LOCAL) }, ALL_LOCAL, 'mixed with every role local is allowed');
  assert.throws(() => kindsOf('mixed'), TypeError, 'mixed needs kinds');
  assert.throws(() => kindsOf('mixed', { ...mixed, extra: 'local' }), TypeError);
  assert.throws(() => kindsOf('mixed', { triage: 'local', gauge: 'local', propose: 'local' }), TypeError);
  assert.throws(() => kindsOf('mixed', { ...mixed, propose: 'remote' }), TypeError);
  assert.throws(() => kindsOf('mixed', 'local'), TypeError);
});

test('U19 profiles: a preset takes no kinds, and an unknown profile throws TypeError', () => {
  assert.throws(() => kindsOf('cloud', ALL_CLOUD), TypeError, 'a preset takes no kinds');
  assert.throws(() => kindsOf('mixed-x'), TypeError);
  assert.throws(() => kindsOf(undefined), TypeError);
  assert.equal(profileProblem('mixed-x'), 'unknown profile');
  assert.equal(profileProblem('mixed'), null);
});

test('U19 checkNames (decision e): cloud needs only propose and gauge, distinct; triage and code may be absent', () => {
  assert.equal(checkNames('cloud', { propose: 'p', gauge: 'g' }), null);
  assert.equal(checkNames('cloud', { propose: 'p', gauge: 'g', triage: 't', code: 'c' }), null);
  assert.match(checkNames('cloud', { propose: 'p', gauge: 'p' }), /gauge model must differ/);
  assert.match(checkNames('cloud', { propose: 'p', gauge: 'g', triage: 'p' }), /triage model must differ/);
  assert.match(checkNames('cloud', { gauge: 'g' }), /propose model name/);
});

test('U19 checkNames (decision e): local-two needs triage and code; code is the propose model; triage differs from propose', () => {
  assert.equal(checkNames('local-two', { propose: 'work', gauge: 'small', triage: 'small', code: 'work' }), null);
  assert.match(checkNames('local-two', { propose: 'work', gauge: 'small', triage: 'small', code: 'other' }), /code model must be the propose model/);
  assert.match(checkNames('local-two', { propose: 'work', gauge: 'small', code: 'work' }), /triage model name/);
  assert.match(checkNames('local-two', { propose: 'work', gauge: 'small', triage: 'work', code: 'work' }), /triage model must differ/);
});

test('U19 checkNames (decision e): local-three needs triage and code; code is the triage model; triage differs from propose', () => {
  assert.equal(checkNames('local-three', { propose: 'large', gauge: 'small', triage: 'small', code: 'small' }), null);
  assert.match(checkNames('local-three', { propose: 'large', gauge: 'small', triage: 'small', code: 'large' }), /code model must be the triage model/);
  assert.match(checkNames('local-three', { propose: 'large', gauge: 'small', triage: 'large', code: 'large' }), /triage model must differ/);
  assert.match(checkNames('local-three', { propose: 'large', gauge: 'small', triage: 'small' }), /code model name/);
});

test('U19 checkNames (Navigator g): mixed has no sharing rule, but the two rules that hold everywhere still apply', () => {
  assert.equal(checkNames('mixed', { propose: 'p', gauge: 'g' }), null);
  assert.equal(checkNames('mixed', { propose: 'p', gauge: 'g', triage: 'x', code: 'p' }), null);
  assert.match(checkNames('mixed', { propose: 'p', gauge: 'p' }), /gauge model must differ/);
  assert.match(checkNames('mixed', { propose: 'p', gauge: 'g', triage: 'p' }), /triage model must differ/);
});

test('U19 checkNames: an unknown profile, a non-object or an empty name is refused, with a reason and no throw', () => {
  assert.equal(checkNames('mixed-x', { propose: 'p', gauge: 'g' }), 'unknown profile');
  assert.equal(checkNames('cloud', null), 'names must be a plain object');
  assert.match(checkNames('cloud', { propose: '', gauge: 'g' }), /propose model name/);
  assert.match(checkNames('cloud', { propose: 'p', gauge: 'g', triage: '' }), /triage model name/);
  assert.match(checkNames('cloud', { propose: 'p', gauge: 'g', code: 7 }), /code model name/);
});

test('U19 repositoryId (decision d): non-empty, no colon, no whitespace', () => {
  assert.equal(repositoryIdProblem('repo-a'), null);
  assert.equal(repositoryIdProblem('a_b.c'), null);
  assert.match(repositoryIdProblem(''), /non-empty/);
  assert.match(repositoryIdProblem(undefined), /non-empty/);
  assert.match(repositoryIdProblem('a:b'), /colon/);
  assert.match(repositoryIdProblem('a b'), /whitespace/);
  assert.match(repositoryIdProblem('a\tb'), /whitespace/);
  assert.match(repositoryIdProblem('a\nb'), /whitespace/);
});

test('U19 setting (spec 10.7 bullet 5): a plain object with only cloud, a list of known content classes with no repeat', () => {
  assert.equal(settingProblem({ cloud: [] }), null);
  assert.equal(settingProblem(SETTING), null);
  assert.match(settingProblem(null), /plain object/);
  assert.match(settingProblem({ cloud: [], local: [] }), /only a cloud key/);
  assert.match(settingProblem({ cloud: 'repository' }), /must be an array/);
  assert.match(settingProblem({ cloud: ['secrets'] }), /not known/);
  assert.match(settingProblem({ cloud: ['case', 'case'] }), /twice/);
  const sparse = [];
  sparse.length = 1;
  assert.match(settingProblem({ cloud: sparse }), /not known/);
});

test('U19 validateSetting (decision b, Navigator g): repositoryId, profile and setting; kinds only for mixed; each value checked', () => {
  const preset = { repositoryId: 'repo-a', profile: 'local-two', setting: { cloud: [] } };
  assert.equal(validateSetting(preset), null);
  const mixed = { repositoryId: 'repo-a', profile: 'mixed', setting: SETTING, kinds: { ...ALL_LOCAL, propose: 'cloud' } };
  assert.equal(validateSetting(mixed), null);
  assert.match(validateSetting({ ...preset, extra: 1 }), /no other key except kinds/);
  const { setting: _omitted, ...withoutSetting } = preset;
  assert.match(validateSetting(withoutSetting), /no other key except kinds/);
  assert.match(validateSetting({ ...preset, profile: 'mixed-x' }), /unknown profile/);
  assert.match(validateSetting({ ...preset, repositoryId: 'a:b' }), /colon/);
  assert.match(validateSetting({ ...preset, setting: { cloud: ['nope'] } }), /not known/);
  assert.match(validateSetting(null), /plain object/);
  assert.match(validateSetting({ ...mixed, kinds: undefined }), /kinds must be a plain object/);
  assert.match(validateSetting({ ...preset, kinds: ALL_LOCAL }), /preset profile takes no kinds/);
  assert.match(validateSetting({ repositoryId: 'repo-a', profile: 'mixed', setting: SETTING }), /mixed needs kinds/);
  assert.match(validateSetting({ ...mixed, kinds: { ...ALL_LOCAL, propose: 'remote' } }), /cloud' or 'local'/);
  assert.match(validateSetting({ ...mixed, kinds: { triage: 'local' } }), /exactly triage, gauge, propose and code/);
});

test('U19 settings case id (decision b): settings:<repositoryId>, built only from a valid id', () => {
  assert.equal(settingsCaseId('repo-a'), 'settings:repo-a');
  assert.throws(() => settingsCaseId('a:b'), TypeError);
  assert.throws(() => settingsCaseId(''), TypeError);
  assert.equal(isSettingsCaseId('settings:repo-a'), true);
  assert.equal(isSettingsCaseId('change-1'), false);
  assert.equal(isSettingsCaseId(undefined), false);
});
