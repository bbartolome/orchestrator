// Gauge verdict reader and model check. Pure: no module dependency, no I/O, no clock, no randomness, no network
// call. Implements spec.md 9.1 (the gauge is the triage role), 9.3 (a verdict has a reason and a quote; Not sure is
// never a pass), 10.2 bullet 11 (the triage model differs from the model it gauges) and 10.3 bullets 4 to 8 (the gauge
// gives no code verdict, examines one closed question per call, gives Yes, No or Not sure with a reason and a quote,
// and a verdict with no quote is Not sure). The engine calls these; the gauge model itself is behind a port.

export const VERDICTS = Object.freeze(['Yes', 'No', 'Not sure']);
const RAW_KEYS = Object.freeze(['verdict', 'reason', 'quote']);
// The reasons written when a verdict is downgraded to Not sure. Each is a non-empty text for the coach.
export const NO_QUOTE = 'no quote from the answer was given';
export const QUOTE_NOT_IN_ANSWER = 'the quote is not in the answer';
export const NO_REASON = 'no reason was given';

const nonEmpty = (v) => typeof v === 'string' && v.length > 0;
// A quote or a reason of only spaces counts as empty (owner's parent decision, U8): it gives no quote and no reason.
const hasText = (v) => typeof v === 'string' && v.trim().length > 0;

// True only for objects made by a literal, Object.create(null) or JSON.parse.
const isPlainObject = (v) => {
  if (v === null || typeof v !== 'object') return false;
  const proto = Object.getPrototypeOf(v);
  return proto === Object.prototype || proto === null;
};

// Every string value of an answer, at any depth. Keys are not answer text. A quote must be a substring of one of
// these values, never of a join of several, so a quote that spans two values is not in the answer.
export function answerStringsOf(value) {
  if (typeof value === 'string') return [value];
  if (Array.isArray(value)) return value.flatMap(answerStringsOf);
  if (value !== null && typeof value === 'object') return Object.values(value).flatMap(answerStringsOf);
  return [];
}

// Reads one raw gauge reply against the answer's strings. An unreadable reply returns { ok: false, problems }. A
// readable reply returns { ok: true, verdict, reason, quote, downgrade, rawVerdict }:
//  - verdict is Yes, No or Not sure after any downgrade. A Yes or No with no quote, with a quote that is not in the
//    answer, or with no reason is downgraded to Not sure, and downgrade says why. Not sure is never a pass.
//  - quote is the quote when it is usable, or null.
//  - reason is never empty: a downgrade or a Not sure with no reason gets a fixed reason text.
//  - rawVerdict is the verdict the model gave, before any downgrade.
// An extra key (such as pass or fail) makes the reply unreadable: a gauge gives no code verdict (spec 10.3 bullet 4).
export function readGaugeVerdict(raw, answerStrings) {
  if (!isPlainObject(raw)) return { ok: false, problems: ['reply must be a plain object with verdict, reason and quote'] };
  const problems = [];
  for (const key of Object.keys(raw)) {
    if (!RAW_KEYS.includes(key)) problems.push(`${key} is not a key of a gauge verdict`);
  }
  if (!VERDICTS.includes(raw.verdict)) problems.push('verdict must be Yes, No or Not sure');
  if (typeof raw.reason !== 'string') problems.push('reason must be a string');
  if (raw.quote !== undefined && typeof raw.quote !== 'string') problems.push('quote must be a string when present');
  if (problems.length > 0) return { ok: false, problems };

  const rawVerdict = raw.verdict;
  const quoteGiven = raw.quote ?? '';
  const quoteUsable = hasText(quoteGiven) && answerStrings.some((s) => s.includes(quoteGiven));
  let downgrade = null;
  if (rawVerdict !== 'Not sure') {
    if (!hasText(quoteGiven)) downgrade = NO_QUOTE;
    else if (!quoteUsable) downgrade = QUOTE_NOT_IN_ANSWER;
    else if (!hasText(raw.reason)) downgrade = NO_REASON;
  }
  const verdict = downgrade === null ? rawVerdict : 'Not sure';
  const reason = hasText(raw.reason) ? raw.reason : (downgrade ?? NO_REASON);
  return {
    ok: true,
    verdict,
    reason,
    quote: quoteUsable ? quoteGiven : null,
    downgrade,
    rawVerdict,
  };
}

// Returns why the gauge model and the propose model cannot be the same model, or null when they differ. A missing or
// empty id is a problem too: the check must have both ids before it can compare them (spec 10.2 bullet 11).
export function checkModelsDiffer(proposeModel, gaugeModel) {
  if (!nonEmpty(proposeModel) || !nonEmpty(gaugeModel)) return 'the propose and gauge model ids must be non-empty strings';
  return proposeModel === gaugeModel ? 'the gauge model must differ from the propose model (spec 10.2 bullet 11)' : null;
}

// Returns why a criterion may not go to the gauge, or null for a gauge criterion. A code criterion never gets a
// gauge verdict (spec 10.3 bullet 4).
export function gaugeProblem(criterion) {
  return criterion?.kind === 'gauge' ? null : 'only a gauge criterion is sent to the gauge (spec 10.3 bullet 4)';
}
