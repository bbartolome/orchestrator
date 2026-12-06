// Sessions (U20; spec.md sections 7.6 and 10.8). A session attaches to at most one change case at a time. Pure: no I/O, no clock, no
// model call. The engine (src/engine.js) reads and writes the events; this module holds the vocabulary, the binding, the changes-since
// fold and the summary shape.
//
// VOCABULARY (U20; Navigator ruling S1, option A; parent claim condition 1). session.attached and session.detached are code vocabulary
// entries, the same way settings.changed is in src/egress-store.js. Each payload is exactly { sessionId, caseId }. Neither is a transition
// or evidence: each creates no state and no case, and triggers no rule run. The actor is the user only (Navigator ruling). The spec lists
// no event vocabulary, so the spec is not edited for these.
//
// STREAM AND BINDING (Navigator ruling, binding option A). A session's events live in its own stream, whose case id is session:<sessionId>.
// The binding is the caseId of the last session event in that stream. A session.detached ends the binding.
//
// CHANGES SINCE THE LAST SESSION (spec 7.6; Navigator ruling, changes-since option B). The boundary is the global record index of the last
// session.detached that names the case, in any session stream. An attach with no detach is not a boundary. With no boundary, every event of
// the case is listed and the result says bounded false (parent condition 1). The global index is the append order of the record, not a clock.
// U24: the list also holds the events of the change case's direct child task cases, merged in record order and cut at the same boundary
// (changesWithChildren). A child task case has no cursor of its own: the cursor is the change case's.
//
// LIMITS (each is owned by a later unit or is a recorded limit):
// (1) The summary carries the state, the closure reason, the open child count and the child states. It does not carry slot contents; the
//     viewer is U21.
// (2) The block justification is in src/case-state.js (blockJustification). The inference service is not wired, so it is read from the
//     events only (a recorded limit, Navigator ruling for U20).

import { checkNoSecrets } from './data-control.js';
import { isSettingsCaseId } from './profiles.js';

export const SESSION_PREFIX = 'session:';
export const SESSION_ATTACHED = 'session.attached';
export const SESSION_DETACHED = 'session.detached';
export const SESSION_EVENT_TYPES = Object.freeze([SESSION_ATTACHED, SESSION_DETACHED]);

const PAYLOAD_KEYS = 'caseId,sessionId';

const isPlainObject = (v) => {
  if (v === null || typeof v !== 'object') return false;
  const proto = Object.getPrototypeOf(v);
  return proto === Object.prototype || proto === null;
};

const nonEmpty = (v) => typeof v === 'string' && v.length > 0;

// Returns why a sessionId may not name a session, or null. Same rule as a repository id: non-empty, no colon, no whitespace.
export function sessionIdProblem(sessionId) {
  if (!nonEmpty(sessionId)) return 'sessionId must be a non-empty string';
  if (/[:\s]/.test(sessionId)) return 'sessionId must have no colon and no whitespace';
  return null;
}

// The case id of a session's own stream. Throws a TypeError for an invalid sessionId, as settingsCaseId does.
export function sessionCaseId(sessionId) {
  const why = sessionIdProblem(sessionId);
  if (why !== null) throw new TypeError(why);
  return `${SESSION_PREFIX}${sessionId}`;
}

export const isSessionCaseId = (caseId) => typeof caseId === 'string' && caseId.startsWith(SESSION_PREFIX);

// Returns why an event may not be a session event, or null. The checks, in order: a plain object; the type; the actor (the user only,
// with only a kind); the payload (exactly sessionId and caseId, both non-empty, and the caseId is not a settings or session stream); the
// event's case id (the session's own stream); the secret check on the payload (U17). The secret check names the shape, never the value.
export function sessionEventProblem(event) {
  if (!isPlainObject(event)) return 'event must be a plain object';
  if (!SESSION_EVENT_TYPES.includes(event.type)) return `event type must be ${SESSION_ATTACHED} or ${SESSION_DETACHED}`;
  if (!isPlainObject(event.actor) || Object.keys(event.actor).join(',') !== 'kind' || event.actor.kind !== 'user') {
    return 'the actor of a session event must be the user, with only a kind';
  }
  if (!isPlainObject(event.payload)) return 'payload must be a plain object';
  if (Object.keys(event.payload).sort().join(',') !== PAYLOAD_KEYS) return 'payload is exactly sessionId and caseId';
  const idWhy = sessionIdProblem(event.payload.sessionId);
  if (idWhy !== null) return idWhy;
  const { caseId } = event.payload;
  if (!nonEmpty(caseId)) return 'caseId must be a non-empty string';
  if (isSettingsCaseId(caseId) || isSessionCaseId(caseId)) return 'caseId must name a change case, not a settings or session stream';
  if (event.caseId !== sessionCaseId(event.payload.sessionId)) return 'caseId must be the session stream of the payload sessionId';
  const secret = checkNoSecrets(event.payload);
  if (secret !== null) return `payload refused by the secret check (${secret.pattern})`;
  return null;
}

// The binding of a session: the caseId that its last session event attaches it to, or null when it has none or was detached. A pure fold
// over the events of one session stream, in order.
export function bindingOf(streamEvents) {
  const last = streamEvents.at(-1);
  if (last === undefined || last.type === SESSION_DETACHED) return null;
  return last.payload.caseId;
}

// The global record index of the last session.detached that names caseId, in any session stream, or null when there is none. The entries
// are { event, index } of the whole record in append order.
export function detachBoundary(entries, caseId) {
  let boundary = null;
  for (const { event, index } of entries) {
    if (event.type === SESSION_DETACHED && isSessionCaseId(event.caseId) && event.payload.caseId === caseId) boundary = index;
  }
  return boundary;
}

// The changes since the last session of a case (spec 7.6). caseEntries are { event, index } of the case's own events in append order.
// With no boundary (bounded false) every event of the case is listed, and since is null: the result says so, and it is not a guess.
export function changesSince(caseEntries, boundary) {
  const bounded = boundary !== null;
  const listed = bounded ? caseEntries.filter(({ index }) => index > boundary) : caseEntries;
  return Object.freeze({
    bounded,
    since: bounded ? boundary : null,
    events: listed.map(({ event, index }) => Object.freeze({
      recordIndex: index,
      seq: event.seq,
      type: event.type,
      actor: Object.freeze({ ...event.actor }),
    })),
  });
}

// The changes list of a change case with its child task cases (U24; spec 7.6; Navigator plan step S3, option B). parts holds one entry per
// case, { caseId, entries }, where entries are { event, index } of that case's events in append order. The first part is the change case;
// the others are its direct child task cases, and only those (the engine chooses them). THE CURSOR (parent condition 1): a session detaches
// only from the change case, so a child task case has no cursor of its own. Every part is cut at the same boundary, the boundary of the change
// case: the last session.detached that names it, by global record index. A child event at or before that index is not listed; one after it is.
// Each listed event carries its caseId. The events are merged in global record order (the record index), so events of two children interleave
// by their index. A case that is not in parts is never listed.
export function changesWithChildren(parts, boundary) {
  const merged = parts
    .flatMap(({ caseId, entries }) => changesSince(entries, boundary).events.map((event) => ({ ...event, caseId })))
    .sort((a, b) => a.recordIndex - b.recordIndex);
  const bounded = boundary !== null;
  return Object.freeze({
    bounded,
    since: bounded ? boundary : null,
    events: Object.freeze(merged.map((event) => Object.freeze(event))),
  });
}

// The summary of a change case for an attach (spec 10.8 bullet 2). view is the engine's view of the case. children is a list of
// { caseId, state } for each child task case, where state is the child's state name.
export function summaryOf(view, children) {
  const { state, facts, caseId } = view;
  return Object.freeze({
    caseId,
    kind: state.kind,
    state: state.state,
    closure: state.state === 'Closed' ? state.closure.reason : null,
    openChildren: Number.isSafeInteger(facts?.openChildren) ? facts.openChildren : null,
    children: Object.freeze(children.map((c) => Object.freeze({ caseId: c.caseId, state: c.state }))),
  });
}
