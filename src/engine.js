// Engine loop: commands in, events out. Implements spec.md section 6 (the loop), 10.1 (state
// comes from events only), 10.2 (the rules pick the step; the triage role selects only on a
// tie; a structured command is not interpreted by triage; every model call is recorded), 10.8
// (a blocked change case gives its block reason), and 12 decisions 1 to 4 and 12.2 (the event
// record is the only write path). The engine makes no model, network or clock call of its own;
// the only timestamps are the record's own.
//
// LIMITS (each is owned by a later unit; neither is changed here):
// (a) Propose and code port calls are not recorded as evidence.model_call. Only triage and gauge calls are (the
//     gauge is the triage role, spec 9.1). The record format is owned by U18, so the propose and code records are deferred.
// (b) code_work with done false repeats with no cap outside Integrate, until the step budget stops
//     the run. The cap is U8. When the budget stops a run, the cases still queued are dropped and
//     nothing resumes them, even after a restart. A later run must submit a command to resume them.
// (c) A port that returns malformed output throws TypeError before that entry is written. Earlier
//     writes in the same step may stay on disk: an evidence.attempt means an attempt started, and
//     the case state does not change. The step runs again, so the port must be safe to repeat.
// (d) An approval (change.plan_approved) has no slot guard in case-state.js, so a user can approve a
//     plan that was not refilled after a re-entry into Plan. Then the old plan's work items are
//     released again. U10 adds the guard.
// (e) A slot with gauge criteria is blocked when ports.gauge or ports.models is absent (U7; no write, no coach, no
//     attempt). The attempt cap of a slot's propose answers (budget attempts) is a U8 stand-in. A Not sure verdict
//     counts as a failed verdict until U9 adds the user path. Spec 10.2 bullet 11 is checked as configuration only:
//     ports.models.propose is not compared with the model that answered a propose call, because a propose reply
//     carries no model id. A reply from another gauge model throws with no model_call (see judgeGauge).
import crypto from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { applyEvent, blockReason, checkEvent, foldCase } from './case-state.js';
import { legalSteps, selectStep } from './legal-steps.js';
import { NOT_SURE_COACH, getSlotDefinitions, readEnvelope } from './slot-contracts.js';
import { checkPlanFilesInGraph, checkPlanCriteriaCovered, checkPlanNoCycles, fillCoachText } from './code-criteria.js';
import { VERDICTS, answerStringsOf, checkModelsDiffer, gaugeProblem, readGaugeVerdict } from './gauge.js';

// U4 stand-in for U8 (spec 9.4, 10.3). Replace in U8.
// The limit on code work in Integrate, counted from each entry into Integrate.
export const INTEGRATE_MAX_ATTEMPTS = 3;
// U4 stand-in for U8 (spec 9.4, 10.3). The limit on retries after failed checks.
export const SELF_CHECK_MAX_RETRIES = 2;

const STEP_BUDGET = 200;
const SYSTEM = Object.freeze({ kind: 'system' });
const ROLE_PROPOSE = Object.freeze({ kind: 'role', role: 'propose' });
const MERGE_FACTS = ['merged', 'mandatoryChecksPass', 'objectivesTested', 'inScope', 'policyTasksDone', 'handoffSent'];
const TRANSITION_RE = /^(change|task)\./;
const EVIDENCE_RE = /^evidence\./;

// True only for objects made by a literal, Object.create(null) or JSON.parse.
const isPlainObject = (v) => {
  if (v === null || typeof v !== 'object') return false;
  const proto = Object.getPrototypeOf(v);
  return proto === Object.prototype || proto === null;
};
const nonEmpty = (v) => typeof v === 'string' && v.length > 0;
const boolField = (name) => (p) => (typeof p[name] === 'boolean' ? null : `${name} must be a boolean`);
const idField = (name) => (p) => (nonEmpty(p[name]) ? null : `${name} must be a non-empty string`);

// An array whose every item is a non-empty string.
const stringList = (v) => Array.isArray(v) && v.every(nonEmpty);
// An array of non-empty strings with at least one item.
const nonEmptyStringList = (v) => stringList(v) && v.length > 0;

function planProblem(p) {
  if (!Array.isArray(p.workItems)) return 'workItems must be an array';
  const ids = new Set();
  for (const w of p.workItems) {
    if (!isPlainObject(w) || !nonEmpty(w.id)) return 'each work item needs a non-empty string id';
    if (typeof w.objective !== 'string') return 'each work item needs a string objective';
    if (!stringList(w.files) || !stringList(w.dependsOn) || !stringList(w.covers)) {
      return 'each work item needs files, dependsOn and covers as arrays of non-empty strings';
    }
    if (ids.has(w.id)) return `duplicate work item id ${w.id}`;
    ids.add(w.id);
  }
  return null;
}

function mergeProblem(p) {
  if (!MERGE_FACTS.includes(p.fact)) return 'fact must be one of the six merge names';
  return typeof p.value === 'boolean' ? null : 'value must be a boolean';
}

// The evidence vocabulary (validated on write). The engine writes all of these with a system actor.
const EVIDENCE_RULES = {
  'evidence.slot_filled': (p) => {
    if (!nonEmpty(p.slot)) return 'slot must be a non-empty string';
    if (p.requirementIds !== undefined) {
      if (p.slot !== 'requirements') return 'requirementIds is allowed only on the requirements slot';
      if (!nonEmptyStringList(p.requirementIds)) return 'requirementIds must be a non-empty array of non-empty strings';
    }
    return null;
  },
  'evidence.plan': planProblem,
  'evidence.self_check': boolField('passed'),
  'evidence.acceptance': boolField('passed'),
  'evidence.merge': mergeProblem,
  'evidence.scope': boolField('outOfScope'),
  'evidence.attempt': (p) => (nonEmpty(p.step) && nonEmpty(p.state) ? null : 'step and state must be non-empty strings'),
  'evidence.attempts_exhausted': (p) => (nonEmpty(p.state) ? null : 'state must be a non-empty string'),
  'evidence.blocker': idField('findingId'),
  'evidence.blocker_cleared': idField('findingId'),
  'evidence.model_call': (p) => (nonEmpty(p.role) && nonEmpty(p.model) ? null : 'role and model must be non-empty strings'),
};
// The evidence the code port may write, per state. Any other type, in any state, is refused.
const CODE_EVIDENCE = {
  Implement: ['evidence.scope'],
  SelfCheck: ['evidence.self_check'],
  Verify: ['evidence.acceptance'],
  Integrate: ['evidence.merge'],
};

export function evidenceProblem(type, payload) {
  if (!Object.hasOwn(EVIDENCE_RULES, type)) return 'unknown evidence type';
  if (!isPlainObject(payload)) return 'payload must be a plain object';
  return EVIDENCE_RULES[type](payload);
}

function assertEvidence(type, payload) {
  const why = evidenceProblem(type, payload);
  if (why !== null) throw new TypeError(`${type}: ${why}`);
}

// U4 minimal shape; U18 owns the format. Add fields only; never rename or remove.
// A triage choice holds only {action, target, slot} of steps in input and output, never case text or reasoning. A
// gauge call (U7, the triage role as gauge) holds the criterion and the validated answer in input, and the raw verdict
// in output. The answer is stored inline, as the owner's decision for U7 (storage of answers is owner item (e)).
function modelCallPayload({ model, input, output, result }) {
  return { role: 'triage', model, input, output, result };
}

const shape = (step) => ({ action: step.action, target: step.target ?? null, slot: step.slot ?? null });
const blocked = (caseId, reason) => ({ status: 'blocked', caseId, reason });
const NONE = (kind) => ({ kind, caseId: null, state: 'None', parent: null, link: null, closure: null });
const kindOf = (type) => type.slice(0, type.indexOf('.'));
const isTransition = (type) => TRANSITION_RE.test(type);
const isEvidence = (type) => EVIDENCE_RE.test(type);

function callPort(ports, role, method, arg) {
  const port = ports?.[role];
  if (!port || typeof port[method] !== 'function') throw new TypeError(`port ${role}.${method} is missing`);
  return port[method](arg);
}

function commandActorProblem(actor) {
  if (!isPlainObject(actor)) return 'actor must be an object';
  const keys = Object.keys(actor).sort().join(',');
  if (actor.kind === 'user' || actor.kind === 'system') {
    return keys === 'kind' ? null : 'actor must have only a kind';
  }
  if (actor.kind === 'role') {
    return keys === 'kind,role' && nonEmpty(actor.role) ? null : 'role actor must have a non-empty role';
  }
  return 'actor kind must be user, role or system';
}

// Returns why a command is refused before any rule is read, or null when it is structured.
function commandProblem(command) {
  if (!isPlainObject(command)) return 'command must be an object';
  if (Object.hasOwn(command, 'text')) return 'free text is handled by U11';
  if (!nonEmpty(command.type)) return 'command type must be a non-empty string';
  if (isEvidence(command.type)) return 'evidence events are written by the engine only';
  if (!isTransition(command.type)) return 'command type must be a change. or task. event';
  if (!nonEmpty(command.caseId)) return 'caseId must be a non-empty string';
  if (!isPlainObject(command.payload)) return 'payload must be a plain object';
  return commandActorProblem(command.actor);
}

// The code criteria of a slot, lowest priority number first. A new array, so the frozen definitions are not sorted.
const codeCriteriaOf = (slotDef) => slotDef.criteria
  .filter((c) => c.kind === 'code')
  .sort((a, b) => a.priority - b.priority);

// The gauge criteria of a slot, lowest priority number first (spec 9.4: the engine coaches the highest priority first).
const gaugeCriteriaOf = (slotDef) => slotDef.criteria
  .filter((c) => c.kind === 'gauge')
  .sort((a, b) => a.priority - b.priority);

// The gauge output of one call: each field of the raw verdict that is read as its type, and null for any other.
// The raw verdict is kept, not the downgraded one (the downgrade is the record's result).
const gaugeOutput = (raw) => ({
  verdict: VERDICTS.includes(raw?.verdict) ? raw.verdict : null,
  reason: typeof raw?.reason === 'string' ? raw.reason : null,
  quote: typeof raw?.quote === 'string' ? raw.quote : null,
});

// The writes of a passing answer, as data. An event_choice slot gives one transition; any other slot gives evidence.
// Pure: nothing is written here.
export function answerWrites(slotDef, slot, body) {
  if (slotDef.body.type === 'event_choice') return { transition: { type: body.event, payload: body.payload } };
  // The plan is written first, so a failed slot_filled write leaves the slot unfilled.
  if (slot === 'plan') {
    return { evidence: [['evidence.plan', { workItems: body.workItems }], ['evidence.slot_filled', { slot: 'plan' }]] };
  }
  if (slot === 'requirements') {
    return { evidence: [['evidence.slot_filled', { slot: 'requirements', requirementIds: body.requirements.map((r) => r.id) }]] };
  }
  return { evidence: [['evidence.slot_filled', { slot }]] };
}

export function createEngine({
  record,
  ports,
  integrateMaxAttempts = INTEGRATE_MAX_ATTEMPTS,
  selfCheckMaxRetries = SELF_CHECK_MAX_RETRIES,
  newCaseId = () => crypto.randomUUID(),
  // Test seam. The real rules never return two steps of the top rank, so a tie needs this.
  legalStepsOf = legalSteps,
}) {
  // When the model ids are given, the gauge model must differ from the propose model (spec 10.2 bullet 11). Refused here,
  // at construction, before any call.
  if (ports?.models !== undefined) {
    const why = checkModelsDiffer(ports.models?.propose, ports.models?.gauge);
    if (why !== null) throw new TypeError(why);
  }
  // Every event in global order, with its global index, grouped by case.
  function snapshot() {
    const all = record.all();
    const byCase = new Map();
    all.forEach((event, index) => {
      const entry = { event, index };
      const list = byCase.get(event.caseId);
      if (list) list.push(entry);
      else byCase.set(event.caseId, [entry]);
    });
    return { all, byCase };
  }

  // The approved plan of a case: the latest evidence.plan written before its current Execute entry.
  function approvedItems(snap, caseId, entryIndex) {
    const plans = (snap.byCase.get(caseId) ?? []).filter(
      ({ event, index }) => event.type === 'evidence.plan' && index < entryIndex,
    );
    return plans.length > 0 ? plans.at(-1).event.payload.workItems : [];
  }

  // A work item is released in this Execute entry only by a task.created that names this parent and
  // the item, at a global index after the entry. A release from an earlier entry does not count.
  function releasedSince(snap, parentId, workItemId, entryIndex) {
    return snap.all.some(
      (ev, index) => index > entryIndex && ev.type === 'task.created' &&
        ev.payload.parentCaseId === parentId && ev.payload.workItemId === workItemId,
    );
  }

  function pendingItems(snap, caseId, entryIndex) {
    return approvedItems(snap, caseId, entryIndex).filter((w) => !releasedSince(snap, caseId, w.id, entryIndex));
  }

  // Returns why a task.created may not be written, whatever its actor, or null. A release needs a
  // change case in Execute that can release now (the rules' own release step), and an approved,
  // unreleased work item of that case.
  function releaseRefusal(snap, parentId, workItemId) {
    if (!nonEmpty(workItemId)) return 'workItemId must be a non-empty string';
    const parent = viewOf(snap, parentId);
    if (parent.state.kind !== 'change') return 'parentCaseId does not name a change case';
    if (parent.state.state !== 'Execute') return 'work items are released only while the parent is in Execute';
    const releases = legalStepsOf(parent.state, parent.lastEvent, parent.facts)
      .some((s) => s.action === 'record' && s.target === 'task.created' && s.opens === 'task');
    if (!releases) return 'release is not a legal step of the parent case';
    const { entryIndex } = parent;
    if (!approvedItems(snap, parentId, entryIndex).some((w) => w.id === workItemId)) {
      return 'workItemId is not in the approved plan of the parent case';
    }
    if (releasedSince(snap, parentId, workItemId, entryIndex)) {
      return 'workItemId is already released under the parent case';
    }
    return null;
  }

  // The child task cases whose parent is this case, each with its view.
  function childViews(snap, caseId) {
    const views = [];
    for (const [id, entries] of snap.byCase) {
      if (id === caseId) continue;
      const first = entries.find(({ event }) => isTransition(event.type));
      if (first === undefined || kindOf(first.event.type) !== 'task') continue;
      const view = viewOf(snap, id);
      if (view.state.parent === caseId) views.push(view);
    }
    return views;
  }

  function blockerOpen(evidence) {
    const open = new Set();
    for (const { event } of evidence) {
      if (event.type === 'evidence.blocker') open.add(event.payload.findingId);
      else if (event.type === 'evidence.blocker_cleared') open.delete(event.payload.findingId);
    }
    return open.size > 0;
  }

  // Facts for a case that has entered its current state. Keys that are absent at entry are omitted.
  function factsOf(snap, view) {
    const { state, entryIndex, evidence, transitions, caseId } = view;
    const sinceEntry = (type) => evidence.filter(({ event, index }) => event.type === type && index > entryIndex);
    const latestSince = (type, pred = () => true) =>
      sinceEntry(type).map(({ event }) => event.payload).filter(pred).at(-1);

    if (state.kind === 'change') {
      const children = childViews(snap, caseId);
      const f = {
        openChildren: children.filter((c) => c.state.state !== 'Closed').length,
        blockerOpen: blockerOpen(evidence),
      };
      if (state.state === 'Define' || state.state === 'Plan') {
        const slot = state.state === 'Define' ? 'requirements' : 'plan';
        f.slotFilled = latestSince('evidence.slot_filled', (p) => p.slot === slot) !== undefined;
      }
      if (state.state === 'Execute') {
        f.childEscalated = children.some(
          (c) => c.state.state === 'Closed' && c.state.closure.reason === 'Escalated' &&
            c.transitions.at(-1).index > entryIndex,
        );
        f.pendingWorkItem = pendingItems(snap, caseId, entryIndex).length > 0;
      }
      if (state.state === 'Verify') {
        const acceptance = latestSince('evidence.acceptance');
        if (acceptance !== undefined) f.acceptanceEvidence = acceptance.passed;
      }
      return f;
    }

    switch (state.state) {
      case 'Implement': {
        const scope = latestSince('evidence.scope');
        return { outOfScope: scope === undefined ? false : scope.outOfScope };
      }
      case 'SelfCheck': {
        const f = {};
        const check = latestSince('evidence.self_check');
        if (check !== undefined) f.selfCheckPassed = check.passed;
        // Off-by-one: retries are left after failure k while k <= max. The failure being judged is
        // failure k, which is the task.check_failed count so far plus one, because the check_failed
        // event for this failure is not written yet. With max 2, failures 1 and 2 retry and failure
        // 3 exhausts, so 3 self checks run in all. With max 0, the first failure exhausts.
        const failuresBefore = transitions.filter(({ event }) => event.type === 'task.check_failed').length;
        f.retriesLeft = failuresBefore + 1 <= selfCheckMaxRetries;
        return f;
      }
      case 'Integrate': {
        const f = {};
        for (const fact of MERGE_FACTS) {
          const merge = latestSince('evidence.merge', (p) => p.fact === fact);
          if (merge !== undefined) f[fact] = merge.value;
        }
        return f;
      }
      default:
        return {};
    }
  }

  // The view of one case: state from its transition events only, the index of the event that
  // entered the current state, the evidence, the last transition and the facts.
  function viewOf(snap, caseId, kindHint = null) {
    const entries = snap.byCase.get(caseId) ?? [];
    const transitions = entries.filter(({ event }) => isTransition(event.type));
    const evidence = entries.filter(({ event }) => isEvidence(event.type));
    const kind = transitions.length > 0 ? kindOf(transitions[0].event.type) : kindHint;
    let state = kind ? foldCase(kind, []) : NONE(null);
    let entryIndex = -1;
    for (const { event, index } of transitions) {
      const next = applyEvent(state, event);
      if (next.state !== state.state) entryIndex = index;
      state = next;
    }
    const view = {
      caseId,
      state,
      entryIndex,
      transitions,
      evidence,
      lastEvent: transitions.length > 0 ? transitions.at(-1).event : null,
    };
    view.facts = state.state === 'None' ? {} : factsOf(snap, view);
    return view;
  }

  function newRun() {
    return { appended: [], queue: [], queued: new Set(), outcomes: new Map(), steps: 0 };
  }

  function enqueue(run, caseId) {
    if (run.queued.has(caseId)) return;
    run.queued.add(caseId);
    run.queue.push(caseId);
  }

  // The only write path: every event the engine writes goes through here. A case that gets an
  // event is queued again, and so is its parent. A model call does not change any fact, so it is
  // not queued: queuing it would ask triage again for the same tie.
  function appendEvent(run, caseId, actor, type, payload, requeue = true) {
    const stored = record.append({ caseId, actor, type, payload });
    run.appended.push(stored);
    if (requeue) {
      enqueue(run, caseId);
      const parent = record.byCase(caseId).find((ev) => isTransition(ev.type))?.payload.parentCaseId;
      if (parent !== undefined) enqueue(run, parent);
    }
    return stored;
  }

  // Writes a transition only when the rules allow it now. Returns { ok: true } or { ok: false, reason }.
  function appendTransition(run, caseId, actor, type, payload) {
    const view = viewOf(snapshot(), caseId, kindOf(type));
    const check = checkEvent(view.state, { caseId, type, payload, actor }, view.facts);
    if (!check.ok) return check;
    appendEvent(run, caseId, actor, type, payload);
    return { ok: true };
  }

  function appendEvidence(run, caseId, type, payload) {
    assertEvidence(type, payload);
    appendEvent(run, caseId, SYSTEM, type, payload);
  }

  const stopIfRefused = (caseId, result) => (result.ok ? null : blocked(caseId, result.reason));

  // Asks the triage role to choose on a tie. Returns the offered step it chose, or null.
  function chooseByTriage(run, caseId, candidates) {
    const answer = callPort(ports, 'triage', 'choose', { caseId, candidates });
    if (answer === null || typeof answer !== 'object' || !nonEmpty(answer.model)) {
      throw new TypeError('triage port must return { model, choice } with a model name');
    }
    const offered = candidates.map(shape);
    const chosen = answer.choice !== null && typeof answer.choice === 'object' ? shape(answer.choice) : null;
    const index = chosen === null ? -1 : candidates.findIndex((s) => isDeepStrictEqual(shape(s), chosen));
    if (index === -1) {
      appendEvent(run, caseId, SYSTEM, 'evidence.model_call', modelCallPayload({
        model: answer.model,
        input: offered,
        output: null,
        result: { ok: false, reason: 'not an offered step' },
      }), false);
      return null;
    }
    appendEvent(run, caseId, SYSTEM, 'evidence.model_call', modelCallPayload({
      model: answer.model,
      input: offered,
      output: offered[index],
      result: { ok: true },
    }), false);
    return candidates[index];
  }

  function releaseWorkItem(run, caseId) {
    const snap = snapshot();
    const [item] = pendingItems(snap, caseId, viewOf(snap, caseId).entryIndex);
    if (item === undefined) return blocked(caseId, 'no unreleased work item');
    const childId = newCaseId();
    if (!nonEmpty(childId)) throw new TypeError('newCaseId must return a non-empty string');
    const result = appendTransition(run, childId, SYSTEM, 'task.created', {
      parentCaseId: caseId,
      workItemId: item.id,
    });
    return stopIfRefused(caseId, result);
  }

  // The requirement ids of this case, from the LATEST requirements slot_filled evidence. A newer event with no ids
  // gives undefined, so an older event's ids are never used. undefined when there is no such evidence.
  function latestRequirementIds(caseId) {
    const latest = viewOf(snapshot(), caseId).evidence
      .map(({ event }) => event)
      .filter((e) => e.type === 'evidence.slot_filled' && e.payload.slot === 'requirements')
      .at(-1);
    return latest?.payload.requirementIds;
  }

  // One code criterion on the answer body. Returns null when it passes, { values } when it fails, or { blocked }
  // when its input is not available. A criterion whose port is absent is never a pass. An unknown check throws.
  function codeVerdict(caseId, check, body) {
    switch (check) {
      case 'plan_files_in_graph':
        if (typeof ports?.graph?.hasFile !== 'function') {
          return { blocked: 'plan_files_in_graph needs the code graph (U12)' };
        }
        return checkPlanFilesInGraph(body.workItems, (path) => {
          const present = ports.graph.hasFile(path);
          if (typeof present !== 'boolean') throw new TypeError('graph port hasFile must return a boolean');
          return present;
        });
      case 'plan_criteria_covered': {
        const requirementIds = latestRequirementIds(caseId);
        if (requirementIds === undefined) {
          return { blocked: 'plan_criteria_covered needs requirements evidence' };
        }
        return checkPlanCriteriaCovered(body.workItems, requirementIds);
      }
      case 'plan_no_cycles':
        return checkPlanNoCycles(body.workItems);
      case 'plan_ontology_consistent': {
        if (typeof ports?.ontology?.check !== 'function') {
          return { blocked: 'plan_ontology_consistent needs the ontology (U13)' };
        }
        const why = ports.ontology.check(body);
        if (why === null) return null;
        if (!nonEmpty(why)) throw new TypeError('ontology port check must return null or a non-empty string');
        return { values: { justification: why } };
      }
      default:
        throw new TypeError('unknown code check ' + check);
    }
  }

  // The gauge is configured when its port and both model ids are present. A slot with gauge criteria is blocked without it.
  const gaugeConfigured = () => typeof ports?.gauge?.judge === 'function' &&
    nonEmpty(ports?.models?.propose) && nonEmpty(ports?.models?.gauge);

  // Asks the gauge one gauge criterion per call, in priority order, and stops at the first failure (spec 9.4, 10.3 bullets
  // 5 to 10). Each reply is read against the answer's strings and recorded as a triage model call (spec 10.2 bullet 12).
  // Returns null when every gauge criterion passes, or { criterion, kind, values } for the first failure, where kind is
  // No or Not sure. The gauge gets a copy of the answer, so the answer that is written is the one the code criteria
  // examined. An unreadable reply records its model_call with ok false, then throws TypeError. A reply from another model
  // throws with no model_call: that call goes unrecorded (decision 3 of U7; spec 10.2 bullet 12 is not met for it).
  function judgeGauge(run, caseId, slot, gaugeCriteria, body) {
    const strings = answerStringsOf(body);
    for (const criterion of gaugeCriteria) {
      const misuse = gaugeProblem(criterion);
      if (misuse !== null) throw new TypeError(misuse);
      const reply = callPort(ports, 'gauge', 'judge', {
        caseId,
        criterion: { id: criterion.id, version: criterion.version, question: criterion.question },
        slot,
        answer: structuredClone(body),
      });
      if (reply === null || typeof reply !== 'object' || reply.model !== ports.models.gauge) {
        throw new TypeError('gauge port must return { model, verdict } with the configured gauge model');
      }
      const read = readGaugeVerdict(reply.verdict, strings);
      const input = { criterionId: criterion.id, criterionVersion: criterion.version, slot, answer: body };
      let result;
      if (!read.ok) result = { ok: false, reason: read.problems.join('; ') };
      else if (read.downgrade !== null) result = { ok: false, reason: read.downgrade };
      else result = { ok: true };
      appendEvent(run, caseId, SYSTEM, 'evidence.model_call', modelCallPayload({
        model: reply.model,
        input,
        output: gaugeOutput(reply.verdict),
        result,
      }), false);
      if (!read.ok) throw new TypeError('gauge reply refused: ' + read.problems.join('; '));
      if (read.verdict === 'Yes') continue;
      const values = read.verdict === 'No' ? { reason: read.reason, quote: read.quote } : { reason: read.reason };
      return { criterion, kind: read.verdict, values };
    }
    return null;
  }

  // Writes an answer that passed every check, as the writes answerWrites gives. An event_choice answer is a transition
  // that the rules check; any other is evidence. Every evidence entry is checked before the first one is written.
  function writeAnswer(run, caseId, slotDef, slot, body) {
    const result = answerWrites(slotDef, slot, body);
    if (result.transition) {
      const { type, payload } = result.transition;
      return stopIfRefused(caseId, appendTransition(run, caseId, ROLE_PROPOSE, type, payload));
    }
    result.evidence.forEach(([type, payload]) => assertEvidence(type, payload));
    for (const [type, payload] of result.evidence) appendEvidence(run, caseId, type, payload);
    return null;
  }

  // Fills a slot from the propose role. Each reply is read against the slot contract first. A non-answer waits, with
  // no write and no attempt spent. An answer is checked by the code criteria in priority order: a blocked criterion
  // blocks the step, and a failed one is coached and asked again, up to the slot's attempt budget. An answer that passes
  // every code criterion is judged by the gauge, one gauge criterion per call in priority order (U7). A No or a Not sure
  // is a failure, coached and counted the same way. An answer that passes every gauge criterion is written.
  function fillSlot(run, caseId, step) {
    const defs = getSlotDefinitions();
    if (!Object.hasOwn(defs.slots, step.slot)) throw new TypeError('unknown slot ' + step.slot);
    const slotDef = defs.slots[step.slot];
    const codeCriteria = codeCriteriaOf(slotDef);
    const gaugeCriteria = gaugeCriteriaOf(slotDef);
    let failedAnswers = 0;
    let coach = null;
    for (;;) {
      // The request carries the slot's schema and criteria (spec 10.2 bullet 7), and the coach once there is one.
      const args = { caseId, step, schema: slotDef.body, criteria: slotDef.criteria };
      const reply = callPort(ports, 'propose', 'fill', coach === null ? args : { ...args, coach });
      const read = readEnvelope(reply, slotDef, step.targets);
      if (!read.ok) throw new TypeError('propose reply refused: ' + read.problems.join('; '));
      const { envelope } = read;
      if (envelope.kind !== 'answer') return { status: 'waiting', caseId, step, envelope };
      const verdicts = codeCriteria.map((criterion) => ({
        criterion,
        verdict: codeVerdict(caseId, criterion.check, envelope.body),
      }));
      const stuck = verdicts.find(({ verdict }) => verdict?.blocked !== undefined);
      if (stuck !== undefined) return blocked(caseId, stuck.verdict.blocked);
      // A failed code criterion is coached first. Only an answer that passes every code criterion reaches the gauge.
      let failure;
      const failed = verdicts.find(({ verdict }) => verdict !== null);
      if (failed !== undefined) {
        failure = { criterionId: failed.criterion.id, text: fillCoachText(failed.criterion.coach_prompt, failed.verdict.values) };
      } else {
        // A slot with gauge criteria is blocked, with no write and no coach, until the gauge port is configured (U7).
        if (gaugeCriteria.length > 0 && !gaugeConfigured()) {
          return blocked(caseId, 'gauge port not configured: ' + gaugeCriteria[0].id);
        }
        const judged = judgeGauge(run, caseId, step.slot, gaugeCriteria, envelope.body);
        if (judged === null) return writeAnswer(run, caseId, slotDef, step.slot, envelope.body);
        // Not sure is a failed verdict (spec 9.3, 10.3 bullet 8): it is coached with the fixed Not sure text.
        const coachPrompt = judged.kind === 'Not sure' ? NOT_SURE_COACH : judged.criterion.coach_prompt;
        failure = { criterionId: judged.criterion.id, text: fillCoachText(coachPrompt, judged.values) };
      }
      failedAnswers += 1;
      // The stop after two identical failures in a row is spec 9.4 and 10.3 bullet 12, owned by U8. Until U8 lands,
      // the cap of budget.attempts is the only stop.
      if (failedAnswers >= slotDef.budget.attempts) return blocked(caseId, 'slot attempts exhausted: ' + step.slot);
      coach = failure;
    }
  }

  function codeWork(run, caseId, step) {
    const view = viewOf(snapshot(), caseId);
    if (view.state.state === 'Integrate') {
      const since = view.evidence.filter(({ index }) => index > view.entryIndex).map(({ event }) => event);
      const attempts = since.filter((e) => e.type === 'evidence.attempt' && e.payload.state === 'Integrate').length;
      if (attempts >= integrateMaxAttempts) {
        const recorded = since.some((e) => e.type === 'evidence.attempts_exhausted' && e.payload.state === 'Integrate');
        if (!recorded) appendEvidence(run, caseId, 'evidence.attempts_exhausted', { state: 'Integrate' });
        return blocked(caseId, 'integrate attempts exhausted');
      }
    }
    appendEvidence(run, caseId, 'evidence.attempt', { step: step.target ?? 'work', state: view.state.state });
    const result = callPort(ports, 'code', 'run', { caseId, step });
    if (result === null || typeof result !== 'object' || typeof result.done !== 'boolean' || !Array.isArray(result.evidence)) {
      throw new TypeError('code port must return { done, evidence }');
    }
    const allowed = CODE_EVIDENCE[view.state.state] ?? [];
    for (const entry of result.evidence) {
      if (!isPlainObject(entry) || !allowed.includes(entry.type)) {
        throw new TypeError(`code port may not write ${entry?.type} in state ${view.state.state}`);
      }
      assertEvidence(entry.type, entry.payload);
    }
    for (const entry of result.evidence) appendEvidence(run, caseId, entry.type, entry.payload);
    if (step.target !== null && result.done) {
      return stopIfRefused(caseId, appendTransition(run, caseId, SYSTEM, step.target, {}));
    }
    return null;
  }

  // Does the step. Returns an outcome when the case stops here, or null when it goes on.
  function execute(run, caseId, step) {
    if (step.action === 'fill_slot') return fillSlot(run, caseId, step);
    if (step.action === 'code_work') return codeWork(run, caseId, step);
    if (step.action === 'record' || step.action === 'close') {
      if (step.opens === 'task') return releaseWorkItem(run, caseId);
      return stopIfRefused(caseId, appendTransition(run, caseId, SYSTEM, step.target, {}));
    }
    throw new TypeError(`unexpected step action ${step.action}`);
  }

  // Runs queued cases until the queue is empty. Returns null, or the reason the budget stopped the run.
  function advance(run) {
    while (run.queue.length > 0) {
      const caseId = run.queue.shift();
      run.queued.delete(caseId);
      const { state, facts, lastEvent } = viewOf(snapshot(), caseId);
      if (state.state === 'Closed') {
        run.outcomes.set(caseId, { status: 'closed', caseId, reason: state.closure.reason });
        continue;
      }
      const sel = selectStep(legalStepsOf(state, lastEvent, facts));
      if (sel.outcome === 'none') {
        run.outcomes.set(caseId, blocked(caseId, blockReason(state, facts) ?? 'no legal step'));
        continue;
      }
      let step = sel.outcome === 'step' ? sel.step : chooseByTriage(run, caseId, sel.steps);
      if (step === null) {
        run.outcomes.set(caseId, blocked(caseId, 'triage answer not a legal step'));
        continue;
      }
      if (step.action === 'ask_user' || step.action === 'ask_approval') {
        run.outcomes.set(caseId, { status: 'waiting', caseId, step });
        continue;
      }
      if (run.steps >= STEP_BUDGET) return `step budget of ${STEP_BUDGET} steps used`;
      run.steps += 1;
      const outcome = execute(run, caseId, step);
      if (outcome !== null) run.outcomes.set(caseId, outcome);
    }
    return null;
  }

  function submit(command) {
    const refusal = commandProblem(command);
    if (refusal !== null) return { ok: false, reason: refusal };
    const { caseId, type, payload, actor } = command;
    const snap = snapshot();
    const view = viewOf(snap, caseId, kindOf(type));
    const check = checkEvent(view.state, { caseId, type, payload, actor }, view.facts);
    if (!check.ok) return { ok: false, reason: check.reason };
    if (type === 'task.created') {
      const why = releaseRefusal(snap, payload.parentCaseId, payload.workItemId);
      if (why !== null) return { ok: false, reason: why };
    }
    const run = newRun();
    appendEvent(run, caseId, actor, type, payload);
    const halted = advance(run);
    const outcome = halted === null ? run.outcomes.get(caseId) : { status: 'stopped', reason: halted };
    return { ok: true, events: run.appended, outcome };
  }

  return Object.freeze({
    submit,
    state: (caseId) => viewOf(snapshot(), caseId).state,
    facts: (caseId) => viewOf(snapshot(), caseId).facts,
    steps: (caseId) => {
      const view = viewOf(snapshot(), caseId);
      return legalStepsOf(view.state, view.lastEvent, view.facts);
    },
  });
}
