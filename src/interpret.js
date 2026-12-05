// Interpretation of a free-text reply. Pure: no module dependency, no I/O, no clock, no randomness, no network or model
// call. Implements spec.md 6 (free text goes to the triage role; a low-confidence or empty mapping asks the user one
// question) and 7.2 (the triage role maps the text to a closed list of events with confidences; a high-confidence
// mapping applies one event). The engine calls these on the triage reply; the triage model itself is behind a port.

// A candidate passes when its confidence is greater than or equal to THRESHOLD. A placeholder for the owner.
export const THRESHOLD = 0.8;

// A lower number is a higher priority. Rank 2 is every approval transition. Two different eligible types with the same
// rank are ambiguous.
export const RANK = Object.freeze({
  amend: 0,
  reject: 1,
  'change.requirements_approved': 2,
  'change.plan_approved': 2,
  'change.accepted': 2,
});

// The fixed question text the user sees. It is never written by a model.
export const QUESTION_TEXT = 'I could not match your reply to one action for this change. Which action do you mean?';

export const REASON_TEXT = Object.freeze({
  'no candidate': 'Your reply did not name an action.',
  'below threshold': 'I am not sure which action you mean.',
  'ambiguous': 'Your reply names more than one action.',
  'malformed': 'Your reply could not be read.',
});

export const NO_ACTION_TEXT = 'No action can be taken from free text in this state.';

const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const validType = (t) => typeof t === 'string' && t.length > 0;
const validConfidence = (c) => typeof c === 'number' && Number.isFinite(c) && c >= 0 && c <= 1;
const hasExactKeys = (e) => {
  const keys = Object.keys(e).sort();
  return keys.length === 2 && keys[0] === 'confidence' && keys[1] === 'type';
};

// The closed list of events a free-text reply may map to, in the order amend, reject, then the approval (spec 7.2).
// No closure event is ever in a list. A state with no free-text action has an empty list.
export function closedEventsFor({ state, slotFilled }) {
  if (typeof state !== 'string' || state.length === 0) throw new TypeError('state must be a non-empty string');
  const filled = slotFilled === true;
  if (state === 'Intake') return ['change.accepted'];
  if (state === 'Define' && filled) return ['amend', 'reject', 'change.requirements_approved'];
  if (state === 'Plan' && filled) return ['amend', 'reject', 'change.plan_approved'];
  return [];
}

// Reads the triage reply. A reply that is not a list of candidates, or a candidate with an extra or missing key or with
// no valid type or confidence, is { ok: false, reason }. A type outside closedList is dropped, not malformed. A type
// listed twice among the kept candidates is refused.
export function parseInterpretation(reply, closedList) {
  if (!isObject(reply) || !Array.isArray(reply.candidates)) {
    return { ok: false, reason: 'the reply is not a list of candidates' };
  }
  for (const e of reply.candidates) {
    if (!isObject(e) || !hasExactKeys(e)) return { ok: false, reason: 'a candidate has an extra or missing key' };
    if (!validType(e.type) || !validConfidence(e.confidence)) {
      return { ok: false, reason: 'a candidate has no valid type or confidence' };
    }
  }
  const candidates = [];
  const dropped = [];
  const seen = new Set();
  for (const { type, confidence } of reply.candidates) {
    if (!closedList.includes(type)) {
      dropped.push(type);
      continue;
    }
    if (seen.has(type)) return { ok: false, reason: 'a type is listed twice' };
    seen.add(type);
    candidates.push({ type, confidence });
  }
  return { ok: true, candidates, dropped };
}

// Chooses one event from candidates (already filtered to the closed list). Returns { kind: 'apply', type, deferred } for
// a high-confidence mapping, or { kind: 'ask', reason } (a key of REASON_TEXT) when the engine asks one question.
// It throws only when a type has no rank, which is a caller error.
export function decide(candidates, threshold = THRESHOLD) {
  for (const c of candidates) {
    if (!Object.hasOwn(RANK, c.type)) throw new TypeError('no rank for ' + c.type);
  }
  if (candidates.length === 0) return { kind: 'ask', reason: 'no candidate' };

  let top = candidates[0];
  for (const c of candidates) {
    if (RANK[c.type] < RANK[top.type]) top = c;
  }
  if (top.confidence < threshold && candidates.some((c) => c !== top && c.confidence >= threshold)) {
    return { kind: 'ask', reason: 'below threshold' };
  }

  const eligible = candidates.filter((c) => c.confidence >= threshold);
  if (eligible.length === 0) return { kind: 'ask', reason: 'below threshold' };

  const best = Math.min(...eligible.map((c) => RANK[c.type]));
  const atBest = eligible.filter((c) => RANK[c.type] === best);
  if (atBest.length >= 2) return { kind: 'ask', reason: 'ambiguous' };

  const [winner] = atBest;
  return {
    kind: 'apply',
    type: winner.type,
    deferred: eligible.filter((c) => c !== winner).map((c) => c.type),
  };
}
