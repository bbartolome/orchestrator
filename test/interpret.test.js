import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  NO_ACTION_TEXT,
  QUESTION_TEXT,
  REASON_TEXT,
  closedEventsFor,
  decide,
  parseInterpretation,
} from '../src/interpret.js';

// Spec 6 (free text goes to the triage role) and 7.2 (a closed list of events with confidences; a high-confidence mapping
// applies one event, a low-confidence or empty one asks one question). Pure: no model call, no I/O, no clock.
const CLOSED = ['amend', 'reject', 'change.requirements_approved'];
const CLOSURE = ['change.rejected', 'change.duplicate', 'change.withdrawn', 'change.not_feasible', 'change.outcome_accepted'];
const STATES = ['Intake', 'Define', 'Plan', 'Verify', 'Execute', 'Closed'];
const cand = (type, confidence) => ({ type, confidence });

describe('closedEventsFor (spec 7.2): the closed list per state', () => {
  it('Intake gives change.accepted', () => {
    assert.deepEqual(closedEventsFor({ state: 'Intake' }), ['change.accepted']);
  });

  it('Define with a filled slot gives amend, reject and the requirements approval', () => {
    assert.deepEqual(closedEventsFor({ state: 'Define', slotFilled: true }), ['amend', 'reject', 'change.requirements_approved']);
  });

  it('Define with an empty or undefined slot gives no events', () => {
    assert.deepEqual(closedEventsFor({ state: 'Define', slotFilled: false }), []);
    assert.deepEqual(closedEventsFor({ state: 'Define' }), []);
  });

  it('Plan with a filled slot gives amend, reject and the plan approval', () => {
    assert.deepEqual(closedEventsFor({ state: 'Plan', slotFilled: true }), ['amend', 'reject', 'change.plan_approved']);
  });

  it('Verify and Closed give no events', () => {
    assert.deepEqual(closedEventsFor({ state: 'Verify', slotFilled: true }), []);
    assert.deepEqual(closedEventsFor({ state: 'Closed', slotFilled: true }), []);
  });

  it('no closure event is in any state list', () => {
    for (const state of STATES) {
      for (const type of closedEventsFor({ state, slotFilled: true })) assert.ok(!CLOSURE.includes(type), type);
    }
  });

  it('a state that is not a non-empty string throws TypeError', () => {
    const error = { name: 'TypeError', message: 'state must be a non-empty string' };
    assert.throws(() => closedEventsFor({ state: '' }), error);
    assert.throws(() => closedEventsFor({ state: 3 }), error);
    assert.throws(() => closedEventsFor({}), error);
  });
});

describe('parseInterpretation (spec 7.2): a closed list, each confidence from 0 to 1', () => {
  it('a good reply with a closed type gives ok true and copies the candidates', () => {
    const input = { candidates: [cand('amend', 0.92)] };
    const read = parseInterpretation(input, CLOSED);
    assert.deepEqual(read, { ok: true, candidates: [cand('amend', 0.92)], dropped: [] });
    assert.notEqual(read.candidates[0], input.candidates[0]);
  });

  it('a type outside the closed list goes to dropped, not to candidates', () => {
    const read = parseInterpretation({ candidates: [cand('change.rejected', 0.9), cand('amend', 0.7)] }, CLOSED);
    assert.deepEqual(read, { ok: true, candidates: [cand('amend', 0.7)], dropped: ['change.rejected'] });
  });

  it('a confidence of 1.2, -0.1, NaN or the string 0.9 is refused', () => {
    const reason = 'a candidate has no valid type or confidence';
    for (const confidence of [1.2, -0.1, NaN, '0.9']) {
      assert.deepEqual(parseInterpretation({ candidates: [cand('amend', confidence)] }, CLOSED), { ok: false, reason });
    }
  });

  it('an empty or non-string type is refused', () => {
    const reason = 'a candidate has no valid type or confidence';
    assert.deepEqual(parseInterpretation({ candidates: [cand('', 0.9)] }, CLOSED), { ok: false, reason });
    assert.deepEqual(parseInterpretation({ candidates: [cand(7, 0.9)] }, CLOSED), { ok: false, reason });
  });

  it('a reply that is null, an array, or has no candidates array is refused', () => {
    const reason = 'the reply is not a list of candidates';
    assert.deepEqual(parseInterpretation(null, CLOSED), { ok: false, reason });
    assert.deepEqual(parseInterpretation([], CLOSED), { ok: false, reason });
    assert.deepEqual(parseInterpretation({}, CLOSED), { ok: false, reason });
    assert.deepEqual(parseInterpretation({ candidates: 'amend' }, CLOSED), { ok: false, reason });
  });

  it('a candidate with an extra key or a missing key is refused', () => {
    const reason = 'a candidate has an extra or missing key';
    assert.deepEqual(parseInterpretation({ candidates: [{ type: 'amend', confidence: 0.9, note: 'x' }] }, CLOSED), { ok: false, reason });
    assert.deepEqual(parseInterpretation({ candidates: [{ type: 'amend' }] }, CLOSED), { ok: false, reason });
  });

  it('a type listed twice among the kept candidates is refused', () => {
    const read = parseInterpretation({ candidates: [cand('amend', 0.9), cand('amend', 0.8)] }, CLOSED);
    assert.deepEqual(read, { ok: false, reason: 'a type is listed twice' });
  });

  it('empty candidates give ok true with empty arrays', () => {
    assert.deepEqual(parseInterpretation({ candidates: [] }, CLOSED), { ok: true, candidates: [], dropped: [] });
  });
});

describe('decide (spec 7.2, threshold 0.8): apply one event or ask one question', () => {
  it('an empty list asks with no candidate', () => {
    assert.deepEqual(decide([]), { kind: 'ask', reason: 'no candidate' });
  });

  it('amend 0.92 and an approval 0.88 apply amend and defer the approval', () => {
    assert.deepEqual(decide([cand('amend', 0.92), cand('change.requirements_approved', 0.88)]),
      { kind: 'apply', type: 'amend', deferred: ['change.requirements_approved'] });
  });

  it('a top-ranked amend at 0.5 asks below threshold, even when a lower-ranked approval at 0.9 clears it', () => {
    assert.deepEqual(decide([cand('amend', 0.5), cand('change.requirements_approved', 0.9)]),
      { kind: 'ask', reason: 'below threshold' });
  });

  it('an approval at 0.79 alone asks below threshold', () => {
    assert.deepEqual(decide([cand('change.requirements_approved', 0.79)]), { kind: 'ask', reason: 'below threshold' });
  });

  it('an approval at 0.8 alone applies, because the boundary passes', () => {
    assert.deepEqual(decide([cand('change.requirements_approved', 0.8)]),
      { kind: 'apply', type: 'change.requirements_approved', deferred: [] });
  });

  it('reject 0.85 and amend 0.85 apply amend and defer reject', () => {
    assert.deepEqual(decide([cand('reject', 0.85), cand('amend', 0.85)]), { kind: 'apply', type: 'amend', deferred: ['reject'] });
  });

  it('a candidate below the threshold is never deferred', () => {
    assert.deepEqual(decide([cand('amend', 0.92), cand('reject', 0.5)]), { kind: 'apply', type: 'amend', deferred: [] });
  });

  it('two approvals both at 0.9 ask ambiguous', () => {
    assert.deepEqual(decide([cand('change.requirements_approved', 0.9), cand('change.plan_approved', 0.9)]),
      { kind: 'ask', reason: 'ambiguous' });
  });

  it('a type with no rank throws TypeError, for any candidate and before the other rules', () => {
    assert.throws(() => decide([cand('change.rejected', 0.9)]), { name: 'TypeError', message: 'no rank for change.rejected' });
    assert.throws(() => decide([cand('amend', 0.1), cand('nope', 0.9)]), TypeError);
  });
});

describe('exported texts (spec 7.2): fixed text, never written by a model', () => {
  it('QUESTION_TEXT, NO_ACTION_TEXT and every REASON_TEXT are non-empty strings, and REASON_TEXT has four keys', () => {
    for (const text of [QUESTION_TEXT, NO_ACTION_TEXT, ...Object.values(REASON_TEXT)]) {
      assert.ok(typeof text === 'string' && text.length > 0, text);
    }
    assert.deepEqual(Object.keys(REASON_TEXT).sort(), ['ambiguous', 'below threshold', 'malformed', 'no candidate']);
  });
});
