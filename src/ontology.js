// Ontology (U13). Implements spec.md 8.2 (refinements) and 10.6 (ontology and policy reasoning). Pure: no I/O, no clock, no model call. No randomness.
// The ontology is a JS data module that uses OWL 2 names. It has no OWL file parser and no npm dependency. The evaluator is in inference.js.
//
// LIMITS:
// (1) Only the axioms of type DisjointClasses, DifferentIndividuals and EquivalentClasses are evaluated. Any other axiom must be a named entry.
// (2) A named entry is recorded with its reason and is not evaluated (U13).

export const ONTOLOGY_VERSION = 'orchestrator-ontology-2';

const EVALUATED_TYPES = Object.freeze(['DisjointClasses', 'DifferentIndividuals', 'EquivalentClasses']);

const isNonEmptyString = (v) => typeof v === 'string' && v.length > 0;
const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

// Freezes a value and everything reachable from it. Returns the value.
function deepFreeze(value) {
  if (value !== null && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const key of Reflect.ownKeys(value)) deepFreeze(value[key]);
  }
  return value;
}

// The ontology. Its classes are the fact-graph types of the indexer (File, Symbol, TestFile, JsFile) and the U13 classes.
export const ONTOLOGY = deepFreeze({
  version: ONTOLOGY_VERSION,
  classes: ['File', 'Symbol', 'TestFile', 'JsFile', 'HighImpactFile', 'InScopeFile', 'ForbiddenFile'],
  axioms: [
    // Spec 8.2 row 5: a file cannot be both in scope and forbidden.
    { type: 'DisjointClasses', classes: ['InScopeFile', 'ForbiddenFile'] },
    // Spec 8.2 row 6, spec 8.4 last paragraph (U14, decision e): the policies are individuals. Each is named in a policy rule head.
    { type: 'DifferentIndividuals', individuals: ['ScopePolicy', 'WriteRollback'] },
    // Spec 8.2 candidate class HighImpactFile. The limit 40 is the spec 8.4 example, not a spec 8.2 value.
    {
      type: 'EquivalentClasses',
      class: 'HighImpactFile',
      expression: {
        type: 'ObjectIntersectionOf',
        operands: ['File', { type: 'DataSomeValuesFrom', property: 'fanIn', facet: { minExclusive: 40 } }],
      },
    },
  ],
  named: [
    { status: 'named', name: 'reaches', kind: 'transitive', of: 'calls', reason: 'the indexer emits no calls fact' },
    { status: 'named', name: 'dependsOnAll', kind: 'transitive', of: 'dependsOn', reason: 'the indexer emits no dependsOn fact' },
    { status: 'named', name: 'covers/coveredBy', kind: 'inverse', reason: 'the indexer emits no covers or coveredBy fact' },
    { status: 'named', name: 'touchesPackage', kind: 'chain', reason: 'deliveredBy, changes and partOf have no facts' },
    { status: 'named', name: 'PublicInterfaceSymbol', kind: 'class', reason: 'Endpoint has no facts' },
    { status: 'named', name: 'ExtensionPoint', kind: 'class', reason: 'Interface, implements and riskLevel have no facts' },
    {
      status: 'named',
      name: 'PrecedentCase',
      kind: 'class',
      reason: 'Precedent is typed not_built in src/graph-query.js (change-case history is not in the graph)',
    },
    { status: 'named', name: 'HighRiskCase', kind: 'class', reason: 'ChangeCase individuals do not exist yet (case state holds no content)' },
  ],
});

// A named entry has a status 'named', a name and a reason, and no type. Its optional kind and of are strings.
function checkNamedEntry(entry) {
  if (!isNonEmptyString(entry.name) || !isNonEmptyString(entry.reason)) throw new TypeError('a named entry has a non-empty name and reason');
  if (entry.kind !== undefined && !isNonEmptyString(entry.kind)) throw new TypeError('a named entry kind is a non-empty string');
  if (entry.of !== undefined && !isNonEmptyString(entry.of)) throw new TypeError('a named entry of is a non-empty string');
}

const requireClass = (name, classes, label) => {
  if (!isNonEmptyString(name) || !classes.includes(name)) throw new TypeError(`${label} is a class of the ontology`);
};

// The class name and the restriction of an EquivalentClasses expression, or a TypeError when the expression is outside the evaluated fragment.
function checkIntersection(expression, classes) {
  if (!isObject(expression) || expression.type !== 'ObjectIntersectionOf' || !Array.isArray(expression.operands)) {
    throw new TypeError('an EquivalentClasses expression is an ObjectIntersectionOf');
  }
  const names = expression.operands.filter(isNonEmptyString);
  const restrictions = expression.operands.filter(isObject);
  if (expression.operands.length !== 2 || names.length !== 1 || restrictions.length !== 1) {
    throw new TypeError('an ObjectIntersectionOf has one class name and one DataSomeValuesFrom');
  }
  requireClass(names[0], classes, 'an intersection operand');
  const [restriction] = restrictions;
  const facet = restriction.facet;
  if (restriction.type !== 'DataSomeValuesFrom' || !isNonEmptyString(restriction.property)) {
    throw new TypeError('a restriction is a DataSomeValuesFrom with a property');
  }
  if (!isObject(facet) || Object.keys(facet).join() !== 'minExclusive' || !Number.isFinite(facet.minExclusive)) {
    throw new TypeError('a DataSomeValuesFrom facet is { minExclusive: a finite number }');
  }
}

// One axiom of the axioms list: an evaluated axiom, or a named entry (which has no type).
function checkAxiom(axiom, classes) {
  if (!isObject(axiom)) throw new TypeError('an axiom is an object');
  if (axiom.type === undefined) {
    if (axiom.status !== 'named') throw new TypeError('an axiom without a type is a named entry with status named');
    checkNamedEntry(axiom);
    return;
  }
  if (!EVALUATED_TYPES.includes(axiom.type)) {
    throw new TypeError(`axiom type ${String(axiom.type)} is not evaluated; name it as a named entry`);
  }
  if (axiom.type === 'DisjointClasses') {
    const { classes: pair } = axiom;
    if (!Array.isArray(pair) || pair.length < 2 || new Set(pair).size !== pair.length) {
      throw new TypeError('DisjointClasses has two or more different classes');
    }
    for (const name of pair) requireClass(name, classes, 'a DisjointClasses member');
  } else if (axiom.type === 'DifferentIndividuals') {
    const { individuals } = axiom;
    if (!Array.isArray(individuals) || !individuals.every(isNonEmptyString)) {
      throw new TypeError('DifferentIndividuals has a list of individual names');
    }
    if (new Set(individuals).size !== individuals.length) throw new TypeError('DifferentIndividuals names are pairwise distinct');
  } else {
    requireClass(axiom.class, classes, 'an EquivalentClasses class');
    checkIntersection(axiom.expression, classes);
  }
}

// The ontology when it is well formed, else a TypeError. It is checked once per port (createOntologyPort), once per infer call,
// and on every check call, because check calls infer.
export function validateOntology(ontology) {
  if (!isObject(ontology)) throw new TypeError('ontology is an object');
  if (!isNonEmptyString(ontology.version)) throw new TypeError('ontology version is a non-empty string');
  const { classes } = ontology;
  if (!Array.isArray(classes) || !classes.every(isNonEmptyString) || new Set(classes).size !== classes.length) {
    throw new TypeError('ontology classes are different non-empty strings');
  }
  if (!Array.isArray(ontology.axioms)) throw new TypeError('ontology axioms is an array');
  for (const axiom of ontology.axioms) checkAxiom(axiom, classes);
  const named = ontology.named ?? [];
  if (!Array.isArray(named)) throw new TypeError('ontology named is an array');
  for (const entry of named) {
    if (!isObject(entry) || entry.type !== undefined || entry.status !== 'named') {
      throw new TypeError('a named list entry is a named entry with status named and no type');
    }
    checkNamedEntry(entry);
  }
  return ontology;
}
