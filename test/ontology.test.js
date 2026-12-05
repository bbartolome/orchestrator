import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { ONTOLOGY, ONTOLOGY_VERSION, validateOntology } from '../src/ontology.js';

// U13 ontology (spec 8.2, 10.6). Pure: checked here with no I/O, no clock, no model call.

const isDeepFrozen = (value) => {
  if (value === null || typeof value !== 'object') return true;
  return Object.isFrozen(value) && Object.values(value).every(isDeepFrozen);
};

// A copy of ONTOLOGY with the given changes, for the failing cases.
const withChanges = (changes) => ({ ...ONTOLOGY, ...changes });

describe('ontology module (U13)', () => {
  it('ONTOLOGY_VERSION is a non-empty string and equals ONTOLOGY.version', () => {
    assert.equal(typeof ONTOLOGY_VERSION, 'string');
    assert.ok(ONTOLOGY_VERSION.length > 0);
    assert.equal(ONTOLOGY.version, ONTOLOGY_VERSION);
    assert.equal(ONTOLOGY_VERSION, 'orchestrator-ontology-2');
  });

  it('ONTOLOGY and its nested objects are frozen', () => {
    assert.ok(Object.isFrozen(ONTOLOGY));
    assert.ok(Object.isFrozen(ONTOLOGY.classes));
    assert.ok(Object.isFrozen(ONTOLOGY.axioms));
    assert.ok(Object.isFrozen(ONTOLOGY.axioms[2].expression.operands[1].facet));
    assert.ok(Object.isFrozen(ONTOLOGY.named[0]));
    assert.ok(isDeepFrozen(ONTOLOGY));
  });

  it('ONTOLOGY has the seven classes: the four fact types of the indexer and the three U13 classes', () => {
    assert.deepStrictEqual(ONTOLOGY.classes, [
      'File', 'Symbol', 'TestFile', 'JsFile', 'HighImpactFile', 'InScopeFile', 'ForbiddenFile',
    ]);
  });

  it('ONTOLOGY evaluates exactly the axioms of spec 8.2 rows 5 and 6 and the HighImpactFile class', () => {
    assert.deepStrictEqual(ONTOLOGY.axioms, [
      { type: 'DisjointClasses', classes: ['InScopeFile', 'ForbiddenFile'] },
      { type: 'DifferentIndividuals', individuals: ['ScopePolicy', 'WriteRollback'] },
      {
        type: 'EquivalentClasses',
        class: 'HighImpactFile',
        expression: {
          type: 'ObjectIntersectionOf',
          operands: ['File', { type: 'DataSomeValuesFrom', property: 'fanIn', facet: { minExclusive: 40 } }],
        },
      },
    ]);
  });

  it('ONTOLOGY names the eight unevaluated entries with their exact reasons', () => {
    assert.deepStrictEqual(ONTOLOGY.named, [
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
    ]);
  });

  it('validateOntology accepts ONTOLOGY and returns it', () => {
    assert.equal(validateOntology(ONTOLOGY), ONTOLOGY);
  });

  it('validateOntology throws TypeError for an axiom of an unsupported type that is not named', () => {
    const ontology = withChanges({ axioms: [...ONTOLOGY.axioms, { type: 'SubClassOf' }] });
    assert.throws(() => validateOntology(ontology), TypeError);
  });

  it('validateOntology accepts an unsupported type only as a named entry, which carries no type', () => {
    const named = { status: 'named', name: 'X', kind: 'class', reason: 'no facts' };
    assert.equal(validateOntology(withChanges({ axioms: [...ONTOLOGY.axioms, named] })).axioms.length, 4);
    assert.equal(validateOntology(withChanges({ named: [...ONTOLOGY.named, named] })).named.length, 9);
    // A named entry that also names a type is an unsupported axiom, not a named entry.
    const typed = { type: 'SubClassOf', status: 'named', name: 'X', reason: 'no facts' };
    assert.throws(() => validateOntology(withChanges({ axioms: [...ONTOLOGY.axioms, typed] })), TypeError);
    assert.throws(() => validateOntology(withChanges({ named: [...ONTOLOGY.named, typed] })), TypeError);
  });

  it('validateOntology throws TypeError for a missing version and for a non-string version', () => {
    const { version, ...withoutVersion } = ONTOLOGY;
    assert.equal(version, ONTOLOGY_VERSION);
    assert.throws(() => validateOntology(withoutVersion), TypeError);
    assert.throws(() => validateOntology(withChanges({ version: 1 })), TypeError);
  });

  it('validateOntology throws TypeError for a non-array axioms', () => {
    assert.throws(() => validateOntology(withChanges({ axioms: {} })), TypeError);
    assert.throws(() => validateOntology(withChanges({ axioms: undefined })), TypeError);
  });

  it('validateOntology throws TypeError for a named entry without a name or reason', () => {
    assert.throws(() => validateOntology(withChanges({ named: [{ status: 'named', name: 'X' }] })), TypeError);
    assert.throws(() => validateOntology(withChanges({ named: [{ status: 'named', reason: 'r' }] })), TypeError);
  });

  it('DifferentIndividuals with two equal names throws TypeError when validated', () => {
    const axioms = [...ONTOLOGY.axioms.slice(0, 1), { type: 'DifferentIndividuals', individuals: ['a', 'a'] }, ONTOLOGY.axioms[2]];
    assert.throws(() => validateOntology(withChanges({ axioms })), TypeError);
  });

  it('DifferentIndividuals with pairwise-distinct names is accepted', () => {
    const axioms = [ONTOLOGY.axioms[0], { type: 'DifferentIndividuals', individuals: ['a', 'b'] }, ONTOLOGY.axioms[2]];
    assert.equal(validateOntology(withChanges({ axioms })).axioms[1].individuals.length, 2);
  });

  it('DisjointClasses with an unknown class or with fewer than two classes throws TypeError', () => {
    const unknown = [{ type: 'DisjointClasses', classes: ['InScopeFile', 'Nope'] }, ONTOLOGY.axioms[1], ONTOLOGY.axioms[2]];
    const single = [{ type: 'DisjointClasses', classes: ['InScopeFile'] }, ONTOLOGY.axioms[1], ONTOLOGY.axioms[2]];
    assert.throws(() => validateOntology(withChanges({ axioms: unknown })), TypeError);
    assert.throws(() => validateOntology(withChanges({ axioms: single })), TypeError);
  });

  it('EquivalentClasses outside the evaluated fragment throws TypeError', () => {
    const [disjoint, individuals, equivalent] = ONTOLOGY.axioms;
    const restriction = equivalent.expression.operands[1];
    const bad = [
      { ...equivalent, class: 'NotAClass' },
      { ...equivalent, expression: { type: 'ObjectUnionOf', operands: equivalent.expression.operands } },
      { ...equivalent, expression: { ...equivalent.expression, operands: ['File'] } },
      { ...equivalent, expression: { ...equivalent.expression, operands: ['File', { ...restriction, facet: { minExclusive: '40' } }] } },
      { ...equivalent, expression: { ...equivalent.expression, operands: ['File', { ...restriction, facet: { minInclusive: 40 } }] } },
    ];
    for (const axiom of bad) {
      assert.throws(() => validateOntology(withChanges({ axioms: [disjoint, individuals, axiom] })), TypeError);
    }
  });
});
