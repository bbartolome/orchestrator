// Closed checks (U15). Implements spec.md 8.5 (one pure check for each of the six minimum closed checks) and 10.6 bullet 9 (each guard
// and each closure condition that reads an absence is a closed check). A closed check reads its inputs as complete. It returns
// { ok: true }, or { ok: false, justification } where the justification names the absent or open items (spec 8.5 and the glossary).
// Pure: no I/O, no clock, no model call, no randomness. It never changes a case, and it imports nothing from engine.js.
// Decisions: Navigator session 11aa927dc2b94f25aae9bbb14437a93a, Q1 option A (pure checks only, no engine wiring), Q2 to Q6 option A
// (one input source for each row, with the empty-input rule of each row), and the blocker fixtures of the challenge (option B).
//
// LIMITS:
// (1) No engine guard or fact producer calls these checks. src/engine.js factsOf (openChildren, blockerOpen, acceptanceEvidence) and the
//     guards of src/case-state.js are unchanged. Spec 10.6 bullet 9 is not fully met until a wiring unit lands.
// (2) Row 1, workItemReady. No indexer fact emits dependsOn or OpenWorkItem (src/policy-rules.js:12), so policy.block-open-dependency
//     does not fire in production. In production row 1 passes vacuously until a unit writes those facts. BlockedWorkItem, MigrationFile,
//     TaskCase and OpenWorkItem are policy classes (src/policy-rules.js:34), not ontology classes (src/policy-rules.js:14).
// (3) Row 2, criteriaHaveEvidence. The criteria are the requirement ids in evidence.slot_filled.requirementIds (src/engine.js:656). That
//     mapping is an assumption: spec.md does not define an acceptance criterion (spec.md:54 defines a slot criterion and says it is not
//     one). No event writes evidence per criterion; evidence.acceptance carries one boolean (src/engine.js:358).
// (4) Row 3, noBlockerOpen. The set fold is copied from blockerOpen (src/engine.js:750-757). That function is nested in createEngine and
//     cannot be imported. The copy pins the intended semantics. It does not guard against drift. The wiring unit replaces the copy.
// (5) Row 4, objectivesHaveTests. The objective is the plan work item id (src/engine.js:175). That mapping is an assumption, since spec.md
//     does not define one. No event links a test or a check to one objective, so the caller supplies testedIds.
// (6) Row 5, noChildOpen. The test 'Closed' is copied from src/engine.js:769 and is not imported.
// (7) Row 6, mandatoryTasksDone. No event records that a mandatory task is done, so the caller supplies donePairs. policyTasksDone
//     (src/legal-steps.js:74) is unchanged. A result is matched on its s and o fields, as evaluatePolicyRules returns them.
// (8) Spec 10.6 bullet 2 (a case records the versions it used) is not in U15.

const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const nonEmpty = (v) => typeof v === 'string' && v.length > 0;
const isIdList = (v) => Array.isArray(v) && v.every(nonEmpty);
const byText = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
const sortedUnique = (list) => [...new Set(list)].sort(byText);
const PASS = Object.freeze({ ok: true });
const fail = (justification) => Object.freeze({ ok: false, justification });

// Row 1 (spec 8.5): a work item is ready, which means it is not a blocked work item. Used by release of a task case. The block results
// are the policy results of kind 'block' (src/policy-rules.js:239-251). A result for this item is quoted verbatim.
export function workItemReady({ workItemId, blockResults } = {}) {
  if (!nonEmpty(workItemId)) return fail('workItemId not supplied');
  if (!Array.isArray(blockResults)) return fail('blockResults not supplied');
  const blocks = blockResults.filter((r) => isObject(r) && r.kind === 'block' && r.s === workItemId);
  if (blocks.length === 0) return PASS;
  const reasons = blocks.map((r) => {
    if (nonEmpty(r.justification)) return r.justification;
    return nonEmpty(r.rule) ? r.rule : 'block result with no justification';
  });
  return fail(`work item ${workItemId} is blocked: ${reasons.sort(byText).join('; ')}`);
}

// Row 2 (spec 8.5): each acceptance criterion has evidence. Used by exit of Verify and closure of a change case. A case with no criteria
// fails, because a case with no criteria cannot show that each one has evidence.
export function criteriaHaveEvidence({ criteriaIds, evidencedIds } = {}) {
  if (!isIdList(criteriaIds)) return fail('criteriaIds not supplied as a list of ids');
  if (!isIdList(evidencedIds)) return fail('evidencedIds not supplied as a list of ids');
  if (criteriaIds.length === 0) return fail('no acceptance criteria defined');
  const evidenced = new Set(evidencedIds);
  const absent = sortedUnique(criteriaIds.filter((id) => !evidenced.has(id)));
  if (absent.length === 0) return PASS;
  return fail(`acceptance criteria without evidence: ${absent.join(', ')}`);
}

// Row 3 (spec 8.5): no blocker finding is open. Used by closure of a case. It folds evidence.blocker and evidence.blocker_cleared in
// order, one set of findingIds (the rule of src/engine.js:750-757, copied). The evidence entries have the shape of the engine record: { event }.
export function noBlockerOpen({ evidence } = {}) {
  if (!Array.isArray(evidence)) return fail('evidence not supplied');
  const open = new Set();
  for (const entry of evidence) {
    if (!isObject(entry) || !isObject(entry.event)) return fail('an evidence entry has no event');
    const { type, payload } = entry.event;
    if (type !== 'evidence.blocker' && type !== 'evidence.blocker_cleared') continue;
    const findingId = isObject(payload) ? payload.findingId : undefined;
    if (!nonEmpty(findingId)) return fail(`${type} has no findingId`);
    if (type === 'evidence.blocker') open.add(findingId);
    else open.delete(findingId);
  }
  if (open.size === 0) return PASS;
  return fail(`open blocker findings: ${sortedUnique(open).join(', ')}`);
}

// Row 4 (spec 8.5): each objective has a test or a check. Used by closure of a task case. An empty objective list fails, for the same
// reason as row 2. testedIds that are not objectives are ignored.
export function objectivesHaveTests({ objectiveIds, testedIds } = {}) {
  if (!isIdList(objectiveIds)) return fail('objectiveIds not supplied as a list of ids');
  if (!isIdList(testedIds)) return fail('testedIds not supplied as a list of ids');
  if (objectiveIds.length === 0) return fail('no objectives defined');
  const tested = new Set(testedIds);
  const untested = sortedUnique(objectiveIds.filter((id) => !tested.has(id)));
  if (untested.length === 0) return PASS;
  return fail(`objectives without a test or check: ${untested.join(', ')}`);
}

// Row 5 (spec 8.5): no child case is open. Used by closure of a parent case (spec 10.1 bullet 9). A child is open when its state is not
// 'Closed', as in src/engine.js:769. A malformed child counts as open, and it is named as 'unknown' where its id or state is missing.
export function noChildOpen({ children } = {}) {
  if (!Array.isArray(children)) return fail('children not supplied');
  const open = [];
  for (const child of children) {
    if (isObject(child) && child.state === 'Closed') continue;
    const id = isObject(child) && nonEmpty(child.id) ? child.id : 'unknown';
    const state = isObject(child) && nonEmpty(child.state) ? child.state : 'unknown state';
    open.push(`${id} (${state})`);
  }
  if (open.length === 0) return PASS;
  return fail(`open child cases: ${open.sort(byText).join(', ')}`);
}

// Row 6 (spec 8.5): each mandatory task from a policy rule is done. Used by exit of a stage. The results are the policy results of kind
// 'mandatory' (src/policy-rules.js:31). A result of another kind is skipped, so a wrong filter cannot make the check fail. A rule that does
// not fire creates no obligation, so no results is a pass.
export function mandatoryTasksDone({ mandatoryResults, donePairs } = {}) {
  if (!Array.isArray(mandatoryResults)) return fail('mandatoryResults not supplied');
  if (!Array.isArray(donePairs)) return fail('donePairs not supplied');
  const key = (s, o) => JSON.stringify([s, o]);
  const done = new Set(donePairs.filter(isObject).map((p) => key(p.s, p.o)));
  const undone = [];
  for (const item of mandatoryResults) {
    if (!isObject(item)) return fail('a mandatory result is not an object');
    if (item.kind !== undefined && item.kind !== 'mandatory') continue;
    if (!nonEmpty(item.s) || !nonEmpty(item.o)) return fail('a mandatory result has no subject or object');
    if (!done.has(key(item.s, item.o))) undone.push(`${item.s}/${item.o}`);
  }
  if (undone.length === 0) return PASS;
  return fail(`mandatory tasks not done: ${sortedUnique(undone).join(', ')}`);
}
