// Case state: the state machines for change cases and task cases.
// Implements spec.md section 5.1 (change case states and edges), 5.2 (task case states
// and edges), 10.1 (state comes from events only; a closed case does not reopen; a task
// case has exactly one parent and does not expand its scope; a parent does not close
// while a child is open; a closure records its reason and decider), 10.2 bullet 2 (legal
// steps are a function of state and facts only), 10.4 (actor rules) and 11 (guards; a
// fact that is missing fails its guard). Section 12, decision 3: pure functions only, with
// no imports, no I/O, no clock, no randomness and no model calls.
//
// foldCase and applyEvent check the event shape and the transition table, but not the
// guards: guards need facts, so checkEvent and legalSteps take them. Event ids and
// timestamps never enter the state.
export class CaseStateError extends Error {
  constructor(message) {
    super(message);
    this.name = 'CaseStateError';
  }
}

// True only for objects made by a literal, Object.create(null) or JSON.parse.
const isPlainObject = (v) => {
  if (v === null || typeof v !== 'object') return false;
  const proto = Object.getPrototypeOf(v);
  return proto === Object.prototype || proto === null;
};
const isNonNullObject = (v) => v !== null && typeof v === 'object';
const isNonEmptyString = (v) => typeof v === 'string' && v.length > 0;
const isCount = (v) => Number.isInteger(v) && v >= 0;
// Facts that are not a plain object count as no facts, so every guard fails closed.
const factsOf = (facts) => (isPlainObject(facts) ? facts : {});

const NO_OPEN = (f) => f.openChildren === 0;

// Closure reason codes (spec 11). The engine reads them to tell a child's closure apart: engine.js factsOf sets
// childEscalated for Escalated, and childReplan for Split or Abandoned. legal-steps.js reads those facts.
export const CLOSURE_REASON = Object.freeze({
  RESOLVED: 'Resolved',
  REJECTED: 'Rejected',
  DUPLICATE: 'Duplicate',
  WITHDRAWN: 'Withdrawn',
  NOT_FEASIBLE: 'Not feasible',
  ESCALATED: 'Escalated',
  SPLIT: 'Split',
  ABANDONED: 'Abandoned',
});

// Transition table, in spec order. from: states the event may be written from. to: the
// state after it. closes: the closure reason. actors: actor kinds allowed to write it
// (absent means any actor). guard: a function of facts that must return true.
const TABLE = {
  change: {
    'change.created': { from: ['None'], to: 'Intake' },
    // The user decides the intake (U10; spec 5.1 lines 130 and 137, spec 10.4 bullet 1). The same actor rule as rejected and duplicate.
    'change.accepted': { from: ['Intake'], to: 'Define', actors: ['user'] },
    // The requirements approval (spec 10.4 bullets 2 and 3). The guard is the same as the plan guard: the slot must be filled in
    // this entry, so no approval comes before a proposal, or after an amendment or rejection (U10).
    'change.requirements_approved': {
      from: ['Define'],
      to: 'Plan',
      actors: ['user'],
      guard: (f) => f.slotFilled === true,
    },
    // The plan approval (spec 10.4 bullets 2 and 3). The plan guard (U10; closes limit (d) of engine.js): after a re-entry into Plan,
    // the plan must be filled again before the user can approve it, so the old work items are not released again.
    'change.plan_approved': {
      from: ['Plan'],
      to: 'Execute',
      actors: ['user'],
      guard: (f) => f.slotFilled === true,
    },
    'change.task_escalated': { from: ['Execute'], to: 'Plan', actors: ['system'] },
    // A child closed as Split or Abandoned (spec 5.1 line 133). It has the same actor rule as task_escalated. It also has the
    // NO_OPEN guard, so a system-only entry does not move a parent to Plan while a child is open (engine.js limit (h)).
    'change.task_replan': { from: ['Execute'], to: 'Plan', actors: ['system'], guard: NO_OPEN },
    'change.tasks_resolved': { from: ['Execute'], to: 'Verify', actors: ['system'], guard: NO_OPEN },
    'change.criterion_unmet': {
      from: ['Verify'],
      to: 'Plan',
      actors: ['system'],
      guard: (f) => f.acceptanceEvidence === false,
    },
    'change.outcome_accepted': {
      from: ['Verify'],
      to: 'Closed',
      closes: CLOSURE_REASON.RESOLVED,
      actors: ['user'],
      guard: (f) =>
        f.acceptanceEvidence === true && f.blockerOpen === false && f.openChildren === 0,
    },
    'change.rejected': {
      from: ['Intake'],
      to: 'Closed',
      closes: CLOSURE_REASON.REJECTED,
      actors: ['user'],
      guard: NO_OPEN,
    },
    'change.duplicate': {
      from: ['Intake'],
      to: 'Closed',
      closes: CLOSURE_REASON.DUPLICATE,
      actors: ['user'],
      guard: NO_OPEN,
    },
    // Not in the spec 5.1/5.2 diagrams. Added so that every section 11 reason code is reachable (decision 3).
    'change.withdrawn': {
      from: ['Intake', 'Define', 'Plan', 'Execute', 'Verify'],
      to: 'Closed',
      closes: CLOSURE_REASON.WITHDRAWN,
      actors: ['user'],
      guard: NO_OPEN,
    },
    // Not in the spec 5.1/5.2 diagrams. Added so that every section 11 reason code is reachable (decision 3).
    'change.not_feasible': {
      from: ['Intake', 'Define', 'Plan', 'Execute', 'Verify'],
      to: 'Closed',
      closes: CLOSURE_REASON.NOT_FEASIBLE,
      actors: ['user'],
      guard: NO_OPEN,
    },
  },
  task: {
    'task.created': { from: ['None'], to: 'Understand' },
    'task.scope_recorded': { from: ['Understand'], to: 'Implement' },
    'task.change_complete': { from: ['Implement'], to: 'SelfCheck' },
    'task.check_failed': {
      from: ['SelfCheck'],
      to: 'Implement',
      guard: (f) => f.selfCheckPassed === false && f.retriesLeft === true,
    },
    'task.checks_passed': {
      from: ['SelfCheck'],
      to: 'Integrate',
      guard: (f) => f.selfCheckPassed === true,
    },
    'task.retries_exhausted': {
      from: ['SelfCheck'],
      to: 'Closed',
      closes: CLOSURE_REASON.ESCALATED,
      actors: ['system'],
      guard: (f) => f.selfCheckPassed === false && f.retriesLeft === false,
    },
    'task.merged': {
      from: ['Integrate'],
      to: 'Closed',
      closes: CLOSURE_REASON.RESOLVED,
      actors: ['system'],
      guard: (f) =>
        f.merged === true && f.mandatoryChecksPass === true && f.objectivesTested === true &&
        f.inScope === true && f.policyTasksDone === true && f.handoffSent === true,
    },
    'task.escalated': {
      from: ['Understand'],
      to: 'Closed',
      closes: CLOSURE_REASON.ESCALATED,
      actors: ['role', 'system'],
    },
    'task.scope_violation': {
      from: ['Implement'],
      to: 'Closed',
      closes: CLOSURE_REASON.ESCALATED,
      actors: ['system'],
      guard: (f) => f.outOfScope === true,
    },
    // Not in the spec 5.1/5.2 diagrams. Added so that every section 11 reason code is reachable (decision 3).
    'task.split': {
      from: ['Understand', 'Implement', 'SelfCheck', 'Integrate'],
      to: 'Closed',
      closes: CLOSURE_REASON.SPLIT,
      actors: ['role', 'system'],
    },
    // Not in the spec 5.1/5.2 diagrams. Added so that every section 11 reason code is reachable (decision 3).
    'task.abandoned': {
      from: ['Understand', 'Implement', 'SelfCheck', 'Integrate'],
      to: 'Closed',
      closes: CLOSURE_REASON.ABANDONED,
      actors: ['role', 'system'],
    },
  },
};

function tableFor(kind) {
  return Object.hasOwn(TABLE, kind) ? TABLE[kind] : undefined;
}

function entryFor(kind, type) {
  const table = tableFor(kind);
  return table !== undefined && Object.hasOwn(table, type) ? table[type] : undefined;
}

// The kind of an event type is the part before its first '.'.
function kindOfType(type) {
  const dot = type.indexOf('.');
  return dot === -1 ? type : type.slice(0, dot);
}

function actorKindOf(event) {
  return isNonNullObject(event.actor) ? event.actor.kind : undefined;
}

// Returns why the event may not be applied to a case in this state, or null when it may.
// facts undefined skips the guards (the fold is events-only).
function problem(state, event, facts) {
  if (state.state === 'Closed') return 'case is closed and must not open again';
  if (!isPlainObject(event) || !isNonEmptyString(event.type) || !isPlainObject(event.payload)) {
    return 'event must have a type and a payload object';
  }
  const { type, payload } = event;
  if (kindOfType(type) !== state.kind) {
    return `event type ${type} does not belong to a ${state.kind} case`;
  }
  if (!isNonEmptyString(event.caseId)) return 'caseId must be a non-empty string';
  if (state.caseId !== null && event.caseId !== state.caseId) {
    return 'event belongs to another case';
  }
  const entry = entryFor(state.kind, type);
  if (entry === undefined) return `unknown event type ${type}`;
  if (!entry.from.includes(state.state)) {
    return `event type ${type} is not legal from state ${state.state}`;
  }
  const actorKind = actorKindOf(event);
  if (entry.actors !== undefined && !entry.actors.includes(actorKind)) {
    return `actor kind ${actorKind} may not write ${type}`;
  }
  if (payload.parentCaseId !== undefined) {
    if (state.kind === 'change') return 'a change case has no parent';
    if (!isNonEmptyString(payload.parentCaseId)) return 'parentCaseId must be a non-empty string';
    if (state.parent !== null && payload.parentCaseId !== state.parent) {
      return 'a task case has exactly one parent';
    }
  }
  if (type === 'task.created' && !isNonEmptyString(payload.parentCaseId)) {
    return 'a task case must name its parent in task.created';
  }
  if (payload.parentCaseId !== undefined && payload.parentCaseId === event.caseId) {
    return 'a case cannot be its own parent';
  }
  if (payload.linkedCaseId !== undefined && payload.linkedCaseId === event.caseId) {
    return 'a case cannot link to itself';
  }
  if (payload.linkedCaseId !== undefined) {
    if (state.state !== 'None') return 'a link must be on the opening event';
    if (!isNonEmptyString(payload.linkedCaseId)) return 'linkedCaseId must be a non-empty string';
    if (!isNonEmptyString(payload.work)) return 'a linked new case must record new work';
  }
  if (facts !== undefined && entry.guard !== undefined && !entry.guard(facts)) {
    return `guard failed for ${type}`;
  }
  return null;
}

// Folds the events of one case, in order, into its state. Throws TypeError for bad
// arguments and CaseStateError for an event that is not legal.
export function foldCase(kind, events) {
  if (kind !== 'change' && kind !== 'task') throw new TypeError('kind must be change or task');
  if (!Array.isArray(events)) throw new TypeError('events must be an array');
  let state = { kind, caseId: null, state: 'None', parent: null, link: null, closure: null };
  for (const event of events) state = applyEvent(state, event);
  return state;
}

// Returns the state after the event, as a new object. Throws CaseStateError when the event
// is not legal. The input state and event are not changed.
export function applyEvent(state, event) {
  const why = problem(state, event, undefined);
  if (why !== null) throw new CaseStateError(why);
  const entry = entryFor(state.kind, event.type);
  const { payload } = event;
  return {
    kind: state.kind,
    caseId: state.caseId ?? event.caseId,
    state: entry.to,
    parent: state.parent ?? payload.parentCaseId ?? null,
    link: payload.linkedCaseId !== undefined
      ? { caseId: payload.linkedCaseId, work: payload.work }
      : state.link,
    closure: entry.closes !== undefined
      ? { reason: entry.closes, decider: { ...event.actor } }
      : state.closure,
  };
}

// Returns { ok: true } when the event may be written now. A rule failure, including a failed
// guard, returns { ok: false, reason }. A null or undefined state throws a TypeError (argument error).
export function checkEvent(state, event, facts = {}) {
  const reason = problem(state, event, factsOf(facts));
  return reason === null ? { ok: true } : { ok: false, reason };
}

// Returns the event types that may be written next, in table order. Actors and payload
// checks are not applied here. Returns [] for a closed case.
export function legalSteps(state, facts = {}) {
  const table = tableFor(state.kind);
  if (state.state === 'Closed' || table === undefined) return [];
  const f = factsOf(facts);
  return Object.keys(table).filter((type) => {
    const entry = table[type];
    return entry.from.includes(state.state) && (entry.guard === undefined || entry.guard(f));
  });
}

// Returns why a change case must not close yet, or null. Only an open change case with a
// known count of open child cases can be blocked.
export function blockReason(state, facts = {}) {
  if (state.kind !== 'change' || state.state === 'Closed') return null;
  const { openChildren } = factsOf(facts);
  if (!isCount(openChildren)) return 'child case status is not known';
  if (openChildren > 0) return `open task case: ${openChildren} child case(s) open`;
  return null;
}

// The rule that a block of a change case comes from (spec 5.1: the change case is blocked while a task case is open; spec 10.1: a parent
// case does not close while a child is open). It is the last statement of every justification that is not null.
export const CHILD_CLOSING_STATEMENT = 'a change case closes only when its open child case count is zero';

// The justification of the block of a change case (U20; spec 3 and spec 10.8 bullet 3): the smallest set of statements that causes the
// block, as an array of strings, or null. It is null exactly when blockReason is null. openChildIds are the ids of the open child cases,
// read by the engine from the events. The count alone never makes up ids. The result is never an empty set: an unknown count is a block
// with its own statement. Pure: no I/O, no clock, no model call. blockReason and its text are unchanged.
export function blockJustification(state, facts = {}, openChildIds = []) {
  if (state.kind !== 'change' || state.state === 'Closed') return null;
  const { openChildren } = factsOf(facts);
  if (!isCount(openChildren)) return ['open-child count not known', CHILD_CLOSING_STATEMENT];
  if (openChildren === 0) return null;
  if (!Array.isArray(openChildIds) || openChildIds.length !== openChildren) {
    return ['open child case ids not known', CHILD_CLOSING_STATEMENT];
  }
  return [...openChildIds].sort().map((id) => `open child case: ${id}`).concat(CHILD_CLOSING_STATEMENT);
}

// The justification of an evidence-based block (U23; spec 10.8 bullet 3; Navigator Q1 option A and the shape decision). It is the object
// {kind, caseId, reason, refs} of the case's evidence.block, and only when that event is the case's own last event: any later event means
// the block is no longer the answer, so the result is null. lastEvent is the case's last event in the record, or undefined. Pure: no I/O.
// The open-child statements are a different shape (an array), so a caller tells the two apart with Array.isArray.
export function evidenceBlockJustification(caseId, lastEvent) {
  if (lastEvent === undefined || lastEvent.type !== 'evidence.block') return null;
  const { kind, reason, refs } = lastEvent.payload;
  return { kind, caseId, reason, refs: [...refs] };
}
