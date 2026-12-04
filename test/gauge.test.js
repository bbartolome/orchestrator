import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  NO_QUOTE,
  NO_REASON,
  QUOTE_NOT_IN_ANSWER,
  answerStringsOf,
  checkModelsDiffer,
  gaugeProblem,
  readGaugeVerdict,
} from '../src/gauge.js';

// Spec 9.1 (the gauge is the triage role), 9.3 (a verdict has a reason and a quote; Not sure is never a pass), 10.2
// bullet 11 (the gauge model differs from the propose model) and 10.3 bullets 4 to 8. Pure: no model call, no I/O.
const ANSWER = ['r1', 'The page loads within two seconds.', 'The login form shows an error.'];

describe('readGaugeVerdict (spec 9.3, 10.3 bullets 5 to 8): Yes, No or Not sure, with a reason and a quote', () => {
  it('a Yes with a quote that is in the answer is read as Yes', () => {
    const read = readGaugeVerdict({ verdict: 'Yes', reason: 'It is checkable.', quote: 'The page loads' }, ANSWER);
    assert.deepEqual(read, {
      ok: true,
      verdict: 'Yes',
      reason: 'It is checkable.',
      quote: 'The page loads',
      downgrade: null,
      rawVerdict: 'Yes',
    });
  });

  it('a No with a quote that is in the answer is read as No', () => {
    const read = readGaugeVerdict({ verdict: 'No', reason: 'two purposes', quote: 'login form' }, ANSWER);
    assert.equal(read.ok, true);
    assert.equal(read.verdict, 'No');
    assert.equal(read.quote, 'login form');
    assert.equal(read.downgrade, null);
  });

  it('a Not sure keeps its reason and needs no quote; it is never a pass', () => {
    const read = readGaugeVerdict({ verdict: 'Not sure', reason: 'unclear wording' }, ANSWER);
    assert.deepEqual(read, {
      ok: true,
      verdict: 'Not sure',
      reason: 'unclear wording',
      quote: null,
      downgrade: null,
      rawVerdict: 'Not sure',
    });
  });

  it('a Yes with an empty quote is downgraded to Not sure (spec 10.3 bullet 7)', () => {
    const read = readGaugeVerdict({ verdict: 'Yes', reason: 'fine', quote: '' }, ANSWER);
    assert.equal(read.verdict, 'Not sure');
    assert.equal(read.downgrade, NO_QUOTE);
    assert.equal(read.rawVerdict, 'Yes');
    assert.equal(read.quote, null);
  });

  it('a No with no quote key at all is downgraded to Not sure, and keeps the reason the model gave', () => {
    const read = readGaugeVerdict({ verdict: 'No', reason: 'two purposes' }, ANSWER);
    assert.equal(read.verdict, 'Not sure');
    assert.equal(read.downgrade, NO_QUOTE);
    assert.equal(read.reason, 'two purposes');
  });

  it('a Yes with no quote and no reason gets the fixed no-quote reason, never an empty reason', () => {
    const read = readGaugeVerdict({ verdict: 'Yes', reason: '' }, ANSWER);
    assert.equal(read.verdict, 'Not sure');
    assert.equal(read.reason, NO_QUOTE);
  });

  it('a quote that is not in the answer is downgraded to Not sure (spec 10.3 bullet 7)', () => {
    const read = readGaugeVerdict({ verdict: 'No', reason: 'scope', quote: 'Something the answer never said' }, ANSWER);
    assert.equal(read.verdict, 'Not sure');
    assert.equal(read.downgrade, QUOTE_NOT_IN_ANSWER);
    assert.equal(read.quote, null);
    assert.equal(read.rawVerdict, 'No');
  });

  it('a quote that spans two answer values is not in the answer, because it must lie in one value', () => {
    const read = readGaugeVerdict({ verdict: 'Yes', reason: 'ok', quote: 'r1The page' }, ANSWER);
    assert.equal(read.verdict, 'Not sure');
    assert.equal(read.downgrade, QUOTE_NOT_IN_ANSWER);
  });

  it('a No with an empty reason is downgraded to Not sure with the fixed no-reason text', () => {
    const read = readGaugeVerdict({ verdict: 'No', reason: '', quote: 'login form' }, ANSWER);
    assert.equal(read.verdict, 'Not sure');
    assert.equal(read.reason, NO_REASON);
    assert.equal(read.quote, 'login form');
  });

  it('a Yes with a usable quote and an empty reason is downgraded to Not sure with the fixed no-reason text (spec 10.3 bullet 6)', () => {
    const read = readGaugeVerdict({ verdict: 'Yes', reason: '', quote: 'login form' }, ANSWER);
    assert.equal(read.verdict, 'Not sure');
    assert.equal(read.downgrade, NO_REASON);
    assert.equal(read.reason, NO_REASON);
    assert.equal(read.rawVerdict, 'Yes');
    assert.equal(read.quote, 'login form');
  });

  it('a reason of only spaces counts as empty: a Yes is downgraded to Not sure with the no-reason text (spec 10.3 bullet 6)', () => {
    const read = readGaugeVerdict({ verdict: 'Yes', reason: '   ', quote: 'login form' }, ANSWER);
    assert.equal(read.verdict, 'Not sure');
    assert.equal(read.downgrade, NO_REASON);
    assert.equal(read.reason, NO_REASON);
  });

  it('a quote of only spaces counts as no quote: a Yes is downgraded to Not sure with the no-quote text (spec 10.3 bullet 6)', () => {
    const read = readGaugeVerdict({ verdict: 'Yes', reason: 'ok', quote: '  \t ' }, ANSWER);
    assert.equal(read.verdict, 'Not sure');
    assert.equal(read.downgrade, NO_QUOTE);
    assert.equal(read.quote, null);
  });

  it('an unknown verdict is an unreadable reply, not a pass', () => {
    const read = readGaugeVerdict({ verdict: 'Pass', reason: 'ok', quote: 'login form' }, ANSWER);
    assert.equal(read.ok, false);
    assert.deepEqual(read.problems, ['verdict must be Yes, No or Not sure']);
  });

  it('a pass or fail key is refused: a gauge gives no code verdict (spec 10.3 bullet 4)', () => {
    const read = readGaugeVerdict({ verdict: 'Yes', reason: 'ok', quote: 'login form', pass: true }, ANSWER);
    assert.equal(read.ok, false);
    assert.deepEqual(read.problems, ['pass is not a key of a gauge verdict']);
  });

  it('a reply that is not a plain object, or a non-string reason or quote, is unreadable', () => {
    assert.equal(readGaugeVerdict(null, ANSWER).ok, false);
    assert.equal(readGaugeVerdict(['Yes'], ANSWER).ok, false);
    assert.equal(readGaugeVerdict({ verdict: 'Yes', reason: 3, quote: 'login form' }, ANSWER).ok, false);
    assert.equal(readGaugeVerdict({ verdict: 'Yes', reason: 'ok', quote: 7 }, ANSWER).ok, false);
  });
});

describe('answerStringsOf (spec 9.3): the quote is checked against the answer text, not its keys', () => {
  it('collects every string value at any depth, and no keys or numbers', () => {
    const body = { requirements: [{ id: 'r1', text: 'The page loads.', n: 2 }], flag: true };
    assert.deepEqual(answerStringsOf(body), ['r1', 'The page loads.']);
  });

  it('a quote that is only a key of the answer is not in the answer', () => {
    const read = readGaugeVerdict({ verdict: 'Yes', reason: 'ok', quote: 'requirements' }, answerStringsOf({ requirements: [] }));
    assert.equal(read.verdict, 'Not sure');
    assert.equal(read.downgrade, QUOTE_NOT_IN_ANSWER);
  });
});

describe('checkModelsDiffer (spec 10.2 bullet 11): the gauge model differs from the propose model', () => {
  it('different ids pass (null)', () => {
    assert.equal(checkModelsDiffer('model-work', 'model-gauge'), null);
  });

  it('equal ids are refused', () => {
    assert.match(checkModelsDiffer('same-model', 'same-model'), /must differ from the propose model/);
  });

  it('a missing or empty id is refused, because the two ids cannot be compared', () => {
    assert.match(checkModelsDiffer(undefined, 'model-gauge'), /non-empty strings/);
    assert.match(checkModelsDiffer('model-work', ''), /non-empty strings/);
  });
});

describe('gaugeProblem (spec 10.3 bullet 4): a code criterion never goes to the gauge', () => {
  it('a gauge criterion passes (null)', () => {
    assert.equal(gaugeProblem({ id: 'plan_verifiable', kind: 'gauge' }), null);
  });

  it('a code criterion is refused', () => {
    assert.match(gaugeProblem({ id: 'plan_no_cycles', kind: 'code' }), /only a gauge criterion/);
  });

  it('a missing criterion is refused', () => {
    assert.match(gaugeProblem(undefined), /only a gauge criterion/);
  });
});
