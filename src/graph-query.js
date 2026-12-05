// Graph query port (U12; spec 8.3, 10.5). Pure: no I/O, no clock, no model call. No randomness.
// A case reads the fact graph of the base index, with its overlay's changes applied when it has one. The port takes no hint graph
// (spec 8.3): createGraphPort accepts only { index, overlays }.
//
// LIMITS:
// (1) Precedent and Constraint are not_built until the change-case history and the task-case scope are in the graph (U12).
// (2) integrateOverlay is not called by the engine; no integration event exists yet (U12).
// (3) hasFile answers from the base only.
// (4) A query result is known to the engine only when items are non-empty; an empty answer is a miss.

import { makeGraph } from './code-graph.js';
import { applyChanges, isIdentifierName, normalizePath } from './indexer.js';

export const GRAPH_QUERY_TOOLS = Object.freeze({
  graph_locate: { query: 'Locate', subject: 'symbol' },
  graph_impact: { query: 'Impact', subject: 'file' },
  graph_verify: { query: 'Verify', subject: 'file' },
  graph_precedent: { query: 'Precedent', subject: 'symbol' },
  graph_constraint: { query: 'Constraint', subject: 'file' },
  graph_risk: { query: 'Risk', subject: 'file' },
});

const REASON = Object.freeze({
  keys: 'the arguments must hold exactly one key, named by the subject kind',
  symbol: 'the symbol argument is not an identifier',
  file: 'the file argument is not a repo-relative path',
});
const NOT_BUILT = Object.freeze({
  Precedent: 'change-case history is not in the code graph (U12 limit)',
  Constraint: 'task-case scope is not in the code graph (U12 limit)',
});
const FILE_PREFIX = 'file:';
const SYMBOL_PREFIX = 'symbol:';

const isNonEmptyString = (v) => typeof v === 'string' && v.length > 0;
const byText = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
const fileNode = (path) => FILE_PREFIX + path;
const pathOf = (node) => node.slice(FILE_PREFIX.length);

// ---- Overlays ----

// A case's changes as an overlay { caseId, changes, graph }. Each path is normalized; a duplicate path is a TypeError.
export function makeOverlay(caseId, changes) {
  if (!isNonEmptyString(caseId)) throw new TypeError('caseId is a non-empty string');
  if (!Array.isArray(changes)) throw new TypeError('changes is an array');
  const paths = new Set();
  const copies = changes.map((change) => {
    if (change === null || typeof change !== 'object') throw new TypeError('a change is { path, content }');
    const path = normalizePath(change.path);
    if (paths.has(path)) throw new TypeError(`duplicate path: ${path}`);
    paths.add(path);
    if (change.content !== null && typeof change.content !== 'string') throw new TypeError('content is a string, or null to delete');
    return Object.freeze({ path, content: change.content });
  });
  const triples = copies.map(({ path, content }) => ({
    s: fileNode(path),
    p: 'changed',
    o: content === null ? 'deleted' : 'written',
  }));
  const graph = makeGraph({ name: `overlay:${caseId}`, kind: 'overlay', source: 'task case changes', triples });
  return Object.freeze({ caseId, changes: Object.freeze(copies), graph });
}

// The fact graph a case reads: the base graph without an overlay, else the base with the overlay's changes applied. Pure.
export function caseView(index, overlay) {
  if (overlay === undefined || overlay === null) return index.graph;
  return applyChanges(index, overlay.changes).graph;
}

// The index state after the overlay's changes. Not called by the engine (U12 limit: no integration event). Pure.
export function integrateOverlay(index, overlay) {
  return applyChanges(index, overlay.changes);
}

// ---- Reads over a graph ----

// Triples grouped by predicate, built once per graph. Graphs are frozen, so the cache never goes stale.
const groupsCache = new WeakMap();
function triplesOf(graph, p) {
  if (!groupsCache.has(graph)) {
    const groups = new Map();
    for (const t of graph.triples) {
      if (!groups.has(t.p)) groups.set(t.p, []);
      groups.get(t.p).push(t);
    }
    groupsCache.set(graph, groups);
  }
  return groupsCache.get(graph).get(p) ?? [];
}
const hasTriple = (graph, s, p, o) => triplesOf(graph, p).some((t) => t.s === s && t.o === o);
// The object of the first triple s p, or null when there is none.
const valueOf = (graph, s, p) => triplesOf(graph, p).find((t) => t.s === s)?.o ?? null;

// Every { file, symbol } whose file declares a symbol with this name. The symbol is the name as written.
function locate(graph, name) {
  const items = [];
  for (const t of triplesOf(graph, 'declares')) {
    const file = pathOf(t.s);
    if (t.o === `${SYMBOL_PREFIX}${file}#${name}`) items.push({ file, symbol: name });
  }
  return items.sort((a, b) => byText(a.file, b.file));
}

// The files that reach this file through imports links, at any depth: a reverse breadth-first search, cycle-safe.
function impact(graph, path) {
  const importers = new Map();
  for (const t of triplesOf(graph, 'imports')) {
    if (!importers.has(t.o)) importers.set(t.o, []);
    importers.get(t.o).push(t.s);
  }
  const start = fileNode(path);
  const seen = new Set([start]);
  const queue = [start];
  for (let i = 0; i < queue.length; i++) {
    for (const from of importers.get(queue[i]) ?? []) {
      if (!seen.has(from)) {
        seen.add(from);
        queue.push(from);
      }
    }
  }
  return queue.slice(1).map(pathOf).sort(byText);
}

// The TestFiles that import this file, with its testCount fact.
function verify(graph, path) {
  const node = fileNode(path);
  const items = triplesOf(graph, 'tests')
    .filter((t) => t.o === node && hasTriple(graph, t.s, 'isA', 'TestFile'))
    .map((t) => pathOf(t.s))
    .sort(byText);
  return { items, values: { testCount: valueOf(graph, node, 'testCount') } };
}

// The file itself when it is in the graph, with its fanIn and testCount facts.
function risk(graph, path) {
  const node = fileNode(path);
  const items = hasTriple(graph, node, 'isA', 'File') ? [path] : [];
  return { items, values: { fanIn: valueOf(graph, node, 'fanIn'), testCount: valueOf(graph, node, 'testCount') } };
}

function answer(query, graph, subject) {
  switch (query) {
    case 'Locate': return { items: locate(graph, subject), values: {} };
    case 'Impact': return { items: impact(graph, subject), values: {} };
    case 'Verify': return verify(graph, subject);
    case 'Risk': return risk(graph, subject);
  }
  throw new TypeError(`no answer for ${query}`);
}

// The reason the arguments are not valid for this subject kind, or null when they are. Never echoes a value.
function argumentProblem(subject, args) {
  if (args === null || typeof args !== 'object') return REASON.keys;
  const proto = Object.getPrototypeOf(args);
  if (proto !== Object.prototype && proto !== null) return REASON.keys;
  const keys = Reflect.ownKeys(args);
  if (keys.length !== 1 || keys[0] !== subject) return REASON.keys;
  const value = args[subject];
  if (subject === 'symbol') return isNonEmptyString(value) && isIdentifierName(value) ? null : REASON.symbol;
  if (!isNonEmptyString(value)) return REASON.file;
  try {
    normalizePath(value);
    return null;
  } catch {
    return REASON.file;
  }
}

// ---- Port ----

// The port over an index state and the case overlays (a Map from caseId to an overlay from makeOverlay). A case with no entry reads the base.
export function createGraphPort({ index, overlays = new Map() }) {
  if (index?.graph?.kind !== 'fact') throw new TypeError("index is an index state whose graph is a 'fact' graph");
  if (!(overlays instanceof Map)) throw new TypeError('overlays is a Map from caseId to overlay');
  // An overlay that deletes a path the base does not hold is a configuration error. It is found here, at construction, not on a query.
  for (const overlay of overlays.values()) {
    for (const change of overlay.changes) {
      if (change.content === null && !index.files.has(change.path)) {
        throw new TypeError('an overlay deletes a path that the base does not hold');
      }
    }
  }
  const base = index.graph;
  const views = new WeakMap();
  const viewOf = (overlay) => {
    if (overlay === undefined || overlay === null) return base;
    if (!views.has(overlay)) views.set(overlay, caseView(index, overlay));
    return views.get(overlay);
  };

  return Object.freeze({
    // Answers from the base index only (limit 3). A path that normalizePath rejects is false.
    hasFile(path) {
      try {
        normalizePath(path);
      } catch {
        return false;
      }
      return hasTriple(base, fileNode(path), 'isA', 'File');
    },

    query(caseId, tool, args) {
      if (typeof tool !== 'string' || !Object.hasOwn(GRAPH_QUERY_TOOLS, tool)) throw new TypeError('tool is one of GRAPH_QUERY_TOOLS');
      const { query, subject } = GRAPH_QUERY_TOOLS[tool];
      const problem = argumentProblem(subject, args);
      if (problem !== null) return Object.freeze({ status: 'rejected', query, reason: problem });
      if (Object.hasOwn(NOT_BUILT, query)) return Object.freeze({ status: 'not_built', query, reason: NOT_BUILT[query] });

      const overlay = overlays.get(caseId);
      const view = viewOf(overlay);
      const { items, values } = answer(query, view, args[subject]);
      const provenance = {
        base: { source: base.source, revision: base.revision },
        overlay: overlay ? { name: overlay.graph.name, revision: overlay.graph.revision } : null,
        view: view.revision,
      };
      return Object.freeze({ status: 'answered', query, items, values, provenance });
    },
  });
}
