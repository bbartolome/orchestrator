// Legal steps: pure rules that turn a case state, the last event and the inferred facts into
// the engine steps that may run next, and a fixed priority that picks one of them.
// Implements spec.md section 6 (the rules calculate the legal steps; a fixed priority selects
// one; the triage role selects only on a tie), 10.2 bullets 1 to 5 (inputs, determinism, one
// legal step needs no model call, fixed priority, only legal steps are done), 10.4 (a new plan
// needs its own approval) and 12 decision 3 (pure functions: no I/O, no clock, no randomness,
// no model calls).
//
// A step is { action, target, targets?, slot?, options? } or, for a release, { ..., opens }.
// action is one of: fill_slot, code_work, ask_approval, ask_user, record, close. target is the
// event type the step leads to, from case-state.js. A step is kept only when its target is a
// legal next event of its state (case-state legalSteps), so a guarded event is never a target
// before its facts hold. A step has target null only in these cases, and each is an additive
// exception to the rule above: code_work (the code role does work whose result produces the
// facts: the tests, the merge, the handoff note), and fill_slot in Define and Plan (the propose
// role fills the slot whenever the slot is empty. The approval that follows is asked as a separate
// ask_approval step once the slot is filled, and it is legal only when the guard of the approval
// event holds, slotFilled === true (U10).)
// Understand's fill_slot is not null: it lists its two candidate events in targets, because the
// propose role records them directly.
//
// Facts: a facts argument that is not a plain object gives no steps. A missing or non-boolean
// fact fails closed, so a step that needs it is not returned. The exceptions are the facts whose
// absence means that the producing work has not run yet: selfCheckPassed, acceptanceEvidence and
// the merge facts. For those, absence gives the null-target code_work step that produces them. A
// malformed value (neither absent nor boolean) gives no step.
//
// Producer contract (the inference service, U4; spec 12 decision 10). The cycle facts are
// selfCheckPassed, retriesLeft, slotFilled, pendingWorkItem, childEscalated, childReplan,
// acceptanceEvidence, outOfScope and the six merge facts. A producer sets a cycle fact only from events since the
// case last entered its current state. On entering a state it sets these values, and it clears
// the other cycle facts:
// - Intake, Understand: none.
// - Define: slotFilled false.
// - Plan (every entry, including after change.task_escalated, change.task_replan or change.criterion_unmet): slotFilled false.
//   An amendment or a rejection of the slot (U10) makes slotFilled false again, until the slot is filled after it.
// - Execute: childEscalated false; childReplan false; pendingWorkItem true when the approved plan has an unreleased work
//   item, else false. After each release the producer recomputes pendingWorkItem and openChildren.
// - Verify: none, so acceptanceEvidence is absent and the evidence check runs (a null-target code_work).
//   When the check ends, the producer sets acceptanceEvidence.
// - SelfCheck: none, so selfCheckPassed is absent and the checks run. After a failed check the
//   producer clears selfCheckPassed.
// - Implement: outOfScope false. The engine sets it true only on a scope finding (spec 7.4 line 295).
// - Integrate: none, so each merge fact is absent until the integration work sets it.
// The producer also supplies openChildren (a count) and blockerOpen (a boolean) from every entry.
// childEscalated is true only when a child task case closes as Escalated or as failed (retries
// exhausted, or a scope violation). childReplan is true only when a child closes as Split or Abandoned.
// Each is read from the closures since the entry into Execute, so an old closure does not count. An
// escalation wins over a replan. A replan wins over a pending release, so the parent does not release
// the next work item of the old plan (spec 5.1 line 133, spec 7.5).
// The rules do not check these values: they read the facts they are given.
//
// Four events are left to the user or to a role, so no step offers them: change.withdrawn,
// change.not_feasible, task.split and task.abandoned. The rules read the facts only. U4 checks
// these four with checkEvent when they are written.
//
// lastEvent: this module checks it (null, or a plain object with a string type) but does not use
// its value to choose a step. Spec 10.2 line 820 names the last event as an input. That is an
// OPEN CONFLICT for the parent (see the handoff): the spec wording or this signature must change.
//
// This module imports only ./case-state.js.
import { legalSteps as eventTypesFor } from './case-state.js';

// Fixed priority, highest first. A step with a higher rank is selected. When two or more steps
// share the top rank, they tie, and the triage role then selects between them (spec 10.2).
// The keys of this table are the closed action vocabulary.
const RANK = { close: 6, record: 5, ask_approval: 4, ask_user: 3, code_work: 2, fill_slot: 1 };
const APPROVAL_OPTIONS = ['Approve', 'Amend', 'Reject'];
const MERGE_FACTS = [
  'merged',
  'mandatoryChecksPass',
  'objectivesTested',
  'inScope',
  'policyTasksDone',
  'handoffSent',
];
// The state of a task case before its first event. A work item released from a change case
// is a new task case, so its opening event is checked against this state.
const NEW_TASK_STATE = { kind: 'task', caseId: null, state: 'None', parent: null, link: null, closure: null };

// True only for objects made by a literal, Object.create(null) or JSON.parse.
const isPlainObject = (v) => {
  if (v === null || typeof v !== 'object') return false;
  const proto = Object.getPrototypeOf(v);
  return proto === Object.prototype || proto === null;
};
const isCount = (v) => Number.isInteger(v) && v >= 0;

// Returns [step] when its target is a legal next event of the state, else []. A null target
// is not checked, because it is work that produces the facts.
function keep(state, facts, step) {
  if (step.target === null) return [step];
  return eventTypesFor(state, facts).includes(step.target) ? [step] : [];
}

// Returns the candidates that are legal next events of the state, in the order given.
function legalAmong(state, facts, candidates) {
  const allowed = eventTypesFor(state, facts);
  return candidates.filter((t) => allowed.includes(t));
}

function changeSteps(state, f) {
  switch (state.state) {
    case 'Intake': {
      const targets = legalAmong(state, f, ['change.accepted', 'change.rejected', 'change.duplicate']);
      if (targets.length === 0) return [];
      return [targets.length === 1
        ? { action: 'ask_user', target: targets[0] }
        : { action: 'ask_user', target: targets[0], targets }];
    }
    case 'Define':
      return slotSteps(state, f, 'requirements', 'change.requirements_approved');
    case 'Plan':
      return slotSteps(state, f, 'plan', 'change.plan_approved');
    case 'Execute':
      return executeSteps(state, f);
    case 'Verify':
      return verifySteps(state, f);
    default:
      return [];
  }
}

// Fill the slot, then ask the user to approve it (spec 6 lines 180-184, spec 10.4 line 858).
// fill_slot is offered whenever the slot is empty, whether or not the approval is legal yet: the
// approval is guarded by slotFilled === true in case-state.js, so it is not legal while the slot
// is empty. ask_approval is offered only through keep(), so it is offered only when the guarded
// approval is a legal next event (U10).
function slotSteps(state, f, slot, approved) {
  if (f.slotFilled === false) return [{ action: 'fill_slot', slot, target: null }];
  if (f.slotFilled === true) {
    return keep(state, f, { action: 'ask_approval', target: approved, options: [...APPROVAL_OPTIONS] });
  }
  return [];
}

function executeSteps(state, f) {
  // The change case is blocked while a task case is open (spec 5.1 line 141).
  if (!isCount(f.openChildren) || f.openChildren > 0) return [];
  if (typeof f.childEscalated !== 'boolean') return [];
  if (f.childEscalated) return keep(state, f, { action: 'record', target: 'change.task_escalated' });
  // A child closed as Split or Abandoned makes the change case replan (spec 5.1 line 133). This comes before the
  // pending release, so the parent does not release the next work item of the old plan.
  if (typeof f.childReplan !== 'boolean') return [];
  if (f.childReplan) return keep(state, f, { action: 'record', target: 'change.task_replan' });
  if (typeof f.pendingWorkItem !== 'boolean') return [];
  // Release a work item as a task case (spec 7.4 line 289). The event belongs to the new case.
  // The check below is the table entry only: the parent case id in the payload is U4's check.
  if (f.pendingWorkItem) {
    return keep(NEW_TASK_STATE, f, { action: 'record', target: 'task.created', opens: 'task' });
  }
  return keep(state, f, { action: 'record', target: 'change.tasks_resolved' });
}

// The guards of change.outcome_accepted (no blocker, no open child) are applied by keep. Absent
// acceptanceEvidence means the evidence check has not run: the code role runs it (spec 7.1).
function verifySteps(state, f) {
  if (f.acceptanceEvidence === undefined) return [{ action: 'code_work', target: null }];
  if (f.acceptanceEvidence === false) {
    return keep(state, f, { action: 'record', target: 'change.criterion_unmet' });
  }
  if (f.acceptanceEvidence === true) {
    return keep(state, f, {
      action: 'ask_approval',
      target: 'change.outcome_accepted',
      options: [...APPROVAL_OPTIONS],
    });
  }
  return [];
}

function taskSteps(state, f) {
  switch (state.state) {
    case 'Understand': {
      const targets = legalAmong(state, f, ['task.scope_recorded', 'task.escalated']);
      if (targets.length === 0) return [];
      return [{ action: 'fill_slot', slot: 'objective and scope', target: targets[0], targets }];
    }
    case 'Implement':
      if (f.outOfScope === true) return keep(state, f, { action: 'close', target: 'task.scope_violation' });
      if (f.outOfScope === false) return keep(state, f, { action: 'code_work', target: 'task.change_complete' });
      return [];
    case 'SelfCheck':
      return selfCheckSteps(state, f);
    case 'Integrate':
      return integrateSteps(state, f);
    default:
      return [];
  }
}

function selfCheckSteps(state, f) {
  // Absent: the checks have not run yet. The code role runs them (spec 7.4 lines 305-307).
  if (f.selfCheckPassed === undefined) return [{ action: 'code_work', target: null }];
  if (f.selfCheckPassed === true) return keep(state, f, { action: 'record', target: 'task.checks_passed' });
  // Null or any other non-boolean value is malformed, so it fails closed.
  if (f.selfCheckPassed !== false) return [];
  if (f.retriesLeft === true) return keep(state, f, { action: 'record', target: 'task.check_failed' });
  if (f.retriesLeft === false) {
    return keep(state, f, { action: 'close', target: 'task.retries_exhausted' });
  }
  return [];
}

// Close only when all six merge facts are exactly true. Otherwise the integration work is still
// to do, and the code role does it (spec 7.4 lines 311-314). A malformed merge fact gives no step.
function integrateSteps(state, f) {
  if (MERGE_FACTS.some((name) => f[name] !== undefined && typeof f[name] !== 'boolean')) return [];
  if (MERGE_FACTS.every((name) => f[name] === true)) {
    return keep(state, f, { action: 'close', target: 'task.merged' });
  }
  return [{ action: 'code_work', target: null }];
}

// Returns the legal steps of a case in this state, with the last event and these facts, in a
// fixed order. The same inputs always give the same steps. Throws TypeError when state is not
// an object, or when lastEvent is neither null nor undefined nor a plain object with a string
// type. A facts argument that is not a plain object gives no steps. A closed case, or a case
// with no events, has no steps.
//
// lastEvent is checked but does not yet change which steps are legal. Facts are the only input
// to the choice, so the cycle boundary is the producers' duty (see the handoff, open item).
export function legalSteps(state, lastEvent, facts = {}) {
  if (state === null || typeof state !== 'object') throw new TypeError('state must be an object');
  if (lastEvent !== null && lastEvent !== undefined) {
    if (!isPlainObject(lastEvent) || typeof lastEvent.type !== 'string') {
      throw new TypeError('lastEvent must be null or an event with a string type');
    }
  }
  if (!isPlainObject(facts)) return [];
  if (state.kind === 'change') return changeSteps(state, facts);
  if (state.kind === 'task') return taskSteps(state, facts);
  return [];
}

// Picks one step by the fixed priority. Returns { outcome: 'none' } for no steps,
// { outcome: 'step', step } for one top step, and { outcome: 'tie', steps } when two or more
// steps share the top rank. The engine asks the triage role only on a tie (spec 10.2).
// Throws TypeError for a value that is not an array of steps with a known action.
export function selectStep(steps) {
  if (!Array.isArray(steps)) throw new TypeError('steps must be an array');
  if (steps.length === 0) return { outcome: 'none' };
  const ranks = steps.map((step) => {
    if (!isPlainObject(step) || !Object.hasOwn(RANK, step.action)) {
      throw new TypeError(`unknown step action ${step?.action}`);
    }
    return RANK[step.action];
  });
  const top = Math.max(...ranks);
  const best = steps.filter((_, i) => ranks[i] === top);
  return best.length === 1 ? { outcome: 'step', step: best[0] } : { outcome: 'tie', steps: best };
}

// The closed action vocabulary, in rank order (highest first).
export const STEP_ACTIONS = Object.freeze(Object.keys(RANK));
