// Egress store (U19; spec 10.7 bullet 5; driver decisions a, b and f). A projection of the settings events of the record. It holds
// non-secret settings only: the profile and the egress setting of each repository. Pure: no I/O, no clock, no model call. The engine
// feeds it the settings events in seq order through apply. There is no other write path (spec 12.2 decision 2), so set does not exist.
//
// VOCABULARY (parent ruling, U19): settings.changed is a code vocabulary entry, the same way evidence.rules_versions was added (U14).
// It is not evidence and not a transition, so it creates no case: no state, no evidence, no reason record and no entry in a case list.
// Its payload is { repositoryId, profile, setting } and, for the mixed profile only, kinds (Navigator decision g). Its actor is the user
// only. Its case id is settings:<repositoryId>. The spec lists no event vocabulary, so the spec is not edited for it.
//
// LIMITS:
// (1) The store trusts the seq the record gives. apply refuses an event whose seq does not rise, so a replay in seq order is the only
//     path that changes a repository's entry.
// (2) One engine serves one repository (decision d). The store is not shared between two processes.

import { checkNoSecrets } from './data-control.js';
import { kindsOf, settingsCaseId, validateSetting } from './profiles.js';

export const SETTINGS_EVENT = 'settings.changed';

const isPlainObject = (v) => {
  if (v === null || typeof v !== 'object') return false;
  const proto = Object.getPrototypeOf(v);
  return proto === Object.prototype || proto === null;
};

// Returns why an event may not set a repository's settings, or null. The checks, in order: the type; the actor (the user only, with no
// other key); the payload shape and values (validateSetting); the case id (the settings case of the payload's repository); the secret
// check on the payload (U17). The secret check's result names the shape that matched, never the value.
export function settingsEventProblem(event) {
  if (!isPlainObject(event)) return 'event must be a plain object';
  if (event.type !== SETTINGS_EVENT) return `event type must be ${SETTINGS_EVENT}`;
  if (!isPlainObject(event.actor) || Object.keys(event.actor).join(',') !== 'kind' || event.actor.kind !== 'user') {
    return 'the actor of a settings event must be the user, with only a kind';
  }
  if (!isPlainObject(event.payload)) return 'payload must be a plain object';
  const shapeWhy = validateSetting(event.payload);
  if (shapeWhy !== null) return shapeWhy;
  if (event.caseId !== settingsCaseId(event.payload.repositoryId)) return 'caseId must be the settings case of the repository';
  const secret = checkNoSecrets(event.payload);
  if (secret !== null) return `payload refused by the secret check (${secret.pattern})`;
  return null;
}

// The store: get(repositoryId) returns a frozen { profile, setting, kinds } or undefined, and apply(event) returns { ok: true } or
// { ok: false, reason }. kinds is the kind of each role: a preset fills it from the preset table, and mixed takes it from the event. A
// refused event leaves the store as it was. The stored setting and kinds are frozen copies, so a later change to the caller's object
// changes nothing here.
export function createEgressStore() {
  const entries = new Map();

  function get(repositoryId) {
    const entry = entries.get(repositoryId);
    return entry === undefined ? undefined : entry.view;
  }

  function apply(event) {
    const why = settingsEventProblem(event);
    if (why !== null) return { ok: false, reason: why };
    if (!Number.isSafeInteger(event.seq) || event.seq < 1) return { ok: false, reason: 'seq must be a positive integer' };
    const { repositoryId, profile, setting } = event.payload;
    const prior = entries.get(repositoryId);
    if (prior !== undefined && event.seq <= prior.seq) {
      return { ok: false, reason: 'a settings event must have a seq above the one before it' };
    }
    const kinds = kindsOf(profile, event.payload.kinds);
    const copy = Object.freeze({
      profile,
      setting: Object.freeze({ cloud: Object.freeze(Array.from(setting.cloud)) }),
      kinds,
    });
    entries.set(repositoryId, { seq: event.seq, view: copy });
    return { ok: true };
  }

  return Object.freeze({ get, apply });
}
