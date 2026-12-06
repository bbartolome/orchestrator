// Policy rules (U14). Implements spec.md 8.4 (each policy rule has an identifier and a version; a rule only adds knowledge), 10.6 bullet 2
// (the policy version), bullet 5 (the same input and versions give the same facts), bullet 9 (the engine applies the priority between
// policy results) and the Navigator decisions of session a0fc6c9e604a42a2897607ecf72dc5f5 (a)-(e) and the scope challenge.
// Pure: no I/O, no clock, no model call, no randomness. The input is one fact graph, one overlay (the changes of one task case) and the
// scope lists of that case. A rule result is a new fact with trust class evidence and a justification. No rule changes a case.
//
// LIMITS:
// (1) The rule language is closed (decision d). A body has class atoms and the properties changes and dependsOn. A head produces
//     requiresTask, violates or the class BlockedWorkItem, and the kind of the rule must match its head. Any other atom is refused at
//     load with a TypeError. SWRL text is not parsed.
// (2) Membership (decision a): MigrationFile and ForbiddenFile come from the scope lists. TaskCase is the overlay's case. OpenWorkItem comes
//     from isA facts. dependsOn comes from fact triples. No indexer fact emits dependsOn or OpenWorkItem, so the block rule runs only over
//     caller-supplied facts. InScopeFile has no reader in U14 and is not a scope key (the scope challenge).
// (3) BlockedWorkItem, MigrationFile, TaskCase and OpenWorkItem are not classes of src/ontology.js. They are POLICY_CLASSES here until a
//     later unit declares them (spec 10.6 bullet 1 is not met for them).
// (4) The derive-a-risk rule of spec 8.4 is not shipped: ChangeCase does not exist (src/ontology.js names HighRiskCase).
// (5) There is no limit rule: HighImpactFile is the OWL axiom in src/ontology.js only (decision b).
// (6) The priority order (decision c) is the Navigator's choice. The spec names no order between policy results. The engine calls
//     orderPolicyResults later; U14 provides the function.
// (7) No port calls evaluatePolicyRules yet. U22 records POLICY_VERSION on each opening event (src/engine.js, appendEvent). The
//     evidence.rules_versions event is a vocabulary entry in src/engine.js; its per-inference write is a later unit (spec 10.6 bullet 2
//     is met for the opening event only).
// (8) A body class that no fact or list supplies (for example InScopeFile or HighImpactFile) reads isA facts and matches nothing. The
//     shipped rules use only the classes that have a source.
import { ONTOLOGY, validateOntology } from './ontology.js';
import { normalizePath } from './indexer.js';

// The policy rule set's version. It changes whenever a rule or the rank table changes (decisions c and d). evidence.rules_versions records it.
export const POLICY_VERSION = 'orchestrator-policy-1';

// Priority rank of a result kind. A lower number is a higher priority (spec.md 682 convention; decision c).
export const POLICY_RANK = Object.freeze({ violation: 1, block: 2, mandatory: 3 });

// Classes that the rules name and that src/ontology.js does not declare yet (LIMIT 3).
export const POLICY_CLASSES = Object.freeze(['BlockedWorkItem', 'MigrationFile', 'OpenWorkItem', 'TaskCase']);

const BODY_PROPERTIES = Object.freeze(['changes', 'dependsOn']);
// The kind that each head must have (LIMIT 1): a head property and a head class each fix the kind of their rule.
const HEAD_PROPERTY_KIND = Object.freeze({ requiresTask: 'mandatory', violates: 'violation' });
const HEAD_CLASS_KIND = Object.freeze({ BlockedWorkItem: 'block' });

const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const nonEmpty = (v) => typeof v === 'string' && v.length > 0;
const byText = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

// Freezes a value and everything reachable from it.
function deepFreeze(value) {
  if (value !== null && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const key of Reflect.ownKeys(value)) deepFreeze(value[key]);
  }
  return value;
}

// The policy rules as data (spec 8.4 examples; decisions a, b, c, d and e). Each has an id, a version, a kind for the priority, the rule text
// for traceability, a body of atoms and one head. A class atom is { class, var }. A property atom is { prop, subj, obj }.
export const POLICY_RULES = deepFreeze([
  {
    id: 'policy.mandatory-rollback',
    version: 1,
    kind: 'mandatory',
    text: 'TaskCase(?t) ^ changes(?t, ?f) ^ MigrationFile(?f) -> requiresTask(?t, WriteRollback)',
    body: [
      { class: 'TaskCase', var: '?t' },
      { prop: 'changes', subj: '?t', obj: '?f' },
      { class: 'MigrationFile', var: '?f' },
    ],
    head: { prop: 'requiresTask', subj: '?t', obj: 'WriteRollback' },
  },
  {
    id: 'policy.violation-forbidden-file',
    version: 1,
    kind: 'violation',
    text: 'TaskCase(?t) ^ changes(?t, ?f) ^ ForbiddenFile(?f) -> violates(?t, ScopePolicy)',
    body: [
      { class: 'TaskCase', var: '?t' },
      { prop: 'changes', subj: '?t', obj: '?f' },
      { class: 'ForbiddenFile', var: '?f' },
    ],
    head: { prop: 'violates', subj: '?t', obj: 'ScopePolicy' },
  },
  {
    id: 'policy.block-open-dependency',
    version: 1,
    kind: 'block',
    text: 'dependsOn(?w, ?p) ^ OpenWorkItem(?p) -> BlockedWorkItem(?w)',
    body: [
      { prop: 'dependsOn', subj: '?w', obj: '?p' },
      { class: 'OpenWorkItem', var: '?p' },
    ],
    head: { class: 'BlockedWorkItem', var: '?w' },
  },
]);

const isClassAtom = (atom) => isObject(atom) && Object.keys(atom).sort().join() === 'class,var';
const isPropAtom = (atom) => isObject(atom) && Object.keys(atom).sort().join() === 'obj,prop,subj';
const isVar = (v) => nonEmpty(v) && v.startsWith('?');

// The individuals that the ontology declares (DifferentIndividuals). A head constant must be one of them (decision e).
function declaredIndividuals(ontology) {
  return ontology.axioms.filter((a) => a.type === 'DifferentIndividuals').flatMap((a) => a.individuals);
}

// The rules when they are well formed, else a TypeError. Refuses any atom outside the closed set, a head outside the closed set, a kind
// that does not match its head, an unsafe head (a head variable that is not in the body would make a new individual), an undeclared head
// individual, a duplicate id, and an unknown kind.
export function validatePolicyRules(rules = POLICY_RULES, ontology = ONTOLOGY) {
  validateOntology(ontology);
  if (!Array.isArray(rules)) throw new TypeError('rules is an array');
  const individuals = declaredIndividuals(ontology);
  const classOk = (name) => ontology.classes.includes(name) || POLICY_CLASSES.includes(name);
  const ids = new Set();
  for (const rule of rules) {
    if (!isObject(rule) || !nonEmpty(rule.id)) throw new TypeError('a rule is an object with a non-empty id');
    if (ids.has(rule.id)) throw new TypeError(`rule id ${rule.id} is used twice`);
    ids.add(rule.id);
    if (!Number.isInteger(rule.version) || rule.version < 1) throw new TypeError(`${rule.id} has a version that is a positive integer`);
    if (!Object.hasOwn(POLICY_RANK, rule.kind)) throw new TypeError(`${rule.id} has a kind of violation, block or mandatory`);
    if (!nonEmpty(rule.text)) throw new TypeError(`${rule.id} has a non-empty text`);
    if (!Array.isArray(rule.body) || rule.body.length === 0) throw new TypeError(`${rule.id} has a non-empty body`);
    const bound = new Set();
    for (const atom of rule.body) {
      if (isClassAtom(atom)) {
        if (!classOk(atom.class) || !isVar(atom.var)) throw new TypeError(`${rule.id} has a class atom outside the closed set`);
        bound.add(atom.var);
      } else if (isPropAtom(atom) && BODY_PROPERTIES.includes(atom.prop) && isVar(atom.subj) && isVar(atom.obj)) {
        bound.add(atom.subj);
        bound.add(atom.obj);
      } else {
        throw new TypeError(`${rule.id} has a body atom outside the closed set (changes, dependsOn and class atoms)`);
      }
    }
    const { head } = rule;
    if (isClassAtom(head)) {
      if (!Object.hasOwn(HEAD_CLASS_KIND, head.class) || HEAD_CLASS_KIND[head.class] !== rule.kind) {
        throw new TypeError(`${rule.id} has a head class outside the closed set, or a kind that does not match its head`);
      }
      if (!isVar(head.var)) throw new TypeError(`${rule.id} has a head variable that is not a variable`);
      if (!bound.has(head.var)) throw new TypeError(`${rule.id} has an unsafe head: ${head.var} is not in the body`);
    } else if (isPropAtom(head) && Object.hasOwn(HEAD_PROPERTY_KIND, head.prop) && HEAD_PROPERTY_KIND[head.prop] === rule.kind
      && isVar(head.subj) && !isVar(head.obj)) {
      if (!bound.has(head.subj)) throw new TypeError(`${rule.id} has an unsafe head: ${head.subj} is not in the body`);
      if (!individuals.includes(head.obj)) throw new TypeError(`${rule.id} names ${head.obj}, which the ontology does not declare`);
    } else {
      throw new TypeError(`${rule.id} has a head outside the closed set, or a kind that does not match its head`);
    }
  }
  return rules;
}

// The paths of one scope list, normalized. A missing list is empty. Unknown keys are not read (the scope challenge).
function pathSet(scope, key) {
  if (!isObject(scope)) throw new TypeError('scope is an object');
  const items = scope[key] ?? [];
  if (!Array.isArray(items)) throw new TypeError(`scope.${key} is an array of paths`);
  return new Set(items.map((file) => normalizePath(file)));
}

// The forbidden paths of a scope. This is the one membership helper for ForbiddenFile: src/inference.js uses it for the contradiction check,
// and the violation rule reads it too (decision a). It reads only scope.forbidden, so the check does not depend on other keys.
export function forbiddenMembers(scope) {
  return pathSet(scope, 'forbidden');
}

// The scope lists of one case, as sets of normalized repo-relative paths (decision a): forbidden and migrations.
export function scopeMembers(scope) {
  return Object.freeze({ forbidden: forbiddenMembers(scope), migrations: pathSet(scope, 'migrations') });
}

function checkFacts(facts) {
  if (facts === null || typeof facts !== 'object') throw new TypeError('facts is a graph');
  if (facts.kind === 'hint') throw new TypeError('facts is a hint graph; hints are not an input to the policy rules (spec 10.6)');
  if (facts.kind !== 'fact') throw new TypeError("facts is a 'fact' graph");
  if (!Array.isArray(facts.triples)) throw new TypeError('facts has a triples array');
  if (facts.triples.some((t) => t.hint !== undefined)) throw new TypeError('facts has a triple with a hint; hints are not an input (spec 10.6)');
}

// The task case and its changes, from an overlay made by makeOverlay: a non-empty caseId and a changes array whose paths are normalized.
// The overlay's graph is optional; when it is given it must be of kind overlay and carry no hint. Absent overlay: no task case and no
// change. Any other shape is a TypeError.
function taskOf(overlay) {
  if (overlay === undefined || overlay === null) return { taskCases: new Set(), changes: [] };
  if (!isObject(overlay) || !nonEmpty(overlay.caseId) || !Array.isArray(overlay.changes)) {
    throw new TypeError('overlay is made by makeOverlay: it has a non-empty caseId and a changes array');
  }
  if (overlay.graph !== undefined) {
    if (!isObject(overlay.graph) || overlay.graph.kind !== 'overlay' || !Array.isArray(overlay.graph.triples)) {
      throw new TypeError("overlay.graph is an 'overlay' graph");
    }
    if (overlay.graph.triples.some((t) => t.hint !== undefined)) throw new TypeError('overlay has a triple with a hint; hints are not an input (spec 10.6)');
  }
  const changes = overlay.changes.map((change) => {
    if (!isObject(change)) throw new TypeError('a change is { path, content }');
    return [overlay.caseId, normalizePath(change.path)];
  });
  return { taskCases: new Set([overlay.caseId]), changes };
}

// The members of a class for one case. TaskCase is the overlay's case. MigrationFile and ForbiddenFile come from the scope lists.
// Any other class is read from isA facts.
function membersOf(cls, ctx) {
  if (cls === 'TaskCase') return ctx.taskCases;
  if (cls === 'MigrationFile') return ctx.scope.migrations;
  if (cls === 'ForbiddenFile') return ctx.scope.forbidden;
  return new Set(ctx.triples.filter((t) => t.p === 'isA' && t.o === cls).map((t) => t.s));
}

// The pairs of a property: changes are (task case, path) from the overlay; any other property is read from fact triples.
function pairsOf(prop, ctx) {
  if (prop === 'changes') return ctx.changes;
  return ctx.triples.filter((t) => t.p === prop).map((t) => [t.s, t.o]);
}

const consistent = (row, variable, value) => !row.has(variable) || row.get(variable) === value;

function withBindings(row, pairs) {
  const next = new Map(row);
  for (const [variable, value] of pairs) next.set(variable, value);
  return next;
}

// The rows that extend one row with one atom: a class atom binds its variable to a member, a property atom binds its two variables to a pair.
function extend(row, atom, ctx) {
  if (isClassAtom(atom)) {
    const members = membersOf(atom.class, ctx);
    if (row.has(atom.var)) return members.has(row.get(atom.var)) ? [row] : [];
    return [...members].sort(byText).map((member) => withBindings(row, [[atom.var, member]]));
  }
  return pairsOf(atom.prop, ctx)
    .filter(([s, o]) => consistent(row, atom.subj, s) && consistent(row, atom.obj, o) && (atom.subj !== atom.obj || s === o))
    .map(([s, o]) => withBindings(row, [[atom.subj, s], [atom.obj, o]]));
}

// Every row that satisfies the body, in the order of the atoms.
function bindingRows(body, ctx) {
  return body.reduce((rows, atom) => rows.flatMap((row) => extend(row, atom, ctx)), [new Map()]);
}

// The fact of one rule head under one row, with its justification: the rule id, its version and the bindings, in name order.
function resultOf(rule, row) {
  const { head } = rule;
  const subject = row.get(isClassAtom(head) ? head.var : head.subj);
  const fact = isClassAtom(head) ? { s: subject, p: 'isA', o: head.class } : { s: subject, p: head.prop, o: head.obj };
  const bindings = [...row.entries()].sort(([a], [b]) => byText(a, b)).map(([v, x]) => `${v} is ${x}`).join(', ');
  return Object.freeze({
    ...fact,
    trust: 'evidence',
    justification: `policy ${POLICY_VERSION} ${rule.id} v${rule.version}: ${bindings} (${rule.text})`,
    rule: rule.id,
    version: rule.version,
    kind: rule.kind,
  });
}

// The total order of results: the rank, then the rule id, the subject, the property, the object and the justification.
const byPriority = (a, b) =>
  POLICY_RANK[a.kind] - POLICY_RANK[b.kind]
  || byText(a.rule, b.rule)
  || byText(a.s, b.s)
  || byText(a.p, b.p)
  || byText(a.o, b.o)
  || byText(a.justification, b.justification);

// The policy results in the fixed priority: violation first, then block, then mandatory task (decision c). Within a kind the tiebreak is the
// rule id, then the subject, the property, the object and the justification. Two inputs that are equal on all of these keep their input
// order (the sort is stable); evaluatePolicyRules never produces two such results, because it keeps one per (rule, s, p, o). It returns
// a sorted copy: the input array is not changed, and no result is removed. The engine calls it when it applies the priority (spec 10.6
// bullet 9).
export function orderPolicyResults(results) {
  if (!Array.isArray(results)) throw new TypeError('results is an array');
  for (const result of results) {
    if (!isObject(result) || !Object.hasOwn(POLICY_RANK, result.kind)) throw new TypeError('a policy result has a kind of violation, block or mandatory');
  }
  return Object.freeze([...results].sort(byPriority));
}

// The policy results of one case slice: new facts with trust evidence and a justification, in priority order, one per (rule, s, p, o).
// facts is a 'fact' graph (its triples are read). overlay is the overlay of the task case from makeOverlay, or absent when there is none.
// scope holds the lists of scopeMembers. The shipped rule set (POLICY_RULES) is always the one evaluated, so POLICY_VERSION names it.
// Pure: the inputs are not changed, and the same inputs always give the same results.
export function evaluatePolicyRules({ facts, overlay, scope = {}, ontology = ONTOLOGY } = {}) {
  validatePolicyRules(POLICY_RULES, ontology);
  checkFacts(facts);
  const task = taskOf(overlay);
  const ctx = { triples: facts.triples, scope: scopeMembers(scope), taskCases: task.taskCases, changes: task.changes };
  const kept = new Map();
  for (const rule of POLICY_RULES) {
    for (const row of bindingRows(rule.body, ctx)) {
      const result = resultOf(rule, row);
      const key = JSON.stringify([rule.id, result.s, result.p, result.o]);
      const previous = kept.get(key);
      if (previous === undefined || result.justification < previous.justification) kept.set(key, result);
    }
  }
  return orderPolicyResults([...kept.values()]);
}
