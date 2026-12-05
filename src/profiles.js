// Profiles (U19; spec.md 4 and 10.9). A profile is a setting. It gives each engine role a kind (cloud or local). The names come from the
// caller (ports.models). Pure: no I/O, no clock, no model call, no randomness.
//
// Four profiles. The three presets (cloud, local-two, local-three) fill their kinds from the table PRESETS. The fourth, mixed (spec 4 table,
// row Mixed), takes one kind per role from the setting event itself (payload key kinds, Navigator decision g).
//
// Decisions (driver record of the Navigator's answers, session 5ada05d388b04de48bcf1935efe207da):
// (e) the profile decides each role's kind and the sharing rule; the caller decides the names. checkNames refuses a name set that breaks
//     the rule. The gauge name must differ from the propose name in every profile (the rule of checkModelsDiffer in gauge.js).
// (b, f) validateSetting checks the payload of a settings.changed event: { repositoryId, profile, setting } and, for mixed only, kinds.
// (d) a repository id is a non-empty string with no colon and no whitespace, because the settings case id is built from it.
// (g) mixed: kinds is a plain object with exactly triage, gauge, propose and code, each 'cloud' or 'local'. A preset takes no kinds.
//
// VOCABULARY (parent ruling, U19): settings.changed is a code vocabulary entry (see src/egress-store.js). Its payload is
// { repositoryId, profile, setting, kinds? }. kinds is present only for mixed.
//
// LIMITS:
// (1) The gauge kind follows the triage kind in the presets, because the gauge is part of the triage role (spec 4 parts table). In mixed the
//     two kinds are set separately, as the spec 4 row allows.
// (2) mixed has no sharing rule beyond the two that hold in every profile (triage and gauge each differ from propose). The spec does not
//     give a sharing rule for mixed, so none is invented (Navigator g, UNVERIFIED).
// (3) A name that a profile needs and that is missing is refused. A name that is not needed may be absent.

import { CONTENT_CLASSES, MODEL_ROLES } from './data-control.js';

const nonEmpty = (v) => typeof v === 'string' && v.length > 0;

const isPlainObject = (v) => {
  if (v === null || typeof v !== 'object') return false;
  const proto = Object.getPrototypeOf(v);
  return proto === Object.prototype || proto === null;
};

// The profile names. 'cloud' is the default (spec 4). Frozen.
export const PROFILE_NAMES = Object.freeze(['cloud', 'local-two', 'local-three', 'mixed']);

// The presets: the kind of each engine role. Frozen. Mixed is not a preset: its kinds come from the setting.
export const PRESETS = Object.freeze({
  cloud: Object.freeze({ triage: 'cloud', gauge: 'cloud', propose: 'cloud', code: 'cloud' }),
  'local-two': Object.freeze({ triage: 'local', gauge: 'local', propose: 'local', code: 'local' }),
  'local-three': Object.freeze({ triage: 'local', gauge: 'local', propose: 'local', code: 'local' }),
});

// The kind values a role can take (spec 4 table).
export const KINDS = Object.freeze(['cloud', 'local']);

export const profileProblem = (profile) => (PROFILE_NAMES.includes(profile) ? null : 'unknown profile');

// The shape of a kinds object: exactly the four engine roles, each cloud or local. Returns the reason or null.
export function kindsShapeProblem(kinds) {
  if (!isPlainObject(kinds)) return 'kinds must be a plain object';
  if (Object.keys(kinds).sort().join(',') !== [...MODEL_ROLES].sort().join(',')) {
    return 'kinds must have exactly triage, gauge, propose and code';
  }
  if (!MODEL_ROLES.every((role) => KINDS.includes(kinds[role]))) return "each kind must be 'cloud' or 'local'";
  return null;
}

// The kind of each role under a profile, as a frozen object. A preset takes no kinds; mixed needs them. Throws TypeError when the
// combination is wrong, so a caller that has not validated gets a clear failure.
export function kindsOf(profile, kinds) {
  const why = profileProblem(profile);
  if (why !== null) throw new TypeError(why);
  if (profile === 'mixed') {
    const shape = kindsShapeProblem(kinds);
    if (shape !== null) throw new TypeError(shape);
    return Object.freeze({ triage: kinds.triage, gauge: kinds.gauge, propose: kinds.propose, code: kinds.code });
  }
  if (kinds !== undefined) throw new TypeError('a preset profile takes no kinds');
  return Object.freeze({ ...PRESETS[profile] });
}

// The names a profile needs. The presets local-two and local-three need all four; cloud and mixed need propose and gauge only.
const NEEDED = Object.freeze({
  cloud: Object.freeze(['propose', 'gauge']),
  mixed: Object.freeze(['propose', 'gauge']),
  'local-two': Object.freeze(['propose', 'gauge', 'triage', 'code']),
  'local-three': Object.freeze(['propose', 'gauge', 'triage', 'code']),
});

// Returns why a set of model names breaks a profile, or null. names is { propose, gauge, triage?, code? }. The rules: the gauge name
// differs from the propose name, and the triage name differs from the propose name (spec 10.2 bullet 11), in every profile;
// local-two: the code name is the propose name (one work model, spec 4); local-three: the code name is the triage name (the small model,
// spec 4). mixed and cloud have no sharing rule beyond the two that hold everywhere.
export function checkNames(profile, names) {
  if (profileProblem(profile) !== null) return 'unknown profile';
  if (!isPlainObject(names)) return 'names must be a plain object';
  for (const role of NEEDED[profile]) {
    if (!nonEmpty(names[role])) return `the ${role} model name must be a non-empty string`;
  }
  for (const role of ['triage', 'code']) {
    if (names[role] !== undefined && !nonEmpty(names[role])) return `the ${role} model name must be a non-empty string`;
  }
  if (names.gauge === names.propose) return 'the gauge model must differ from the propose model (spec 10.2 bullet 11)';
  if (names.triage !== undefined && names.triage === names.propose) {
    return 'the triage model must differ from the propose model (spec 10.2 bullet 11)';
  }
  if (profile === 'local-two' && names.code !== names.propose) return 'local-two: the code model must be the propose model (spec 4)';
  if (profile === 'local-three' && names.code !== names.triage) return 'local-three: the code model must be the triage model (spec 4)';
  return null;
}

// A repository id: a non-empty string with no colon and no whitespace (decision d). Returns the reason or null.
export function repositoryIdProblem(id) {
  if (!nonEmpty(id)) return 'repositoryId must be a non-empty string';
  if (/[:\s]/.test(id)) return 'repositoryId must have no colon and no whitespace';
  return null;
}

// The egress setting: a plain object whose only key is cloud, a list of known content classes with no repeat (spec 10.7 bullet 5).
export function settingProblem(setting) {
  if (!isPlainObject(setting)) return 'setting must be a plain object';
  if (!Object.keys(setting).every((key) => key === 'cloud')) return 'setting has only a cloud key';
  if (!Array.isArray(setting.cloud)) return 'setting.cloud must be an array';
  const list = Array.from(setting.cloud);
  if (!list.every((c) => CONTENT_CLASSES.includes(c))) return 'setting.cloud lists a content class that is not known';
  if (new Set(list).size !== list.length) return 'setting.cloud lists a content class twice';
  return null;
}

// The payload of a settings.changed event: exactly repositoryId, profile and setting, and kinds only for mixed (decision g). Returns the
// reason or null. It needs no names: the names are checked by checkNames, where they are known.
export function validateSetting(payload) {
  if (!isPlainObject(payload)) return 'payload must be a plain object';
  const required = ['profile', 'repositoryId', 'setting'];
  const hasKinds = Object.hasOwn(payload, 'kinds');
  const allowed = hasKinds ? [...required, 'kinds'] : required;
  if (!required.every((key) => Object.hasOwn(payload, key)) || !Object.keys(payload).every((key) => allowed.includes(key))) {
    return 'payload must have repositoryId, profile and setting, and no other key except kinds';
  }
  const idWhy = repositoryIdProblem(payload.repositoryId);
  if (idWhy !== null) return idWhy;
  const profileWhy = profileProblem(payload.profile);
  if (profileWhy !== null) return profileWhy;
  if (payload.profile === 'mixed' && !hasKinds) return 'mixed needs kinds';
  if (payload.profile !== 'mixed' && hasKinds) return 'a preset profile takes no kinds';
  if (hasKinds) {
    const kindsWhy = kindsShapeProblem(payload.kinds);
    if (kindsWhy !== null) return kindsWhy;
  }
  return settingProblem(payload.setting);
}

// The prefix of the settings case id. A settings event sits on settings:<repositoryId>, which is not a work case (decision b).
export const SETTINGS_PREFIX = 'settings:';

export const settingsCaseId = (repositoryId) => {
  const why = repositoryIdProblem(repositoryId);
  if (why !== null) throw new TypeError(why);
  return `${SETTINGS_PREFIX}${repositoryId}`;
};

export const isSettingsCaseId = (caseId) => typeof caseId === 'string' && caseId.startsWith(SETTINGS_PREFIX);
