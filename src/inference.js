// Inference (U13). Implements spec.md 8.1 (OWL stage), 8.3 (trust class evidence), 8.6 (consistency by contradiction) and 10.6.
// Pure: no I/O, no clock, no model call. No randomness. Input is facts, evidence, one overlay and the case state; a hint graph is refused.
//
// VOCABULARY (U25 Part B, parent ruling): evidence.inference is a code vocabulary entry written by the engine (see src/engine.js). Its payload is exactly { facts, versions }.
//
// LIMITS:
// (1) Only HighImpactFile is evaluated as a candidate class; the other four in src/ontology.js are named, not evaluated.
// (2) The fanIn limit 40 comes from the spec 8.4 example, not from spec 8.2; the number is in the EquivalentClasses axiom of this ontology version.
// (3) The consistency scope is supplied by the caller (slice.scope). No U13 source defines InScopeFile or ForbiddenFile membership (spec 8.2 row 5 has no source). With no forbidden list, check returns null, a vacuous pass.
// (4) overlay, evidence and caseState are validated and not read by any axiom in U13.
// (5) The ontology version is returned in the justification text. U22 records ONTOLOGY_VERSION on each opening event (src/engine.js,
//     appendEvent); the per-inference record is a later unit (spec 10.6 bullet 2 is met for the opening event only).
// (6) Axiom DifferentIndividuals declares WriteRollback and ScopePolicy (U14, spec 8.4). The policy rules are in src/policy-rules.js.
// (7) candidates() returns HighImpactFile members only; target is validated and not used (no TargetPackage facts).

import { ONTOLOGY, validateOntology } from './ontology.js';
import { POLICY_VERSION, forbiddenMembers } from './policy-rules.js';

const FILE_PREFIX = 'file:';
const isAbsent = (v) => v === undefined || v === null;
const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const byText = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
const byTriple = (a, b) => byText(a.s, b.s) || byText(a.p, b.p) || byText(a.o, b.o);

// A graph input of the given kind. A hint graph is refused by name (spec 10.6: hints are not an input), and no triple may carry a hint.
function checkGraph(graph, kind, label) {
  if (graph === null || typeof graph !== 'object') throw new TypeError(`${label} is a graph`);
  if (graph.kind === 'hint') throw new TypeError(`${label} is a hint graph; hints are not an input to inference (spec 10.6)`);
  if (graph.kind !== kind) throw new TypeError(`${label} is a '${kind}' graph`);
  if (!Array.isArray(graph.triples)) throw new TypeError(`${label} has a triples array`);
  if (graph.triples.some((t) => t.hint !== undefined)) throw new TypeError(`${label} has a triple with a hint; hints are not an input (spec 10.6)`);
}

// The graph of an overlay from makeOverlay (which has .graph), or the graph itself.
function overlayGraph(overlay) {
  if (overlay === null || typeof overlay !== 'object') throw new TypeError('overlay is an overlay or a graph');
  return Object.hasOwn(overlay, 'graph') ? overlay.graph : overlay;
}

function checkCaseState(caseState) {
  const proto = typeof caseState === 'object' && caseState !== null ? Object.getPrototypeOf(caseState) : undefined;
  if (proto !== Object.prototype && proto !== null) throw new TypeError('caseState is a plain object');
}

// EquivalentClasses(C, ObjectIntersectionOf(A, DataSomeValuesFrom(P, minExclusive L))), validated by ontology.js. A subject s that is isA A
// is in C when some finite value v of P on s has v > L. Each such value gives one candidate; infer keeps the smallest justification per (s, p, o).
function evaluateEquivalentClasses(axiom, version, facts) {
  const base = axiom.expression.operands.find((o) => typeof o === 'string');
  const restriction = axiom.expression.operands.find((o) => typeof o === 'object');
  const { property, facet: { minExclusive: limit } } = restriction;
  const members = new Set(facts.triples.filter((t) => t.p === 'isA' && t.o === base).map((t) => t.s));
  return facts.triples
    .filter((t) => t.p === property && members.has(t.s) && Number.isFinite(t.o) && t.o > limit)
    .map((t) => ({
      s: t.s,
      p: 'isA',
      o: axiom.class,
      trust: 'evidence',
      justification: `ontology ${version}: ${t.s} has ${property} ${t.o}, more than ${limit} (${axiom.class})`,
    }));
}

// The inferred facts of the input: { s, p, o, trust: 'evidence', justification }, sorted by (s, p, o), one per (s, p, o).
// A pure function of its input: the same input and the same ontology give the same result in any triple order.
export function infer({ facts, evidence, overlay, caseState, ontology = ONTOLOGY }) {
  validateOntology(ontology);
  checkGraph(facts, 'fact', 'facts');
  if (!isAbsent(evidence)) checkGraph(evidence, 'evidence', 'evidence');
  if (!isAbsent(overlay)) checkGraph(overlayGraph(overlay), 'overlay', 'overlay');
  if (!isAbsent(caseState)) checkCaseState(caseState);

  const best = new Map();
  for (const axiom of ontology.axioms) {
    if (axiom.type !== 'EquivalentClasses') continue;
    for (const item of evaluateEquivalentClasses(axiom, ontology.version, facts)) {
      const key = JSON.stringify([item.s, item.p, item.o]);
      const kept = best.get(key);
      if (kept === undefined || item.justification < kept.justification) best.set(key, item);
    }
  }
  return Object.freeze([...best.values()].sort(byTriple).map((item) => Object.freeze(item)));
}

// The distinct paths the proposal changes, in first-seen order. A proposed path is a model's answer, so it is not validated here:
// a path that normalizePath would reject is kept as written. A valid path is returned unchanged, so it compares equal to a
// normalized forbidden path; an invalid one cannot equal any, and plan_files_in_graph refuses it. This check never throws on it.
function proposedFiles(body) {
  if (!isObject(body) || !Array.isArray(body.workItems)) throw new TypeError('body is a plan body with a workItems array');
  const files = new Set();
  for (const item of body.workItems) {
    if (!isObject(item) || !Array.isArray(item.files)) throw new TypeError('a work item has a files array');
    for (const file of item.files) {
      if (typeof file !== 'string') throw new TypeError('a proposed file is a string');
      files.add(file);
    }
  }
  return [...files];
}

// The port that checks a proposal against the ontology before the user sees it (spec 8.6, 10.6). sliceFor(caseId) returns the slice of one case.
export function createOntologyPort({ ontology = ONTOLOGY, sliceFor }) {
  if (typeof sliceFor !== 'function') throw new TypeError('sliceFor is a function from a case id to its slice');
  validateOntology(ontology);
  // The contradiction is axiom DisjointClasses(InScopeFile, ForbiddenFile) of this ontology (spec 8.2 row 5).
  const disjoint = ontology.axioms.some(
    (a) => a.type === 'DisjointClasses' && a.classes.includes('InScopeFile') && a.classes.includes('ForbiddenFile'),
  );
  // The slice of one case and its inference (U25 Part B; spec 10.6 bullet 14). Shared by check and inferFor.
  const inferSlice = (caseId) => {
    const slice = sliceFor(caseId);
    if (isAbsent(slice)) throw new TypeError('no slice for case ' + caseId);
    const facts = infer({ facts: slice.facts, evidence: slice.evidence, overlay: slice.overlay, caseState: slice.caseState, ontology });
    return { slice, facts };
  };
  return Object.freeze({
    // Null when the proposal is consistent. Otherwise one justification for the contradictions, sorted by file and joined with '; '.
    // Synchronous, and it changes neither the slice nor the body.
    check(body, caseId) {
      // Runs the inference to check the kinds of the slice; its result does not change the check in U13.
      const { slice } = inferSlice(caseId);
      const proposed = proposedFiles(body);
      // The forbidden paths of the case: the membership helper shared with the policy rules (U14, decision a). It reads only scope.forbidden.
      const forbidden = forbiddenMembers(slice.scope ?? {});
      if (!disjoint) return null;
      // The proposal makes each file it changes an InScopeFile; a changed file that is forbidden is an InScopeFile and a ForbiddenFile.
      const clashes = proposed.filter((file) => forbidden.has(file)).sort(byText);
      if (clashes.length === 0) return null;
      return clashes
        .map((file) => `ontology ${ontology.version}: ${file} is a ForbiddenFile and an InScopeFile, since the proposal changes it; InScopeFile and ForbiddenFile are disjoint`)
        .join('; ');
    },
    // One inference use of one case (U25 Part B; spec 10.6 bullets 4, 5, 8 and 13): the inferred facts and the versions that made them. The engine
    // writes it as evidence.inference at the plan ontology check. Pure: the same slice and the same versions give the same result.
    inferFor(caseId) {
      const { facts } = inferSlice(caseId);
      return Object.freeze({ facts, versions: Object.freeze({ ontology: ontology.version, policy: POLICY_VERSION }) });
    },
  });
}

// The candidates of a plan slot (spec 8.6, "find the candidates"): the members of the candidate classes that U13 evaluates, each
// with its justification. In U13 that is HighImpactFile only (LIMIT 7). target is validated and not used: no TargetPackage facts exist.
// Pure. Returns a frozen list of { id, class, justification }, sorted by id; the id is the repo-relative path of the file.
export function candidates({ facts, evidence, overlay, caseState, ontology = ONTOLOGY, target }) {
  if (target !== undefined && target !== null && (typeof target !== 'string' || target.trim() === '')) {
    throw new TypeError('target is a non-empty string when given');
  }
  const items = infer({ facts, evidence, overlay, caseState, ontology })
    .filter((item) => item.p === 'isA' && item.o === 'HighImpactFile')
    .map((item) => {
      // The id is the path after 'file:'. The indexer writes every File subject with that prefix (indexer.js fileNode); a subject
      // without it would give a wrong id, so it is refused here rather than returned.
      if (!item.s.startsWith(FILE_PREFIX)) throw new TypeError(`a File subject has no '${FILE_PREFIX}' prefix: ${item.s}`);
      return Object.freeze({ id: item.s.slice(FILE_PREFIX.length), class: item.o, justification: item.justification });
    });
  return Object.freeze(items);
}
