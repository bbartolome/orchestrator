// Code graph (U12; spec 8.2, 8.3, 10.5). Pure: no I/O, no clock, no model call. No randomness.
// A graph is a set of triples { s, p, o }. Its canonical form is sorted and free of exact duplicates, and its revision is the
// SHA-256 of that form, so the same triples in any order give the same revision. A hint flag is part of a triple's identity:
// a hint triple and the same triple without the flag are two triples.
//
// LIMITS: none of its own. The fact vocabulary and its limits are in indexer.js (U12).

import { createHash } from 'node:crypto';

export const GRAPH_KINDS = Object.freeze(['fact', 'evidence', 'hint', 'overlay', 'case-state']);

const isNonEmptyString = (v) => typeof v === 'string' && v.length > 0;

// A triple is { s, p, o }: s and p are non-empty strings, o is a non-empty string or a finite number. hint, when present, is true.
function checkTriple(t) {
  if (t === null || typeof t !== 'object') throw new TypeError('a triple is an object { s, p, o }');
  if (!isNonEmptyString(t.s) || !isNonEmptyString(t.p)) throw new TypeError('a triple needs non-empty string s and p');
  if (!isNonEmptyString(t.o) && !Number.isFinite(t.o)) throw new TypeError('a triple o is a non-empty string or a finite number');
  if (t.hint !== undefined && t.hint !== true) throw new TypeError('a triple hint, when present, is true');
}

// The canonical form: a new frozen array of frozen triples, sorted by JSON.stringify([s, p, o]) (with the hint flag in the key
// when it is set), exact duplicates removed. The input is not changed.
export function canonicalTriples(triples) {
  if (!Array.isArray(triples)) throw new TypeError('triples is an array');
  const byKey = new Map();
  for (const t of triples) {
    checkTriple(t);
    const hinted = t.hint === true;
    const key = JSON.stringify(hinted ? [t.s, t.p, t.o, true] : [t.s, t.p, t.o]);
    if (!byKey.has(key)) {
      byKey.set(key, Object.freeze(hinted ? { s: t.s, p: t.p, o: t.o, hint: true } : { s: t.s, p: t.p, o: t.o }));
    }
  }
  const sorted = [...byKey].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return Object.freeze(sorted.map(([, triple]) => triple));
}

// The revision: lowercase hex SHA-256 of the canonical form.
export function graphRevision(triples) {
  return createHash('sha256').update(JSON.stringify(canonicalTriples(triples))).digest('hex');
}

// A source is a label. A local path is never stored in a graph.
const isLocalPath = (source) => source.startsWith('/') || source.includes('/Users/') || source.includes('/home/');

// A frozen graph of one kind. For kind 'hint' every triple gets hint: true; for other kinds no triple carries a hint key.
// The input is not changed.
export function makeGraph({ name, kind, source, triples = [] }) {
  if (!isNonEmptyString(name)) throw new TypeError('name is a non-empty string');
  if (!GRAPH_KINDS.includes(kind)) throw new TypeError(`kind is one of ${GRAPH_KINDS.join(', ')}`);
  if (!isNonEmptyString(source) || isLocalPath(source)) throw new TypeError('source is a label with no local path');
  const checked = canonicalTriples(triples);
  const stored = canonicalTriples(checked.map(({ s, p, o }) => (kind === 'hint' ? { s, p, o, hint: true } : { s, p, o })));
  return Object.freeze({ name, kind, source, revision: graphRevision(stored), triples: stored });
}

// True only for a hint graph.
export function isHintGraph(graph) {
  if (graph === null || typeof graph !== 'object') throw new TypeError('graph is an object');
  return graph.kind === 'hint';
}
