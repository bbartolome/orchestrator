// Engine loop: commands in, events out. Implements spec.md section 6 (the loop), 10.1 (state
// comes from events only), 10.2 (the rules pick the step; the triage role selects only on a
// tie; a structured command is not interpreted by triage; every model call is recorded), 10.8
// (a blocked change case gives its block reason), and 12 decisions 1 to 4 and 12.2 (the event
// record is the only write path). The engine makes no model, network or clock call of its own;
// the only timestamps are the record's own.
//
// U23 (spec 10.8 bullet 3): a block is justified from the record. Each covered block site writes one evidence.block {kind, reason, refs}
// with no requeue. kind is one of BLOCK_KINDS (the 13 kinds of the closed set, each decided per block return). refs are event ids, never a secret value. The
// justification has two shapes, told apart by Array.isArray: the open-child block returns its array of statements (case-state.js), and an
// evidence-based block returns {kind, caseId, reason, refs} when its evidence.block is the case's own last event, else null. The two shapes
// are kept on purpose: unifying them changes the pinned open-child array and needs the parent's approval (a U23b limit). Navigator session
// b53b216745b143169bcf4246b826d918 decided Q1 to Q3 and the shape.
//
// VOCABULARY (U25 Part B, parent ruling): evidence.inference, written once per plan attempt by the engine, not requeued, when
// ports.ontology.inferFor is supplied. No src module supplies ports.ontology yet, so this path is tested only.
// Its payload is exactly { facts, versions } (inferenceProblem). The write is at the plan ontology check, before the check.
//
// LIMITS (each is owned by a later unit; neither is changed here):
// (a) RESOLVED in U18 (spec 10.2 bullet 12). Propose and code port calls are recorded as evidence.model_call with role propose or code.
//     The gauge is the triage role (spec 9.1). A propose record names the configured propose model (a reply has no model id, limit (e)).
//     A code record names the reply's model, or 'code port' when the reply names none (Navigator decision, task kguzblgbt).
// (b) code_work with done false is capped by CODE_WORK_MAX_ATTEMPTS outside Integrate, and by INTEGRATE_MAX_ATTEMPTS
//     in Integrate (U8). The step budget stays as a backstop. When the budget stops a run, the cases still queued are
//     dropped and nothing resumes them, even after a restart. A later run must submit a command to resume them.
// (c) A port that returns malformed output throws TypeError before that entry is written. Earlier
//     writes in the same step may stay on disk: an evidence.attempt means an attempt started, and
//     the case state does not change. The step runs again, so the port must be safe to repeat.
//     This limit applies to the propose and code ports. The tie path (chooseByTriage, U11a) does not throw on a malformed or foreign
//     reply (parent ruling, widening U11 item 4): a reply that is not an object, has no non-empty model name, or names another model
//     is recorded with result ok false and a bounded raw copy, and the case is blocked. A triage port or model that is not configured
//     blocks with no call. A port that itself throws still throws.
// (d) RESOLVED in U10. change.plan_approved and change.requirements_approved are guarded by slotFilled === true
//     (case-state.js). After a re-entry into Plan, the old plan's work items are no longer released again, because
//     the plan must be filled again first. An amendment or a rejection of Define or Plan clears slotFilled too (engine.js factsOf).
//     At Verify they clear nothing (limit (i)).
// (h) The one-question rule (spec 10.4 bullet 5) holds because a parent with an open child is blocked
//     (legal-steps.js executeSteps returns no step while openChildren > 0). The Verify approval also needs openChildren 0
//     (the change.outcome_accepted guard); the Define and Plan approvals rely on the state machine alone. enqueue reaches
//     only the case that got an event and its parent, so one submit leaves at most one waiting case. A future rule that lets
//     two cases wait at once breaks this: it must add a selector in submit and a re-queue of the waiting cases in advance,
//     or the second question is dropped. The rule also assumes that change.task_escalated (system only, and with no open-child
//     guard in case-state.js) is never submitted from outside the engine. commandActorProblem accepts a system actor from any
//     caller, so a submitted change.task_escalated with a child open would put the parent in Plan with a child open, and two
//     questions could then wait. Keep system commands internal, or add NO_OPEN to that entry. This is a pre-U10 gap, not fixed here.
// (k) Records written before U10 are folded again on every read (applyEvent checks the actor rules). A record with a non-user
//     change.accepted, a user or role write of change.task_escalated, change.tasks_resolved or change.criterion_unmet, or a
//     role or system write of change.requirements_approved or change.plan_approved would now throw in viewOf, and the case
//     could not be read. No migration exists. Such records should not exist in this repo; check an existing event store
//     before upgrading.
//     A test drives a parent and a child (test/approval.test.js).
// (i) Amend and Reject at Verify (U10a; spec 10.4 bullet 4). The outcome approval request of Verify offers Approve, Amend and Reject.
//     While the outcome approval is waiting, Amend and Reject are accepted (submitOutcomeApproval). Each writes a slot-free record and the
//     case stays in Verify: evidence.amendment { text } (the text is bounded like an amendment) or evidence.rejection {} (no text).
//     Nothing is filled or cleared, because Verify has no approval slot (slotFilled is computed only for Define and Plan, engine.js factsOf).
//     Approve closes the case through change.outcome_accepted (user only, with its guards; spec 10.4 bullet 3). Spec 10.4 bullet 4 holds at Verify.
//     Not decided, so not built: what happens after the Verify record (a new proposal, a transition, or where the text goes). The Verify
//     amendment text is stored and read by no code. Free text stays closed at Verify (submitText refuses it, NO_ACTION_TEXT).
// (j) A rejection (U10) in Define or Plan leaves the state unchanged and carries no text. The next propose call may return the same
//     proposal, because the rejection gives the propose role no new input. Navigator decision, option C. At Verify a rejection
//     calls no propose role: the outcome approval waits again (limit (i)).
// (e) A slot with gauge criteria is blocked when ports.gauge or ports.models is absent (U7; no write, no coach, no
//     attempt). The attempts of a slot are evidence.slot_attempt events, read from the record since the entry into the
//     state (U8). A Not sure verdict counts as a failed verdict. The U9 request paths (Ask user and Tool request) run their gates,
//     and their budgets stop the slot. A request that reaches gate 5 with no gauge port is blocked with no record (U9).
//     Spec 10.2 bullet 11 is checked as configuration only:
//     ports.models.propose is not compared with the model that answered a propose call, because a propose reply
//     carries no model id. A reply from another gauge model is recorded with ok false, then throws (U18; see judgeGauge).
// (f) The coach text of a failed attempt is not stored (U8). After a restart, the first propose call for the slot has no
//     coach. The attempt count and the stop are durable: they are read from evidence.slot_attempt. A fix is a later unit.
//     A waiting question drops the attempt coach in the same way: the Answer starts a fill with no coach (U9; parent ruling 2).
// (g) U9 request limits. The gate 4 search reads the case file, then the code graph port (U12). The graph half is wired: a missing
//     graph port gives not_built, and a graph miss passes to gate 5. The read-only tool allowlist is the six graph tools (U12).
//     Gate 3 checks that the criterion belongs to the slot, not that it is open (per-criterion verdicts are not
//     recorded). The results of a fill (known and sent tool results) are not persisted: after a restart they come back only when
//     a request repeats and gate 4 finds it known. A question's "one question" check is a heuristic (one line, one question mark).
//     A known request spends no budget. A second known hit on one request key in the same state entry stops the slot as no
//     progress (U9). The request budget stop is not a record: after a re-advance, the next propose call may write one more
//     refused request before the stop. A known repeat past a used-up budget is refused at gate 2 and the slot stops, because
//     gate 2 runs before gate 4 (spec 9.6; parent ruling 1). Example: the user_questions budget is 2, Q1 and Q2 are answered,
//     and the model asks Q1 again. It is refused with "the user_questions budget of 2 is used up", and the slot stops with
//     "slot requests exhausted: plan". A question that still waits with the same key returns its request id, with no record
//     and no spend (U9; parent ruling 3). The gate 5 refusal coach carries the gauge's free-text reason. This is gauge output
//     carried into the coach, not yet capped or fixed (open item; U9 review).
//     Gate 5 uses judgeGauge with the fixed necessity criterion; a stored answer enters a propose call as data (spec 10.7).
//     The Answer command's closed-case refusal is tested in test/approval.test.js (U10, parent ruling R4).
// Free text (U11; spec 6, 7.2) goes through submitText, never submit. The triage port maps the text to a closed list of events
// (src/interpret.js). A mapping at or above THRESHOLD is applied through submit with the user actor. Parent decisions are recorded
// in the PR and the handoff, not here. Each limit below is a placeholder or an owner question.
// (l) A malformed or unreadable triage reply, or one from another model, records the call (result ok false) and then asks one
//     question with the reason. This differs from limit (c) on purpose: a user's free text must not crash submit. A port that throws
//     still throws, as in limit (c). Parent decision (U11). For such a reply the output is a bounded raw copy, { raw, truncated }: raw is
//     the reply as JSON, cut at RAW_REPLY_LIMIT characters, and truncated says it was cut (spec 10.2 bullet 12; parent ruling 1). A valid
//     reply keeps only its filtered candidates and the count of dropped types. The model field is the model that answered, capped at
//     MODEL_NAME_LIMIT characters, so a foreign reply names its own model.
// (m) The closed list is empty in Verify, Execute, Closed, and in Define or Plan with no filled slot. Then there is no model call
//     and no question, and the refusal carries NO_ACTION_TEXT, because no event can come from text there. Parent decision.
// (n) An interpret question is counted against the user_questions budget of its slot in Define and Plan. In a state with no slot
//     (Intake here) it is capped by INTERPRET_QUESTION_LIMIT, a placeholder for the owner. Only one interpret question waits per case (r).
// (o) Free text is refused while a U9 ask_user question waits, and the refusal names its requestId and the Answer command. The typed
//     Answer command refuses an interpret question. Free text is accepted while an interpret question waits; its reply answers it.
//     Only a question of the current state entry counts (waitingRequestOf). A structured command closes a waiting question first (r),
//     so an earlier question does not normally survive a state change.
// (p) The text of a model call is stored inline, as for the gauge (owner item e). The tie path (chooseByTriage) uses the same
//     model check as the interpret path (U11a; spec 10.2 bullet 11): the reply must be an object whose model is ports.models.gauge
//     and not ports.models.propose. A reply that fails it is recorded with result ok false and blocks the case, with no step applied.
// (q) When an interpret question waits and the reply maps to an amendment, the amendment text is that reply, not the text the
//     question asked about. The user's change content can be lost (review finding 2). The test pins this. Owner or parent decision.
// (r) A structured command that reaches submit (Answer, Amend, Reject, or any transition such as an approval, a withdrawal or an
//     acceptance) applied while an interpret question waits closes that question first, with a system-written evidence.answer whose
//     answer is 'superseded by <type>'. The question is then not open, so the case never has two interpret questions waiting.
//     Owner item (8) may choose a different closing text. The mapped free-text path closes its own question with the user's text.
// (v) U18 (spec 10.2 bullet 12; spec 10.3 bullet 18). Every model call is recorded (recordModelCall), and each attempt carries its code verdicts.
//     Limits left open: a blocked code check (a check that cannot run, such as plan_files_in_graph without the graph port) returns blocked and
//     writes no slot_attempt and no reason, because blocked reasons are not recorded anywhere (Navigator decision, task kieqlnttb). The
//     propose model is 'propose port' when ports.models.propose is not configured. A code record's input holds the method and the step target;
//     the tool result passed back to the port is not recorded, and the port's reply is never read a second time (U16 review finding 1).
//     A secret in a model name leaves no model_call, only secret_refused. A gauge failure names its gauge criterion in failed, and that
//     verdict is in evidence.model_call, not in verdicts, which hold the code criteria only (Navigator decision, task kvtkjly7b).
// (s) A budget refusal of an interpret question writes an evidence.request with outcome refused, empty gates and the budget reason
//     in refusal, with its request id, so each request is on the record (spec 10.3; parent ruling 2). The question is not asked. The
//     refused request counts in the budget as every refused request does (requestsOf); the budget is used up, so no outcome changes.
// (t) The ask_user graph half has no criterion rows: no criterion has a subject field in the case state (spec 10.3 bullet 15). The
//     graph half of ask_user is therefore a pass on every miss until rows exist. Labelled (t): (l) to (s) are taken above.
// (u) U16 scope (src/scope.js; spec 7.4, 10.7 bullets 3 and 4). A code port with only run() is not call-mediated: its tool calls are not
//     examined, and only a port that offers next() gets the per-call check. Test runs are not examined per call: a test run is a code
//     tool call with no path, which is refused in Implement, and the per-call loop does not run in SelfCheck (Navigator Q7). Command
//     scope is not covered: a work item has files only. The work area is checked at the start of code work, but the OS sandbox is outside
//     this repository and is not built. A work-area refusal is returned as blocked with no record (Navigator Q5), as a missing port is.
//     A turn-cap block is retried through the attempt cap, so the calls are bounded by CODE_WORK_MAX_ATTEMPTS * CODE_CALL_MAX_TURNS. A
//     tool result of a code call is passed to the port but is not recorded; only the scope decision is on the record.
//     (u1) Only arguments.path is examined (Navigator Q6). Every other argument reaches the tool port unexamined. A tool with a second
//          path argument, such as a move's destination, is therefore NOT checked against the scope. This is the largest limit of U16.
//     (u2) The work area is checked at the start of every code state, not only in Implement (Navigator Q4 and Q5).
//     (u3) A tool call that throws after its allowed evidence.scope row leaves that row with no tool result, as the run() path does.
//     (u4) In the per-call path the port may not write evidence.scope, and a next() reply must be a call or done true. done false
//          with no call is refused with TypeError.
import crypto from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import {
  CLOSURE_REASON, applyEvent, blockJustification as blockJustificationOf, blockReason, checkEvent, evidenceBlockJustification, foldCase,
} from './case-state.js';
import { legalSteps, selectStep } from './legal-steps.js';
import { NECESSITY_CRITERION, NOT_SURE_COACH, REQUEST_REFUSED_COACH, getSlotDefinitions, readEnvelope } from './slot-contracts.js';
import { GRAPH_TOOLS, READ_ONLY_TOOLS, requestKey, runGates } from './request-gates.js';
import { checkPlanFilesInGraph, checkPlanCriteriaCovered, checkPlanNoCycles, fillCoachText } from './code-criteria.js';
import { VERDICTS, answerStringsOf, checkModelsDiffer, gaugeProblem, readGaugeVerdict } from './gauge.js';
import { NO_ACTION_TEXT, QUESTION_TEXT, REASON_TEXT, closedEventsFor, decide, parseInterpretation } from './interpret.js';
import { WORK_AREA, checkToolCall, scopeFiles, workAreaProblem } from './scope.js';
import { CONTENT_CLASSES, MODEL_ROLES, checkEgress, checkNoSecrets, stripReasoning, toPlainData } from './data-control.js';
import { SETTINGS_EVENT, createEgressStore, settingsEventProblem } from './egress-store.js';
import {
  SESSION_ATTACHED,
  SESSION_DETACHED,
  bindingOf,
  changesWithChildren,
  detachBoundary,
  isSessionCaseId,
  sessionCaseId,
  sessionEventProblem,
  sessionIdProblem,
  summaryOf,
} from './sessions.js';
import { checkNames, isSettingsCaseId, repositoryIdProblem, settingsCaseId, validateSetting } from './profiles.js';
import { ONTOLOGY_VERSION } from './ontology.js';
import { POLICY_VERSION } from './policy-rules.js';
import { noBlockerOpen } from './closed-checks.js';

// The limit on code work in Integrate, counted from each entry into Integrate. A placeholder; U8 keeps it.
export const INTEGRATE_MAX_ATTEMPTS = 3;
// The limit on retries after failed checks. A placeholder; U8 keeps it. Spec line 376 is an owner question.
export const SELF_CHECK_MAX_RETRIES = 2;
// The limit on code work with done false in any state other than Integrate, counted from each entry into the state (U8).
// A placeholder, like INTEGRATE_MAX_ATTEMPTS.
export const CODE_WORK_MAX_ATTEMPTS = 3;
// The most tool calls one per-call code work step may propose (U16, Navigator Q2). A placeholder. A step that reaches the limit is
// blocked, so the loop cannot run forever.
export const CODE_CALL_MAX_TURNS = 100;
// The longest answer a user may give (U9). A placeholder, like the other limits. The answer is data: it is type-checked and
// length-capped, and nothing parses it (U11 owns free-text interpretation).
export const ANSWER_MAX_LENGTH = 2000;
// The limit on interpret questions in a state with no slot (Intake, Verify, Execute), counted from the interpret requests of that
// state (U11). A placeholder for the owner. In a state with a slot, an interpret question counts against that slot's user_questions.
export const INTERPRET_QUESTION_LIMIT = 2;
// The longest raw copy kept of a malformed or foreign triage reply (spec 10.2 bullet 12; parent ruling). A longer copy is cut and
// marked truncated. The longest model name kept from a triage reply is MODEL_NAME_LIMIT characters.
export const RAW_REPLY_LIMIT = 2000;
export const MODEL_NAME_LIMIT = 200;

// Reasons for a triage call that is refused (U11a). The interpret path and the tie path share the first two.
const TRIAGE_NOT_CONFIGURED = 'the triage port or model is not configured';
const TRIAGE_FOREIGN_REPLY = 'the reply did not come from the triage model';
// U18: the reason of a code record whose reply has no expected shape.
const CODE_SHAPE_REASON = 'code reply is not of the expected shape';
const TRIAGE_NOT_OFFERED = 'triage answer not a legal step';

const STEP_BUDGET = 200;
const SYSTEM = Object.freeze({ kind: 'system' });
// The user's own free text is written as the user actor (U11). A reply that the triage role mapped is applied with this actor.
const USER = Object.freeze({ kind: 'user' });
const ROLE_PROPOSE = Object.freeze({ kind: 'role', role: 'propose' });
const MERGE_FACTS = ['merged', 'mandatoryChecksPass', 'objectivesTested', 'inScope', 'policyTasksDone', 'handoffSent'];
const TRANSITION_RE = /^(change|task)\./;
// The one command type that is not a transition: the user's answer to a waiting question (U9).
const ANSWER = 'answer';
// The two approval commands that are not transitions (U10; spec 10.4 bullet 4). Only the user may send them, in Define, Plan and Verify.
// In Define and Plan they write evidence.amendment and evidence.rejection with the slot, which clear slotFilled (factsOf). In Verify
// they write the slot-free forms (limit (i)).
const AMEND = 'amend';
const REJECT = 'reject';
const APPROVAL_SLOTS = Object.freeze({ Define: 'requirements', Plan: 'plan' });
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

// A slot attempt is one answer examined for one slot (spec 9.4, 10.3 bullet 18). A passed one names no coached criterion and
// no failed criteria. A failed one names its coached criterion, which must be one of its failed criteria. The answer is kept
// in the record, so the best attempt can be recomputed on resume (U8).
// U18 (spec 10.3 bullet 18): an attempt may carry its code verdicts (add-only). A record without them stays valid.
function slotAttemptProblem(p) {
  const why = slotAttemptOutcomeProblem(p);
  if (why !== null) return why;
  return p.verdicts === undefined ? null : codeVerdictsProblem(p.verdicts);
}

// The code verdicts of one attempt, in priority order (U18). Each entry names its criterion and check, says whether it passed, and holds the
// failure values (null for a pass). Only the shape is checked here.
function codeVerdictsProblem(list) {
  if (!Array.isArray(list)) return 'verdicts must be an array';
  for (const v of list) {
    if (!isPlainObject(v) || !nonEmpty(v.criterion) || !nonEmpty(v.check) || typeof v.passed !== 'boolean') {
      return 'each verdict needs a criterion, a check and a boolean passed';
    }
    if (v.values !== null && !isPlainObject(v.values)) return 'verdict values must be null or a plain object';
    if (v.passed && v.values !== null) return 'a passed verdict has null values';
  }
  return null;
}

function slotAttemptOutcomeProblem(p) {
  if (!nonEmpty(p.slot)) return 'slot must be a non-empty string';
  if (p.outcome !== 'passed' && p.outcome !== 'failed') return "outcome must be 'passed' or 'failed'";
  if (!stringList(p.failed)) return 'failed must be an array of non-empty strings';
  if (p.answer === undefined) return 'answer is required';
  if (p.outcome === 'passed') {
    return p.coached === null && p.failed.length === 0 ? null : 'a passed attempt has no coached criterion and no failed criteria';
  }
  return nonEmpty(p.coached) && p.failed.includes(p.coached) ? null : 'a failed attempt names a coached criterion that is in failed';
}

// A request record (U9; spec 9.5, 9.6, 10.3 bullets 14 to 18). The gates run in order and stop at the first refusal, so the
// last gate is the one that decided the outcome. A sent or waiting request has passed gate 5. A known request ends at a known
// result, and a refused one never reaches a call. Only a waiting ask_user request is open for an answer, and only a sent
// tool_request carries a tool_result.
const REQUEST_KINDS = Object.freeze(['ask_user', 'tool_request']);
const REQUEST_OUTCOMES = Object.freeze(['refused', 'known', 'sent', 'waiting']);
const GATE_RESULTS = Object.freeze(['pass', 'refuse', 'known', 'not_built']);
const present = (p, key) => Object.hasOwn(p, key) && p[key] !== undefined;

// The gates in run order. Gate 4 may report not_built when no graph port is configured (U12). That is not a refusal.
function gatesProblem(gates) {
  if (!Array.isArray(gates) || gates.length === 0) return 'gates must be a non-empty array';
  const last = gates.length - 1;
  for (const [i, g] of gates.entries()) {
    if (!isPlainObject(g) || ![1, 2, 3, 4, 5].includes(g.gate)) return 'each gate needs a gate number from 1 to 5';
    if (i > 0 && g.gate <= gates[i - 1].gate) return 'gates must run in order';
    if (!GATE_RESULTS.includes(g.result)) return 'gate result must be pass, refuse, known or not_built';
    if (typeof g.detail !== 'string') return 'gate detail must be a string';
    if (g.result === 'refuse' && i !== last) return 'a refusal must be the last gate';
    if (g.result === 'known' && (g.gate !== 4 || i !== last)) return 'a known result is the last gate, gate 4';
    if (g.result === 'not_built' && g.gate !== 4) return 'only gate 4 may report not_built';
  }
  return null;
}

// An interpret request (U11; spec 6, 7.2, 10.3) is the question that the triage role asks when a free-text reply is unclear. It has no
// reason, tool, args, known or tool_result, because no propose call made it. A waiting one is answered by an evidence.answer record.
// A refused one (the question budget is used up) has empty gates and the budget reason in refusal (parent ruling 2).
function interpretRequestProblem(p) {
  if (p.outcome !== 'waiting' && p.outcome !== 'refused') return 'an interpret request is waiting or refused';
  if (!nonEmpty(p.key)) return 'key must be a non-empty string';
  if (!nonEmpty(p.question)) return 'an interpret request needs a question';
  if (present(p, 'reason') || present(p, 'tool') || present(p, 'args') || present(p, 'known') || present(p, 'tool_result')) {
    return 'an interpret request has no reason, tool, args, known or tool_result';
  }
  if (p.outcome === 'waiting') return present(p, 'gates') || present(p, 'refusal') ? 'a waiting interpret request has no gates and no refusal' : null;
  if (!Array.isArray(p.gates) || p.gates.length !== 0) return 'a refused interpret request has empty gates';
  if (!nonEmpty(p.refusal)) return 'a refused interpret request needs a refusal reason';
  return null;
}

function requestProblem(p) {
  if (!nonEmpty(p.requestId)) return 'requestId must be a non-empty string';
  if (!nonEmpty(p.slot)) return 'slot must be a non-empty string';
  if (p.kind === 'interpret') return interpretRequestProblem(p);
  if (!REQUEST_KINDS.includes(p.kind)) return "kind must be 'ask_user' or 'tool_request'";
  if (!isPlainObject(p.reason) || !nonEmpty(p.reason.criterion_id) || !nonEmpty(p.reason.unknown)) {
    return 'reason must hold a non-empty criterion_id and unknown';
  }
  if (!nonEmpty(p.key)) return 'key must be a non-empty string';
  if (!REQUEST_OUTCOMES.includes(p.outcome)) return 'outcome must be refused, known, sent or waiting';
  const gatesWhy = gatesProblem(p.gates);
  if (gatesWhy !== null) return gatesWhy;
  const last = p.gates.at(-1);
  if (p.outcome === 'refused' && last.result !== 'refuse') return 'a refused request ends at a refusing gate';
  if (p.outcome === 'known' && last.result !== 'known') return 'a known request ends at a known result';
  if ((p.outcome === 'sent' || p.outcome === 'waiting') && !(last.gate === 5 && last.result === 'pass')) {
    return 'a sent or waiting request has passed gate 5';
  }
  if (p.kind === 'ask_user') {
    if (p.outcome === 'sent') return 'an ask_user request is never sent';
    if (!nonEmpty(p.question)) return 'an ask_user request needs a question';
    if (present(p, 'tool') || present(p, 'args')) return 'an ask_user request has no tool or args';
  } else {
    if (p.outcome === 'waiting') return 'a tool_request is never waiting';
    if (!nonEmpty(p.tool) || !isPlainObject(p.args)) return 'a tool_request needs a tool and plain-object args';
    if (present(p, 'question')) return 'a tool_request has no question';
  }
  if (p.outcome === 'known' && !present(p, 'known')) return 'a known request needs known';
  if (p.outcome !== 'known' && present(p, 'known')) return 'known is only for a known request';
  if (p.outcome === 'sent' && !present(p, 'tool_result')) return 'a sent request needs tool_result';
  if (p.outcome !== 'sent' && present(p, 'tool_result')) return 'tool_result is only for a sent request';
  return null;
}

// The answer is data, not an instruction (spec 10.7): it enters a propose call as a context field and nothing reads it as
// an instruction. Only the user actor may write it (checked in the command path). It is type-checked and length-capped here.
function answerProblem(p) {
  if (!nonEmpty(p.requestId)) return 'requestId must be a non-empty string';
  if (!nonEmpty(p.key)) return 'key must be a non-empty string';
  return answerTextProblem(p.answer);
}

// The answer text alone: a non-empty string, at most ANSWER_MAX_LENGTH characters. Shared by the record and the command.
function answerTextProblem(answer) {
  return boundedTextProblem(answer, 'answer');
}

// The same check for a text, with its name in the message (U10: the amendment text uses the same cap and is never parsed).
function boundedTextProblem(text, name) {
  if (typeof text !== 'string' || text.trim().length === 0) return `${name} must be a non-empty string`;
  if (text.length > ANSWER_MAX_LENGTH) return `${name} must be at most ${ANSWER_MAX_LENGTH} characters`;
  return null;
}

// The Amend command (U10; spec 7.2 lines 245-250, 10.4 bullet 4). Only the user may send it, and its payload is closed: the text
// alone. The text is stored as evidence.amendment and reaches the next propose call as data, the same as an answer (spec 10.7). It
// is never parsed here: free-text interpretation is U11's.
function amendCommandProblem(command) {
  if (command.actor.kind !== 'user') return 'an amendment comes only from the user';
  if (Object.keys(command.payload).length !== 1 || !Object.hasOwn(command.payload, 'text')) return 'the amend payload is exactly text';
  return boundedTextProblem(command.payload.text, 'amendment');
}

// The Reject command (U10; spec 10.4 bullet 4). Only the user may send it, and its payload is empty. It carries no text.
function rejectCommandProblem(command) {
  if (command.actor.kind !== 'user') return 'a rejection comes only from the user';
  if (Object.keys(command.payload).length !== 0) return 'the reject payload is empty';
  return null;
}

// The Answer command (U9; spec 9.5, 10.4). Only the user may write it, and its payload is closed: the request it answers and the
// answer text. Code checks the shape and nothing else. Nothing parses the answer: free-text interpretation is U11's. The answer
// is data, not an instruction: it reaches a propose call as a context entry (spec 10.7).
function answerCommandProblem(command) {
  const actorWhy = commandActorProblem(command.actor);
  if (actorWhy !== null) return actorWhy;
  if (command.actor.kind !== 'user') return 'an answer comes only from the user';
  if (!nonEmpty(command.caseId)) return 'caseId must be a non-empty string';
  if (!isPlainObject(command.payload)) return 'payload must be a plain object';
  if (Object.keys(command.payload).sort().join(',') !== 'answer,requestId') return 'the answer payload is exactly requestId and answer';
  if (!nonEmpty(command.payload.requestId)) return 'requestId must be a non-empty string';
  return answerTextProblem(command.payload.answer);
}

// The slot of an approval request must be one of the two approval slots (U10).
const approvalSlotProblem = (p) => (Object.values(APPROVAL_SLOTS).includes(p.slot) ? null : 'slot must be requirements or plan');
const amendmentProblem = (p) => approvalSlotProblem(p) ?? boundedTextProblem(p.text, 'amendment');
const rejectionProblem = approvalSlotProblem;
// U10a (spec 10.4 bullet 4): at Verify there is no approval slot. The amendment payload is exactly text, bounded like any amendment.
// The rejection payload is empty. Define and Plan keep the slot forms above.
const outcomeAmendmentProblem = (p) => (Object.keys(p).join(',') === 'text' ? boundedTextProblem(p.text, 'amendment') : 'payload is exactly text at Verify');
const outcomeRejectionProblem = (p) => (Object.keys(p).length === 0 ? null : 'payload is empty at Verify');

// U22 (spec 10.6 bullet 2): a case records the versions it used. The opening events are change.created and task.created: each is legal only
// from state None (src/case-state.js), so each opens a case. Each carries the field versions {ontology, policy}, written by the engine.
const OPENING_TYPES = Object.freeze(['change.created', 'task.created']);

// U14 (spec 10.6 bullet 2): the payload of evidence.rules_versions is exactly the keys ontology and policy, each a non-empty string.
const RULES_VERSION_KEYS = 'ontology,policy';
const rulesVersionsProblem = (p) => (Object.keys(p).sort().join(',') === RULES_VERSION_KEYS && nonEmpty(p.ontology) && nonEmpty(p.policy)
  ? null
  : 'payload is exactly ontology and policy, each a non-empty string');

// U25 Part B (spec 10.6 bullets 4 to 8, 13 and 14): the payload of evidence.inference is exactly facts and versions. Each fact is a plain
// object with non-empty string s, p and o, trust 'evidence' and a non-empty justification. versions is checked by rulesVersionsProblem.
const INFERENCE_KEYS = 'facts,versions';
function inferenceFactProblem(fact) {
  if (!isPlainObject(fact)) return 'each fact is a plain object';
  if (!nonEmpty(fact.s) || !nonEmpty(fact.p) || !nonEmpty(fact.o)) return 'each fact has non-empty string s, p and o';
  if (fact.trust !== 'evidence') return "each fact has trust 'evidence'";
  if (!nonEmpty(fact.justification)) return 'each fact has a non-empty justification';
  return null;
}
function inferenceProblem(p) {
  if (!isPlainObject(p)) return 'payload must be a plain object';
  if (Object.keys(p).sort().join(',') !== INFERENCE_KEYS) return 'payload is exactly facts and versions';
  if (!Array.isArray(p.facts)) return 'facts must be an array';
  for (const fact of p.facts) {
    const why = inferenceFactProblem(fact);
    if (why !== null) return why;
  }
  if (!isPlainObject(p.versions)) return 'versions must be a plain object';
  return rulesVersionsProblem(p.versions) === null ? null : 'versions is exactly ontology and policy, each a non-empty string';
}

// U17 (spec 10.7 bullet 5): the payload of evidence.egress_refused is exactly role, reason and classes. The role is a model role, the
// reason is one the gate gives, and classes lists content classes (it may be empty).
const EGRESS_REFUSED_KEYS = 'classes,reason,role';
const egressRefusedProblem = (p) => {
  if (Object.keys(p).sort().join(',') !== EGRESS_REFUSED_KEYS) return 'payload is exactly role, reason and classes';
  if (!MODEL_ROLES.includes(p.role)) return 'role must be a model role';
  if (p.reason !== 'egress_denied' && p.reason !== 'no_egress_context') return 'reason must be egress_denied or no_egress_context';
  if (!Array.isArray(p.classes) || !Array.from(p.classes).every((c) => CONTENT_CLASSES.includes(c))) return 'classes must be content classes';
  return null;
};

// U17 (spec 10.7 bullet 6): the payload of evidence.secret_refused is exactly path, pattern and source. The path and the pattern name what was
// refused (checkNoSecrets), never its value. The source is the type of the write that was refused: an evidence type or a transition type, or
// user_text for free text that submitText refused before any model call.
const SECRET_REFUSED_KEYS = 'path,pattern,source';
const USER_TEXT_SOURCE = 'user_text';
const SECRET_PATTERNS = Object.freeze([
  'private_key', 'aws_access_key', 'github_token', 'github_pat', 'api_key_sk', 'slack_token', 'jwt', 'secret_named_key', 'not_a_reference',
  'unreadable',
]);
const secretRefusedProblem = (p) => {
  if (Object.keys(p).sort().join(',') !== SECRET_REFUSED_KEYS) return 'payload is exactly path, pattern and source';
  if (!nonEmpty(p.path)) return 'path must be a non-empty string';
  if (!SECRET_PATTERNS.includes(p.pattern)) return 'pattern must be a secret pattern name';
  const isSource = typeof p.source === 'string' &&
    (p.source === USER_TEXT_SOURCE || Object.hasOwn(EVIDENCE_RULES, p.source) || TRANSITION_RE.test(p.source));
  return isSource ? null : 'source must be user_text, an evidence type or a transition type';
};

// U23 (spec 10.8 bullet 3): the payload of evidence.block is exactly kind, reason and refs. The kind is one of the five block kinds (Navigator
// Q3, and attempt_cap from Q10); the reason is the reason of the blocked outcome; refs is an array of event ids and may be empty. It never holds a secret value: a
// secret block refers to its evidence.secret_refused event by id only.
const BLOCK_KINDS = Object.freeze([
  'slot_stop', 'egress_refusal', 'secret_refusal', 'tool_block', 'attempt_cap',
  'no_work_item', 'transition_refused', 'criterion_unavailable', 'gauge_unconfigured', 'work_area_refused', 'call_turns_exhausted',
  'no_legal_step', 'triage_unresolved',
]);
const BLOCK_KEYS = 'kind,reason,refs';
const blockProblem = (p) => {
  if (Object.keys(p).sort().join(',') !== BLOCK_KEYS) return 'payload is exactly kind, reason and refs';
  if (!BLOCK_KINDS.includes(p.kind)) return `kind must be one of ${BLOCK_KINDS.join(', ')}`;
  if (!nonEmpty(p.reason)) return 'reason must be a non-empty string';
  return Array.isArray(p.refs) && p.refs.every(nonEmpty) ? null : 'refs must be an array of event id strings';
};

// The evidence vocabulary (validated on write). The engine writes these. Most carry the system actor. An answer, an amendment and a
// rejection carry the user's actor, because the user made them.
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
  'evidence.slot_attempt': slotAttemptProblem,
  'evidence.request': requestProblem,
  'evidence.answer': answerProblem,
  // U10: the user's amendment of the slot's proposal (text is data, capped, never parsed) and the user's rejection of it.
  'evidence.amendment': (p) => (Object.hasOwn(p, 'slot') ? amendmentProblem(p) : outcomeAmendmentProblem(p)),
  'evidence.rejection': (p) => (Object.hasOwn(p, 'slot') ? rejectionProblem(p) : outcomeRejectionProblem(p)),
  'evidence.blocker': idField('findingId'),
  'evidence.blocker_cleared': idField('findingId'),
  'evidence.model_call': (p) => (nonEmpty(p.role) && nonEmpty(p.model) ? null : 'role and model must be non-empty strings'),
  // U14 (spec 10.6 bullet 2): the rule versions one inference used. The engine no longer writes it per inference: since U25 Part B the
  // versions are inside evidence.inference. The entry and its tests are unchanged.
  'evidence.rules_versions': rulesVersionsProblem,
  // U25 Part B (spec 10.6 bullets 4 to 8, 13 and 14): one inference use. The payload is exactly { facts, versions }. Each fact is a plain object with string s, p and o, trust === 'evidence', and a non-empty string justification. versions is checked by rulesVersionsProblem.
  'evidence.inference': inferenceProblem,
  // U17 (spec 10.7 bullet 5): a model-role call the egress gate refused. The payload is exactly role, reason and classes.
  'evidence.egress_refused': egressRefusedProblem,
  // U17 (spec 10.7 bullet 6): a write that the secret check refused. The engine writes it with the raw append, never through the check.
  'evidence.secret_refused': secretRefusedProblem,
  // U23 (spec 10.8 bullet 3): the block justification of a blocked case. The payload is exactly kind, reason and refs (see blockProblem).
  'evidence.block': blockProblem,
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

// The error a write throws when its payload holds a secret value (U17, decision B). It names the case, the type of the refused write (source),
// and the reason, path and pattern of the problem, which never hold the value. Only the engine's submit paths and step runner catch it. Each
// one ends its case as blocked (blockBySecret), so it is never returned to a caller as an error.
class SecretRefusal extends Error {
  constructor({ caseId, source, reason, path, pattern }) {
    super('a payload holds a secret value; nothing was stored');
    this.name = 'SecretRefusal';
    this.caseId = caseId;
    this.source = source;
    this.reason = reason;
    this.path = path;
    this.pattern = pattern;
  }
}
const SECRET_REASON = 'secret_in_payload';

// U4 minimal shape; U18 owns the format. Add fields only; never rename or remove.
// A triage choice holds only {action, target, slot} of steps in input and output, never case text or reasoning. A
// gauge call (U7, the triage role as gauge) holds the criterion and the validated answer in input, and the raw verdict
// in output. The answer is stored inline, as the owner's decision for U7 (storage of answers is owner item (e)).
// U18: the role is given by the caller (triage, propose or code). It defaults to triage, so the triage and gauge records keep their fields.
function modelCallPayload({ model, input, output, result, role = 'triage' }) {
  return { role, model, input, output, result };
}

// The model a triage reply names, cut to MODEL_NAME_LIMIT characters (review round 5). A string or a number is a name. Any other value,
// or no value, falls back to the expected model, since the record must name one. The raw copy keeps the value as it was sent.
function modelNameOf(reply, fallback) {
  const named = reply?.model;
  if (typeof named === 'string' && nonEmpty(named)) return named.slice(0, MODEL_NAME_LIMIT);
  if (typeof named === 'number' || typeof named === 'boolean') return String(named).slice(0, MODEL_NAME_LIMIT);
  return fallback;
}

// A malformed or foreign triage reply is kept as a bounded raw copy: its JSON text cut at RAW_REPLY_LIMIT characters, with truncated
// set when it was cut (spec 10.2 bullet 12; parent ruling 1). A reply that cannot be serialised is kept as a fixed marker. The model's
// output is stored inline (owner item e).
function boundedRawOf(reply) {
  let text;
  try {
    text = JSON.stringify(reply) ?? 'undefined';
  } catch {
    text = '[the reply could not be serialised]';
  }
  const truncated = text.length > RAW_REPLY_LIMIT;
  return { raw: truncated ? text.slice(0, RAW_REPLY_LIMIT) : text, truncated };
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

// A result of the graph port query (U12; spec 10.3 bullets 15 and 17). Three typed statuses are accepted. An answer must carry an
// items array. Any other result throws TypeError before it is used or recorded.
const GRAPH_STATUSES = Object.freeze(['answered', 'not_built', 'rejected']);
function checkedGraphResult(result) {
  if (!isPlainObject(result) || !GRAPH_STATUSES.includes(result.status)) {
    throw new TypeError('graph port query must return a result with a known status');
  }
  if (result.status === 'answered' && !Array.isArray(result.items)) throw new TypeError('graph port answered without an items array');
  return result;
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

// The shape and actor of an Amend or a Reject command (U10). The case and the state are checked later, in submitApproval.
function approvalCommandProblem(command) {
  const actorWhy = commandActorProblem(command.actor);
  if (actorWhy !== null) return actorWhy;
  if (!nonEmpty(command.caseId)) return 'caseId must be a non-empty string';
  if (!isPlainObject(command.payload)) return 'payload must be a plain object';
  return command.type === AMEND ? amendCommandProblem(command) : rejectCommandProblem(command);
}

// Returns why a command is refused before any rule is read, or null when it is structured.
function commandProblem(command) {
  if (!isPlainObject(command)) return 'command must be an object';
  if (isSettingsCaseId(command.caseId)) return 'a settings case takes no command (U19)';
  if (isSessionCaseId(command.caseId)) return 'a session stream takes no command (U20)';
  if (Object.hasOwn(command, 'text')) return 'free text goes through submitText (U11), never through submit';
  if (!nonEmpty(command.type)) return 'command type must be a non-empty string';
  if (command.type === ANSWER) return answerCommandProblem(command);
  if (command.type === AMEND || command.type === REJECT) return approvalCommandProblem(command);
  if (isEvidence(command.type)) return 'evidence events are written by the engine only';
  if (!isTransition(command.type)) return 'command type must be a change. or task. event';
  if (!nonEmpty(command.caseId)) return 'caseId must be a non-empty string';
  if (!isPlainObject(command.payload)) return 'payload must be a plain object';
  // U22: the versions of an opening event are written by the engine only (Navigator Q2, session bb221176178a46aea65e1dc2e5921bbf).
  if (OPENING_TYPES.includes(command.type) && Object.hasOwn(command.payload, 'versions')) return 'versions are written by the engine only';
  return commandActorProblem(command.actor);
}

// The free-text command (U11): exactly caseId, actor and text. Only the user may send free text (spec 7.2), and its text is capped
// like an answer (ANSWER_MAX_LENGTH). Checked before any port call.
function textCommandProblem(command) {
  if (!isPlainObject(command)) return 'command must be an object';
  if (isSettingsCaseId(command.caseId)) return 'a settings case takes no command (U19)';
  if (isSessionCaseId(command.caseId)) return 'a session stream takes no command (U20)';
  if (Object.keys(command).sort().join(',') !== 'actor,caseId,text') return 'the free text command is exactly caseId, actor and text';
  const actorWhy = commandActorProblem(command.actor);
  if (actorWhy !== null) return actorWhy;
  if (command.actor.kind !== 'user') return 'free text is accepted from the user actor only';
  if (!nonEmpty(command.caseId)) return 'caseId must be a non-empty string';
  return boundedTextProblem(command.text, 'text');
}

// The code criteria of a slot, lowest priority number first. A new array, so the frozen definitions are not sorted.
const codeCriteriaOf = (slotDef) => slotDef.criteria
  .filter((c) => c.kind === 'code')
  .sort((a, b) => a.priority - b.priority);

// The gauge criteria of a slot, lowest priority number first (spec 9.4: the engine coaches the highest priority first).
const gaugeCriteriaOf = (slotDef) => slotDef.criteria
  .filter((c) => c.kind === 'gauge')
  .sort((a, b) => a.priority - b.priority);

// The slot attempts of one slot since the entry into the current state of a case (U8). Read from the record only: each item
// is the payload of one evidence.slot_attempt, in order. A step attempt (evidence.attempt) is a different type and never counts.
function slotAttemptsOf(view, slot) {
  return view.evidence
    .filter(({ event, index }) => event.type === 'evidence.slot_attempt' && event.payload.slot === slot && index > view.entryIndex)
    .map(({ event }) => event.payload);
}

// U23 (spec 10.8 bullet 3; Navigator Q6 and Q7): the ids of the events of one slot since the state entry, in record order. The type is the
// event type, and only, when given, keeps the events whose payload passes it. A slot stop refers to the events it reads, by cause.
function slotEventIdsOf(view, slot, type, only = () => true) {
  return view.evidence
    .filter(({ event, index }) => event.type === type && event.payload.slot === slot && index > view.entryIndex && only(event.payload))
    .map(({ event }) => event.id);
}

// The read model of one case (U21). Each gauge call is a triage model_call whose input has a criterionId (spec 10.3). The output of a refused
// call is a bounded raw copy, so its verdict, reason and quote may be null. The record is read, never written.
const gaugeCallOf = (recordIndex, payload) => Object.freeze({
  recordIndex,
  criterionId: payload.input.criterionId,
  criterionVersion: payload.input.criterionVersion,
  verdict: payload.output?.verdict ?? null,
  reason: payload.output?.reason ?? null,
  quote: payload.output?.quote ?? null,
  result: Object.freeze(structuredClone(payload.result)),
});

// A gate 5 necessity call judges a request, not an answer (Navigator decision, Q2 amended). Its verdict goes to the request, with the index of
// the next request record of its slot, or null when none follows (spec 10.3 bullets 16 and 18).
const requestVerdictOf = (recordIndex, payload, requestIndex) => Object.freeze({
  recordIndex,
  slot: payload.input.slot,
  criterionId: payload.input.criterionId,
  criterionVersion: payload.input.criterionVersion,
  verdict: payload.output?.verdict ?? null,
  reason: payload.output?.reason ?? null,
  quote: payload.output?.quote ?? null,
  result: Object.freeze(structuredClone(payload.result)),
  requestIndex,
});

// The attempts of one case in event order (U21; spec 10.8 bullet 5). The pairing runs over the whole stream, not the budget filter: each
// gauge call of a slot goes to the next evidence.slot_attempt of that slot, because the writer appends the call before the attempt (Navigator
// decision Q2). A gauge call with no later attempt of its slot is unpaired. sinceEntry is the budget test of slotAttemptsOf (index > entryIndex).
// A necessity call never pairs with an attempt: it goes to requestVerdicts, in event order, as described at requestVerdictOf.
function attemptsOf(view) {
  const waiting = new Map();
  const pendingRequest = new Map();
  const attempts = [];
  const requestVerdicts = [];
  for (const { event, index } of view.evidence) {
    const { payload } = event;
    if (event.type === 'evidence.model_call' && payload.role === 'triage' && typeof payload.input?.criterionId === 'string') {
      if (payload.input.criterionId === NECESSITY_CRITERION.id) {
        const list = pendingRequest.get(payload.input.slot) ?? [];
        list.push({ recordIndex: index, payload });
        pendingRequest.set(payload.input.slot, list);
      } else {
        const list = waiting.get(payload.input.slot) ?? [];
        list.push(gaugeCallOf(index, payload));
        waiting.set(payload.input.slot, list);
      }
    } else if (event.type === 'evidence.request') {
      for (const { recordIndex, payload: call } of pendingRequest.get(payload.slot) ?? []) {
        // A necessity call that a refused gate 5 reply left without a request (judgeGauge throws after its model_call) is claimed by the next
        // request of its slot, as slot gauge calls are claimed by the next attempt. The viewer shows that link; it does not repair it.
        requestVerdicts.push(requestVerdictOf(recordIndex, call, index));
      }
      pendingRequest.delete(payload.slot);
    } else if (event.type === 'evidence.slot_attempt') {
      attempts.push(Object.freeze({
        recordIndex: index,
        slot: payload.slot,
        outcome: payload.outcome,
        failed: Object.freeze([...payload.failed]),
        coached: payload.coached,
        answer: payload.answer,
        verdicts: payload.verdicts === undefined ? null : payload.verdicts,
        sinceEntry: index > view.entryIndex,
        gauge: Object.freeze(waiting.get(payload.slot) ?? []),
      }));
      waiting.delete(payload.slot);
    }
  }
  for (const list of pendingRequest.values()) {
    for (const { recordIndex, payload: call } of list) requestVerdicts.push(requestVerdictOf(recordIndex, call, null));
  }
  requestVerdicts.sort((a, b) => a.recordIndex - b.recordIndex);
  const unpaired = [...waiting.values()].flat().sort((a, b) => a.recordIndex - b.recordIndex);
  return {
    attempts: Object.freeze(attempts),
    unpaired: Object.freeze(unpaired),
    requestVerdicts: Object.freeze(requestVerdicts),
  };
}

// The history of one case: each event of the case in record order, with its record index (U21; spec 10.8 bullet 4).
function historyOf(snap, caseId) {
  return Object.freeze((snap.byCase.get(caseId) ?? []).map(({ event, index }) => Object.freeze({
    recordIndex: index,
    id: event.id,
    seq: event.seq,
    caseId: event.caseId,
    type: event.type,
    actor: event.actor,
    payload: event.payload,
    ts: event.ts,
  })));
}

// One node of the case listing (U21). Children are added by the caller. orphan is set by the caller for a task case that no change case claims.
function caseNodeOf(snap, view) {
  const { attempts, unpaired, requestVerdicts } = attemptsOf(view);
  return {
    caseId: view.caseId,
    kind: view.state.kind,
    state: view.state.state,
    parent: view.state.parent,
    closure: view.state.state === 'Closed' ? view.state.closure.reason : null,
    orphan: false,
    attempts,
    requestVerdicts,
    unpairedGauge: unpaired,
    history: historyOf(snap, view.caseId),
    children: [],
  };
}

// Freezes a node and its children (U21). A node is plain data, so a caller can read it but cannot change the case.
function freezeNode(node) {
  return Object.freeze({ ...node, children: Object.freeze(node.children.map(freezeNode)) });
}

// The requests of one slot and one kind since the entry into the current state (U9). Read from the record only: each item is the
// payload of one evidence.request, in order. A known request spends no budget: its answer or result is already on the record.
// Refused, waiting and sent requests all count, so the budget counts every request that was examined and was not known.
function requestsOf(view, slot, kind) {
  return view.evidence
    .filter(({ event, index }) => event.type === 'evidence.request' && event.payload.slot === slot &&
      event.payload.kind === kind && event.payload.outcome !== 'known' && index > view.entryIndex)
    .map(({ event }) => event.payload);
}

// The request id of a question of this slot that still waits for the user, with this key, since the entry into the current state, or
// null (U9; parent ruling 3). A question that has an answer is not waiting: its answer makes it known at gate 4. A re-run of the fill
// while the question waits returns this request id, with no new record and no spend.
function openRequestOf(view, slot, key) {
  const answered = new Set(view.evidence
    .filter(({ event }) => event.type === 'evidence.answer')
    .map(({ event }) => event.payload.requestId));
  const open = view.evidence
    .filter(({ event, index }) => event.type === 'evidence.request' && event.payload.slot === slot &&
      event.payload.outcome === 'waiting' && event.payload.key === key && index > view.entryIndex)
    .map(({ event }) => event.payload.requestId)
    .find((id) => !answered.has(id));
  return open ?? null;
}

// True when a request key of one slot is known for a second time since the entry into the current state (U9). The first known hit
// is allowed, because its answer or result is already in the propose context. A second known hit on the same key is no progress.
function repeatedKnownOf(view, slot) {
  const seen = new Set();
  for (const { event, index } of view.evidence) {
    const { payload } = event;
    if (event.type !== 'evidence.request' || payload.slot !== slot || payload.outcome !== 'known' || index <= view.entryIndex) continue;
    if (seen.has(payload.key)) return true;
    seen.add(payload.key);
  }
  return false;
}

// The answers the user gave to requests of one slot since the entry into the current state (U9), and the user's amendments of
// the slot since that entry (U10). Each answer is found through its request record. Each answer and each amendment is data for
// the propose role, not an instruction (spec 10.7). An amendment text is capped and never parsed, as an answer is.
function answerContextOf(view, slot) {
  const requests = new Map(view.evidence
    .filter(({ event }) => event.type === 'evidence.request')
    .map(({ event }) => [event.payload.requestId, event.payload]));
  return view.evidence
    .filter(({ event, index }) => index > view.entryIndex && (event.type === 'evidence.answer' || event.type === 'evidence.amendment'))
    .flatMap(({ event }) => {
      if (event.type === 'evidence.amendment') {
        return event.payload.slot === slot ? [{ kind: 'amendment', text: event.payload.text }] : [];
      }
      // An interpret answer (U11) is a clarification of the user's intent, not an answer to a slot criterion, so it never
      // reaches the propose role. Its request has no reason, so the kind is checked before the reason is read.
      const request = requests.get(event.payload.requestId);
      return request !== undefined && request.slot === slot && request.kind !== 'interpret'
        ? [{ kind: 'answer', criterion_id: request.reason.criterion_id, unknown: request.reason.unknown, answer: event.payload.answer }]
        : [];
    });
}

// The open request of one kind in this state entry: a waiting request with no answer yet (U11). A question asked in an earlier state
// does not count, so it never blocks or answers a question of this state (review finding 1). Read from the record only.
function waitingRequestOf(view, kind) {
  const answered = new Set(view.evidence
    .filter(({ event }) => event.type === 'evidence.answer')
    .map(({ event }) => event.payload.requestId));
  const open = view.evidence
    .filter(({ event, index }) => index > view.entryIndex && event.type === 'evidence.request' && event.payload.kind === kind &&
      event.payload.outcome === 'waiting' && !answered.has(event.payload.requestId))
    .map(({ event }) => event.payload);
  return open.length === 0 ? null : open.at(-1);
}

// Whether the slot holds a proposal the user may approve (U10; spec 10.4). A fill counts only when it is newer than the last
// amendment or rejection of the same slot since the entry. So Amend and Reject clear the fill, and the slot is filled again before
// the next approval.
function slotFilledSince(evidence, entryIndex, slot) {
  let filledAt = -1;
  let clearedAt = -1;
  for (const { event, index } of evidence) {
    if (index <= entryIndex || event.payload?.slot !== slot) continue;
    if (event.type === 'evidence.slot_filled') filledAt = index;
    else if (event.type === 'evidence.amendment' || event.type === 'evidence.rejection') clearedAt = index;
  }
  return filledAt > clearedAt;
}

// Adds an answer to a fill's context once, by its criterion and unknown (U9). The answer is data, not an instruction (spec 10.7).
function addAnswer(context, request, answer) {
  const { criterion_id: criterionId, unknown } = request.request_reason;
  if (context.some((c) => c.kind === 'answer' && c.criterion_id === criterionId && c.unknown === unknown)) return;
  context.push({ kind: 'answer', criterion_id: criterionId, unknown, answer });
}

// Why a slot may not be asked again, or null (spec 9.4, 10.3 bullets 11 and 12). Two failed attempts in a row that coached the
// same criterion are no progress. Otherwise the budget caps all answers examined, passed or failed.
function slotStopOf(attempts, budgetAttempts) {
  const last = attempts.slice(-2);
  if (last.length === 2 && last.every((a) => a.outcome === 'failed') && last[0].coached === last[1].coached) return 'no progress';
  if (attempts.length >= budgetAttempts) return 'exhausted';
  return null;
}

// The reason of a slot stop (U23 reuses it for the slot_stop block, so the outcome and the block always agree).
const slotStopReasonOf = (slot, why) => (why === 'no progress' ? `slot no progress: ${slot}`
  : why === 'requests' ? `slot requests exhausted: ${slot}` : `slot attempts exhausted: ${slot}`);

// The blocked outcome of a slot stop, with the best attempt and the criteria that failed on it (spec 10.3 bullet 13). The best
// attempt fails the fewest criteria, and ties go to the later attempt. It is recomputed from the attempts each time.
// criteriaThatFailed is labelled as such, and is partial by design: every failed code criterion, and at most one gauge
// criterion, because the gauge stops at its first failure.
function slotStopOutcome(caseId, slot, attempts, why) {
  let best = null;
  for (const a of attempts) {
    if (a.outcome !== 'failed') continue;
    if (best === null || a.failed.length <= best.failed.length) best = a;
  }
  return {
    status: 'blocked',
    caseId,
    reason: slotStopReasonOf(slot, why),
    slot,
    bestAttempt: best === null ? null : { answer: best.answer, failed: best.failed },
    criteriaThatFailed: best === null ? [] : best.failed,
  };
}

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

// The keys of a settings command (U19). Any other key is refused, so a stray key cannot be silently dropped. Frozen.
const SETTINGS_COMMAND_KEYS = Object.freeze(['actor', 'kinds', 'profile', 'repositoryId', 'setting']);

// The model names of a ports.models object, in the shape checkNames reads (U19, decision e). Triage and code are optional here.
function namesOf(models) {
  return { propose: models.propose, gauge: models.gauge, triage: models.triage, code: models.code };
}

// The error of an option that U19 removed. The per-engine egress option is gone: the setting comes from the settings events of the record.
export class RemovedOptionError extends TypeError {
  constructor(option) {
    super(`the ${option} option is removed (U19): the egress setting comes from the settings events of the record`);
    this.name = 'RemovedOptionError';
  }
}

// The error of a settings case used as a case (U19, parent condition 5): a settings case has no state, no steps and no resume.
export class SettingsCaseError extends Error {
  constructor(caseId) {
    super(`${caseId} is a settings case, not a case: it has no state, no steps and cannot be resumed`);
    this.name = 'SettingsCaseError';
  }
}

// The error of a session stream used as a case (U20): a session stream has no state, no facts, no steps and no resume.
export class SessionCaseError extends Error {
  constructor(caseId) {
    super(`${caseId} is a session stream, not a case: it has no state, no facts, no steps and cannot be resumed`);
    this.name = 'SessionCaseError';
  }
}

// The content classes of a gauge call (U17, decision B): the repository, the user's answers and the case. Frozen. The judge call and the gauge
// pre-flight of fillSlot send the same list.
const GAUGE_CLASSES = Object.freeze(['repository', 'user', 'case']);

// The content classes of a code call (U17; spec 10.7 bullet 5): the repository and the case. Frozen. The pre-check of codeWork and every
// code call through gatedCall send the same list.
const CODE_CLASSES = Object.freeze(['repository', 'case']);

// The content classes of a propose call (U17, decision A). The repository and the case are always sent. The user class is sent when the
// context holds data that is not a tool result: a user answer or amendment (answerContextOf), or an item of any kind other than tool_result.
// The known and sent results of this fill are tool_result items, and they add nothing. The items carry no origin field, so the kind gives it.
const TOOL_RESULT_KIND = 'tool_result';
const proposeClassesOf = (context) => (context.some((item) => item.kind !== TOOL_RESULT_KIND)
  ? ['repository', 'case', 'user']
  : ['repository', 'case']);

export function createEngine({
  record,
  ports,
  integrateMaxAttempts = INTEGRATE_MAX_ATTEMPTS,
  codeWorkMaxAttempts = CODE_WORK_MAX_ATTEMPTS,
  selfCheckMaxRetries = SELF_CHECK_MAX_RETRIES,
  newCaseId = () => crypto.randomUUID(),
  // The id of each request record (U9). Tests inject fixed ids; the answer refers to the request by this id.
  newRequestId = () => crypto.randomUUID(),
  // The read-only tools the propose role may call (U9). The default is the six graph tools (U12). A test passes a list to exercise
  // the call path with a fake tool port.
  readOnlyTools = READ_ONLY_TOOLS,
  // Test seam. The real rules never return two steps of the top rank, so a tie needs this.
  legalStepsOf = legalSteps,
  // The work area of code work (U16, spec 10.7 bullet 4). Frozen and network-off by default. Only a test passes another descriptor.
  workArea = WORK_AREA,
  // The repository this engine serves (U19, decision d). Required: a non-empty id with no colon and no whitespace. The egress setting and
  // the kind of each role are read from the settings events of this repository in the record (U19; spec 10.7 bullet 5).
  repositoryId,
  // Removed in U19. Passing it is refused, so a caller that still sends it gets a named error and not a silent default.
  egress,
}) {
  if (egress !== undefined) throw new RemovedOptionError('egress');
  // When the model ids are given, the gauge model must differ from the propose model (spec 10.2 bullet 11). Refused here,
  // at construction, before any call.
  if (ports?.models !== undefined) {
    const why = checkModelsDiffer(ports.models?.propose, ports.models?.gauge);
    if (why !== null) throw new TypeError(why);
  }
  // The repository id is checked here, at construction (U19, decision d). The egress store is rebuilt once from the settings events of this
  // repository in the record (U19, decision f): an invalid settings event throws here, before any call. After construction the store
  // changes only through setRepositorySetting, and each model-role call reads it at the call.
  const idWhy = repositoryIdProblem(repositoryId);
  if (idWhy !== null) throw new TypeError(idWhy);
  const egressStore = createEgressStore();
  for (const event of record.byCase(settingsCaseId(repositoryId))) {
    const replayed = egressStore.apply(event);
    if (!replayed.ok) throw new TypeError(`a settings event of this repository is refused on replay: ${replayed.reason}`);
  }
  // The model names are checked only when ports.models is given, as checkModelsDiffer is above (U19, decision e). A stored profile then
  // needs the names it needs.
  const startSettings = egressStore.get(repositoryId);
  if (ports?.models !== undefined && startSettings !== undefined) {
    const namesWhy = checkNames(startSettings.profile, namesOf(ports.models));
    if (namesWhy !== null) throw new TypeError(namesWhy);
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
  // The approved plan of a case in this entry: its last evidence.plan before the entry, or undefined (U23: the no-work-item block refers to it).
  function approvedPlanOf(snap, caseId, entryIndex) {
    return (snap.byCase.get(caseId) ?? []).filter(({ event, index }) => event.type === 'evidence.plan' && index < entryIndex).at(-1)?.event;
  }

  function approvedItems(snap, caseId, entryIndex) {
    const plan = approvedPlanOf(snap, caseId, entryIndex);
    return plan !== undefined ? plan.payload.workItems : [];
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

  // The child task cases whose parent is this case, each with its view. Direct children only: a task case is parented only by a change case
  // (releaseWorkItem), so there are no grandchildren. A session or settings stream is never a child (U24, parent condition 2).
  function childViews(snap, caseId) {
    const views = [];
    for (const [id, entries] of snap.byCase) {
      if (id === caseId || isSessionCaseId(id) || isSettingsCaseId(id)) continue;
      const first = entries.find(({ event }) => isTransition(event.type));
      if (first === undefined || kindOf(first.event.type) !== 'task') continue;
      const view = viewOf(snap, id);
      if (view.state.parent === caseId) views.push(view);
    }
    return views;
  }

  // Fact blockerOpen (spec 10.6 bullet 10, line 891): true while a blocker is open. It calls the closed check noBlockerOpen
  // (src/closed-checks.js), which is the one copy of the fold.
  function blockerOpen(evidence) {
    return !noBlockerOpen({ evidence }).ok;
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
        f.slotFilled = slotFilledSince(evidence, entryIndex, APPROVAL_SLOTS[state.state]);
      }
      if (state.state === 'Execute') {
        f.childEscalated = children.some(
          (c) => c.state.state === 'Closed' && c.state.closure.reason === CLOSURE_REASON.ESCALATED &&
            c.transitions.at(-1).index > entryIndex,
        );
        // Split and Abandoned both replan the parent (spec 5.1 line 133). The closure must come after the entry into Execute.
        f.childReplan = children.some(
          (c) => c.state.state === 'Closed' &&
            (c.state.closure.reason === CLOSURE_REASON.SPLIT || c.state.closure.reason === CLOSURE_REASON.ABANDONED) &&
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
  // U17 (spec 10.7 bullet 6; decision A): a plain-object payload is copied once. That one copy is scanned for secret values and is the data
  // written and returned, so a getter is read once and the scanned data is the written data. A copy that cannot be made, or a secret in it,
  // throws a SecretRefusal, and nothing is stored. A payload that is not a plain object goes to the record unchanged, and the record refuses it.
  function appendEvent(run, caseId, actor, type, payload, requeue = true) {
    // U22 (spec 10.6 bullet 2): every opening event is written with the versions it used, from the constants. This is the one write point
    // for both opening types, so runSubmit and releaseWorkItem both record them. A key of the caller's is never copied.
    const stamped = OPENING_TYPES.includes(type) && isPlainObject(payload)
      ? { ...payload, versions: { ontology: ONTOLOGY_VERSION, policy: POLICY_VERSION } }
      : payload;
    return storeEvent(run, caseId, actor, type, scannedCopy(caseId, type, stamped), requeue);
  }

  // The copy of a plain-object payload that is scanned and written (U17, decision A). A copy that cannot be made, or a secret in it, throws
  // a SecretRefusal for the source. Any other value is returned unchanged.
  function scannedCopy(caseId, source, payload) {
    if (!isPlainObject(payload)) return payload;
    let plain;
    try {
      plain = toPlainData(payload);
    } catch {
      throw new SecretRefusal({ caseId, source, reason: SECRET_REASON, path: '$', pattern: 'unreadable' });
    }
    const problem = checkNoSecrets(plain);
    if (problem !== null) {
      throw new SecretRefusal({ caseId, source, reason: problem.reason, path: problem.path, pattern: problem.pattern });
    }
    return plain;
  }

  // The one call to the record's append (spec 12.2). Its callers are appendEvent, after the checks; recordSecretRefusal, which writes the
  // refusal without the check (U17); setRepositorySetting, after its checks (U19); and attachSession and detachSession, after their checks
  // (U20). Nothing else in src writes to the record.
  function storeEvent(run, caseId, actor, type, payload, requeue) {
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

  // Returns the stored event, so a caller can refer to it by id (U23: the attempt cap block refers to its attempts_exhausted record).
  function appendEvidence(run, caseId, type, payload) {
    assertEvidence(type, payload);
    return appendEvent(run, caseId, SYSTEM, type, payload);
  }

  // A slot attempt (U8) is written without a requeue, as a model call is: no rule reads it as a fact, so the case
  // need not be asked again because of it. A requeue here would run the same fill again in this run.
  function appendSlotAttempt(run, caseId, payload) {
    assertEvidence('evidence.slot_attempt', payload);
    appendEvent(run, caseId, SYSTEM, 'evidence.slot_attempt', payload, false);
  }

  // A request record (U9) is written without a requeue, as a slot attempt is: no rule reads it as a fact.
  function appendRequest(run, caseId, payload) {
    assertEvidence('evidence.request', payload);
    appendEvent(run, caseId, SYSTEM, 'evidence.request', payload, false);
  }

  // A refused egress call (U17) is written without a requeue, as a request record is: a requeue would run the same refused step again in
  // this run, and the refusal would repeat until the step budget stops the run.
  function appendEgressRefused(run, caseId, payload) {
    assertEvidence('evidence.egress_refused', payload);
    return appendEvent(run, caseId, SYSTEM, 'evidence.egress_refused', payload, false);
  }

  // The block justification of a blocked case (U23, spec 10.8 bullet 3). It is written with no requeue, as the refusals are: no rule reads it as
  // a fact. A repeat is skipped only when the case's last event is an evidence.block with the same kind, reason and ordered refs (Navigator Q2,
  // option A). An earlier equal block does not count, so a block that came after other events is written again. refs are event ids.
  function recordBlock(run, caseId, kind, reason, refs) {
    const last = record.byCase(caseId).at(-1);
    if (last?.type === 'evidence.block' && last.payload.kind === kind && last.payload.reason === reason &&
      isDeepStrictEqual(last.payload.refs, refs)) return;
    const payload = { kind, reason, refs: [...refs] };
    assertEvidence('evidence.block', payload);
    appendEvent(run, caseId, SYSTEM, 'evidence.block', payload, false);
  }

  // A secret refusal (U17, decision B) is written with the raw append: no requeue, and no scan of its own payload. The case keeps one
  // record for each path, pattern and source, so a repeat of the same refused write adds nothing. It returns the event that holds the
  // refusal, the new one or the earlier one (U23: a block refers to it by id).
  function recordSecretRefusal(run, { caseId, path, pattern, source }) {
    const earlier = record.byCase(caseId).filter(({ type, payload }) =>
      type === 'evidence.secret_refused' && payload.path === path && payload.pattern === pattern && payload.source === source).at(-1);
    if (earlier !== undefined) return earlier;
    const payload = { path, pattern, source };
    assertEvidence('evidence.secret_refused', payload);
    return storeEvent(run, caseId, SYSTEM, 'evidence.secret_refused', payload, false);
  }

  // A write that holds a secret value blocks the case whose step or submit it was (U17, decision B): that case gets the blocked result with the
  // reason secret_in_payload. The refusal is recorded on the case that holds the refused write, which may be another case (a task.created
  // is written on its child). The events written before the refusal stay in the record.
  // The case is also taken off the queue (U17, review finding): an earlier write of the same step may have queued it, and a queued case would
  // run its step again, replacing this outcome. The case is then not run again in this run. The case that holds the refused write, when it is
  // not the step's case, gets the same block and is taken off the queue, so its refused write is not retried on a later pass.
  function blockBySecret(run, caseId, err) {
    run.outcomes.set(caseId, blocked(caseId, SECRET_REASON));
    run.queue = run.queue.filter((id) => id !== caseId);
    run.queued.delete(caseId);
    if (err.caseId !== caseId) {
      run.outcomes.set(err.caseId, blocked(err.caseId, SECRET_REASON));
      run.queue = run.queue.filter((id) => id !== err.caseId);
      run.queued.delete(err.caseId);
    }
    const refusal = recordSecretRefusal(run, { caseId: err.caseId, path: err.path, pattern: err.pattern, source: err.source });
    // U23 (Navigator Q5, option A): each blocked case has its own block. The case that holds the refusal refers to it by id. The step's case,
    // when it is another case, holds no refusal of its own, so its block has no refs and nothing from another stream.
    if (err.caseId !== caseId) recordBlock(run, caseId, 'secret_refusal', SECRET_REASON, []);
    recordBlock(run, err.caseId, 'secret_refusal', SECRET_REASON, [refusal.id]);
  }

  // Every model call is recorded with its role, model, input, output and result of validation (U18; spec 10.2 bullet 12). The write goes
  // through the secret check. When the check refuses the record, a redacted record of the same call is written first, with no input, output
  // or reason that holds the secret (Navigator decision, task k0nv1rnqv, option A). The refusal is then thrown, and the step runner (or the
  // submit's writeOrBlock) blocks the case on it. For a code reply this is new (U18): its arguments are recorded, so a secret in them blocks
  // the case before the tool runs. A redacted record that the check refuses too (the model name holds the secret) is skipped.
  function recordModelCall(run, caseId, role, fields) {
    try {
      return appendEvent(run, caseId, SYSTEM, 'evidence.model_call', modelCallPayload({ role, ...fields }), false);
    } catch (err) {
      if (!(err instanceof SecretRefusal)) throw err;
      try {
        appendEvent(run, caseId, SYSTEM, 'evidence.model_call', modelCallPayload({
          role,
          model: fields.model,
          input: { redacted: true },
          output: { refused: true },
          result: { ok: false, reason: SECRET_REASON },
        }), false);
      } catch (inner) {
        if (!(inner instanceof SecretRefusal)) throw inner;
      }
      throw err;
    }
  }

  // Runs one write of the case. A SecretRefusal from it blocks the case and returns false. Any other error is thrown, as before.
  function writeOrBlock(run, caseId, write) {
    try {
      write();
      return true;
    } catch (err) {
      if (!(err instanceof SecretRefusal)) throw err;
      blockBySecret(run, caseId, err);
      return false;
    }
  }

  // The results the gate gives in place of a reply. A reply is never one of these objects, so the call sites test with isGateBlock.
  const gateBlocks = new WeakSet();
  const gateBlock = (reason, refused) => {
    const result = refused ? { blocked: reason, refused: true } : { blocked: reason };
    gateBlocks.add(result);
    return result;
  };
  const isGateBlock = (result) => gateBlocks.has(result);

  // The egress gate of one model role (U17; spec 10.7 bullet 5). It is shared by gatedCall and by the gauge pre-flight of fillSlot, so the rule
  // is written once. Returns null when the call may go. A refused call writes its evidence.egress_refused into run and returns the blocked
  // result (isGateBlock). Decision B: a refusal that the case already has with the same role and reason is not written again, for every caller.
  // U23 (Navigator Q8, option B): writesBlock is false only where the caller does not return a blocked outcome (the free-text triage refusal),
  // so the refusal is recorded and no block is written. Every other caller writes the block.
  function egressGate(run, caseId, role, classes, writesBlock = true) {
    // The kind comes from the stored kinds of this repository, never from a model name (U19). No entry gives the cloud kind and no setting,
    // so the call is refused as having no egress context.
    const current = egressStore.get(repositoryId);
    const verdict = checkEgress({
      role,
      modelKind: current?.kinds[role] ?? 'cloud',
      classes,
      setting: current?.setting,
    });
    if (verdict.ok) return null;
    // U23 (Navigator Q4): a blocking refusal writes the block, and the block refers to the refusal event by id: the new one, or the earlier one
    // with the same role and reason that the dedupe above found.
    const earlier = record.byCase(caseId).filter(({ type, payload }) =>
      type === 'evidence.egress_refused' && payload.role === role && payload.reason === verdict.reason).at(-1);
    const refusal = earlier ?? appendEgressRefused(run, caseId, { role, reason: verdict.reason, classes: [...classes] });
    if (writesBlock) recordBlock(run, caseId, 'egress_refusal', verdict.reason, [refusal.id]);
    return gateBlock(verdict.reason, true);
  }

  // Every call to a model role goes through here (U17; spec 10.7 bullet 5). The gate reads the role's kind (local or cloud) and the
  // setting, and checks the content classes the call sends. A refused call is not made: its refusal is written, and a blocked result
  // comes back. An allowed call is made, and its reply is stripped of reasoning keys (U17 decision P1) before anything reads it. A
  // role with no kind is cloud, and with no setting a cloud call is refused as having no egress context.
  function gatedCall(run, caseId, role, method, arg, classes, writesBlock = true) {
    const refusal = egressGate(run, caseId, role, classes, writesBlock);
    if (refusal !== null) return refusal;
    const reply = callPort(ports, role, method, arg);
    if (role !== 'code') return strippedReply(reply);
    // U18: a code call is recorded from the same copy that the engine goes on with. The port's reply is read once, here (U16 review finding 1),
    // and the record never reads the port's object again. A reply that the copy refuses is recorded with a fixed marker, then the refusal is thrown.
    let copy;
    try {
      copy = method === 'next' ? codeNextReply(reply) : strippedReply(reply);
    } catch (err) {
      recordCodeCall(run, caseId, method, arg, null);
      throw err;
    }
    recordCodeCall(run, caseId, method, arg, copy);
    return copy;
  }

  // The record of one code call (U18; spec 10.2 bullet 12). It reads only the copy the engine uses. Its input is the method and the step
  // target; the tool result passed back to the port is not recorded (limit (v)). A null copy is a reply the copy refused.
  function recordCodeCall(run, caseId, method, arg, copy) {
    const input = { method, target: arg?.step?.target ?? null };
    if (copy === null) {
      recordModelCall(run, caseId, 'code', {
        model: 'code port',
        input,
        output: { raw: '[the reply could not be read]', truncated: false },
        result: { ok: false, reason: CODE_SHAPE_REASON },
      });
      return;
    }
    recordModelCall(run, caseId, 'code', { model: codeModelName(copy), input, output: boundedRawOf(copy), result: codeReplyResult(copy, method) });
  }

  // The model of a code record: the reply's model when it is a non-empty string, cut to MODEL_NAME_LIMIT characters, else the fixed text
  // 'code port' (U18; Navigator decision, task kguzblgbt). No model name is invented.
  function codeModelName(reply) {
    try {
      const named = reply?.model;
      if (typeof named === 'string' && nonEmpty(named)) return named.slice(0, MODEL_NAME_LIMIT);
    } catch {
      // A reply whose model cannot be read names no model.
    }
    return 'code port';
  }

  // The validation result of a code reply (U18): the shape that codeWork reads for 'run' ({ done, evidence }) and that codeWorkByCall reads
  // for 'next' ({ done: true } or { call }, and copyable). Read in the same way; a reply that cannot be read is not ok.
  function codeReplyResult(reply, method) {
    let ok;
    try {
      ok = method === 'run'
        ? isPlainObject(reply) && typeof reply.done === 'boolean' && Array.isArray(reply.evidence)
        : isPlainObject(reply) && (reply.done === true || isPlainObject(reply.call)) && structuredClone(reply) !== undefined;
    } catch {
      ok = false;
    }
    return ok ? { ok: true, reason: null } : { ok: false, reason: CODE_SHAPE_REASON };
  }

  // A reply that cannot be stripped is neither written nor blocked (U17). The stand-in is passed on as the reply, so the malformed-reply
  // path of each caller handles it. Its toJSON throws, so boundedRawOf keeps the fixed marker. Its only readable field is the model name,
  // when that is a string. The original reply is never returned, so no field reader sees its reasoning.
  function unreadableReply(reply) {
    let model;
    try {
      const named = reply?.model;
      if (typeof named === 'string') model = named;
    } catch {
      // The model name stays undefined when it cannot be read.
    }
    return Object.freeze({ model, toJSON() { throw new TypeError('reply cannot be serialised'); } });
  }

  function strippedReply(reply) {
    try {
      return stripReasoning(reply);
    } catch {
      return unreadableReply(reply);
    }
  }

  // The reply of code.next (U16 guard; U17 decision P1). The checks run before the strip, on the reply the port gave: a reply that is not a
  // plain object is refused, and so is a call whose arguments cannot be copied. Both throw before any call runs. The arguments of a call are
  // not stripped and not normalised: the one copy made here (structuredClone) is what the scope check and the tool both read, so a key
  // named as reasoning inside them is kept, and a Date stays a Date.
  function codeNextReply(raw) {
    if (!isPlainObject(raw)) throw new TypeError('code port next must return { call } or { done: true, evidence }');
    const { call, ...envelope } = raw;
    if (!isPlainObject(call)) return strippedReply(raw);
    const { arguments: args, ...callWithoutArguments } = call;
    // One copy of the arguments is read here, and both the check and the result use it, so a getter is read once.
    let argsCopy;
    try {
      argsCopy = structuredClone(args);
    } catch {
      throw new TypeError('code port next reply must be copyable data');
    }
    try {
      return {
        ...stripReasoning(envelope),
        call: { ...stripReasoning(callWithoutArguments), arguments: argsCopy },
      };
    } catch {
      return unreadableReply(raw);
    }
  }

  // A refused transition (U23, Navigator decision, kind transition_refused, refs []): the block is written on the caller's case.
  const stopIfRefused = (run, caseId, result) => {
    if (result.ok) return null;
    recordBlock(run, caseId, 'transition_refused', result.reason, []);
    return blocked(caseId, result.reason);
  };

  // The model check (U11a; spec 10.2 bullet 11). Both model ids must be non-empty and differ. A reply is from the triage model only when
  // it is an object whose model is ports.models.gauge and not ports.models.propose. The interpret path and the tie path both use it.
  const modelsConfigured = () => nonEmpty(ports?.models?.propose) && nonEmpty(ports?.models?.gauge) &&
    ports.models.propose !== ports.models.gauge;
  const fromTriageModel = (reply) => reply !== null && typeof reply === 'object' && modelsConfigured() &&
    reply.model === ports.models.gauge && reply.model !== ports.models.propose;
  // The tie path is configured when it has the choose method and both model ids. A missing part blocks with no call (U11a).
  const tieConfigured = () => typeof ports?.triage?.choose === 'function' && modelsConfigured();

  // Asks the triage role to choose on a tie (spec 6, 10.2 bullets 4, 11 and 12). Returns { step } with the offered step it chose, or
  // { blocked } with the reason the case stops. Nothing throws here (U11a): a reply from another model, or one that is not an object or
  // has no model name, is recorded with ok false and blocks the case. An unconfigured triage port or model makes no call and no record.
  // U23 (Navigator decision, kind triage_unresolved): a tie the triage role could not settle. The block is written on the caller's case with the
  // reason of the return; refs are the model_call written just before it, or [] when none was written.
  function triageUnresolved(run, caseId, reason, refs) {
    recordBlock(run, caseId, 'triage_unresolved', reason, refs);
    return { blocked: reason };
  }

  function chooseByTriage(run, caseId, candidates) {
    if (!tieConfigured()) return triageUnresolved(run, caseId, TRIAGE_NOT_CONFIGURED, []);
    const answer = gatedCall(run, caseId, 'triage', 'choose', { caseId, candidates }, ['case']);
    if (isGateBlock(answer)) return { blocked: answer.blocked };
    const offered = candidates.map(shape);
    if (!fromTriageModel(answer)) {
      const call = recordModelCall(run, caseId, 'triage', {
        model: modelNameOf(answer, ports.models.gauge),
        input: offered,
        output: boundedRawOf(answer),
        result: { ok: false, reason: TRIAGE_FOREIGN_REPLY },
      });
      return triageUnresolved(run, caseId, TRIAGE_FOREIGN_REPLY, [call.id]);
    }
    const model = modelNameOf(answer, ports.models.gauge);
    const chosen = answer.choice !== null && typeof answer.choice === 'object' ? shape(answer.choice) : null;
    const index = chosen === null ? -1 : candidates.findIndex((s) => isDeepStrictEqual(shape(s), chosen));
    if (index === -1) {
      const call = recordModelCall(run, caseId, 'triage', {
        model,
        input: offered,
        output: null,
        result: { ok: false, reason: 'not an offered step' },
      });
      return triageUnresolved(run, caseId, TRIAGE_NOT_OFFERED, [call.id]);
    }
    // The success result has the same fields as the interpret record (U18): ok and reason.
    recordModelCall(run, caseId, 'triage', {
      model,
      input: offered,
      output: offered[index],
      result: { ok: true, reason: null },
    });
    return { step: candidates[index] };
  }

  function releaseWorkItem(run, caseId) {
    const snap = snapshot();
    const entryIndex = viewOf(snap, caseId).entryIndex;
    const [item] = pendingItems(snap, caseId, entryIndex);
    if (item === undefined) {
      // U23 (Navigator decision, kind no_work_item): the refs are the approved plan the return reads, then the task.created records that
      // released its items since entry, in record order. No plan gives [].
      const plan = approvedPlanOf(snap, caseId, entryIndex);
      const items = approvedItems(snap, caseId, entryIndex);
      const released = snap.all
        .filter((ev, index) => index > entryIndex && ev.type === 'task.created' && ev.payload.parentCaseId === caseId &&
          items.some((w) => w.id === ev.payload.workItemId))
        .map((ev) => ev.id);
      recordBlock(run, caseId, 'no_work_item', 'no unreleased work item', plan === undefined ? [] : [plan.id, ...released]);
      return blocked(caseId, 'no unreleased work item');
    }
    const childId = newCaseId();
    if (!nonEmpty(childId)) throw new TypeError('newCaseId must return a non-empty string');
    const result = appendTransition(run, childId, SYSTEM, 'task.created', {
      parentCaseId: caseId,
      workItemId: item.id,
    });
    return stopIfRefused(run, caseId, result);
  }

  // The file list of a task case (U16; Navigator Q1 and its challenge, session 771faa89ba2347cd9bcc5e2c44ac3484): the files of its
  // released work item, from the parent's latest evidence.plan recorded before this case's task.created. The pin is the child's own
  // creation index, so a later re-plan of the parent cannot change a running child's list. Fail closed: a missing event, plan or item
  // gives an empty list, and every call is then out of scope.
  function taskScopeFiles(snap, caseId) {
    const created = (snap.byCase.get(caseId) ?? []).find(({ event }) => event.type === 'task.created');
    if (created === undefined) return [];
    const { parentCaseId, workItemId } = created.event.payload;
    const plans = (snap.byCase.get(parentCaseId) ?? []).filter(
      ({ event, index }) => event.type === 'evidence.plan' && index < created.index,
    );
    if (plans.length === 0) return [];
    const item = plans.at(-1).event.payload.workItems.find((w) => w.id === workItemId);
    return item === undefined ? [] : item.files;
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
  function codeVerdict(run, caseId, check, body) {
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
        // U25 Part B (spec 10.6 bullet 8): one inference use per plan check, written before the check, with no requeue. The inference comes only
        // from the port's inferFor; the engine does not infer itself. A port without inferFor writes nothing.
        if (typeof ports?.ontology?.inferFor === 'function') {
          const inference = ports.ontology.inferFor(caseId);
          if (!isPlainObject(inference) || !Array.isArray(inference.facts) || !isPlainObject(inference.versions)) {
            throw new TypeError('ontology port inferFor must return { facts: an array, versions: a plain object }');
          }
          const payload = { facts: inference.facts, versions: inference.versions };
          assertEvidence('evidence.inference', payload);
          appendEvent(run, caseId, SYSTEM, 'evidence.inference', payload, false);
        }
        const why = ports.ontology.check(body, caseId);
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
  // examined. An unreadable reply records its model_call with ok false, then throws TypeError. A reply from another model is
  // recorded with ok false too, then throws (U18; spec 10.2 bullet 12).
  // U17: a call that the egress gate refuses returns its blocked result (isGateBlock) in place of the null or the verdict.
  function judgeGauge(run, caseId, slot, gaugeCriteria, body) {
    const strings = answerStringsOf(body);
    for (const criterion of gaugeCriteria) {
      const misuse = gaugeProblem(criterion);
      if (misuse !== null) throw new TypeError(misuse);
      const reply = gatedCall(run, caseId, 'gauge', 'judge', {
        caseId,
        criterion: { id: criterion.id, version: criterion.version, question: criterion.question },
        slot,
        answer: structuredClone(body),
      }, GAUGE_CLASSES);
      if (isGateBlock(reply)) return reply;
      if (reply === null || typeof reply !== 'object' || reply.model !== ports.models.gauge) {
        // A reply from another model, or none, is recorded with ok false before the throw (U18; spec 10.2 bullet 12). The throw is unchanged.
        recordModelCall(run, caseId, 'triage', {
          model: modelNameOf(reply, ports.models.gauge),
          input: { criterionId: criterion.id, criterionVersion: criterion.version, slot, answer: body },
          output: boundedRawOf(reply),
          result: { ok: false, reason: TRIAGE_FOREIGN_REPLY },
        });
        throw new TypeError('gauge port must return { model, verdict } with the configured gauge model');
      }
      const read = readGaugeVerdict(reply.verdict, strings);
      const input = { criterionId: criterion.id, criterionVersion: criterion.version, slot, answer: body };
      let result;
      if (!read.ok) result = { ok: false, reason: read.problems.join('; ') };
      else if (read.downgrade !== null) result = { ok: false, reason: read.downgrade };
      else result = { ok: true };
      recordModelCall(run, caseId, 'triage', { model: reply.model, input, output: gaugeOutput(reply.verdict), result });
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
      return stopIfRefused(run, caseId, appendTransition(run, caseId, ROLE_PROPOSE, type, payload));
    }
    result.evidence.forEach(([type, payload]) => assertEvidence(type, payload));
    for (const [type, payload] of result.evidence) appendEvidence(run, caseId, type, payload);
    return null;
  }

  // The text the gate 5 judge reads: the request, so that its quote comes from the request itself (U9 decision 1).
  const necessityBody = (envelope) => (envelope.kind === 'ask_user'
    ? { unknown: envelope.request_reason.unknown, question: envelope.question }
    : { unknown: envelope.request_reason.unknown, tool: envelope.tool, arguments: envelope.arguments });

  // The graph port is configured when it has a query function (U12). hasFile alone does not answer a request.
  const graphConfigured = () => typeof ports?.graph?.query === 'function';

  // Examines one request (U9; spec 9.5, 9.6, 10.3 bullets 14 to 18). Gates 1 to 4 run in runGates. Gate 5 is the necessity call:
  // judgeGauge with the fixed NECESSITY_CRITERION, where only a Yes passes (spec 10.3 bullet 16). A request that passes runs its
  // call: a tool call, with the fake or real tool port, or a graph tool with the graph port (U12). Every request is recorded with its gate results. The one exception is
  // a configuration block: a request that reaches gate 5 with no gauge port is blocked with no record and no call, as a slot
  // with gauge criteria is blocked without the gauge port (U7).
  // Returns { status: 'refused', reason, used, limit } | { status: 'known', known } | { status: 'sent', tool_result } |
  // { status: 'blocked', reason }. used counts the requests of this kind since the state entry, refused ones included.
  function examineRequest(run, caseId, slot, slotDef, envelope) {
    const view = viewOf(snapshot(), caseId);
    // A question that still waits for the user is not asked again: its request id comes back, with no record and no spend (U9).
    const open = openRequestOf(view, slot, requestKey(envelope));
    if (open !== null) return { status: 'waiting', requestId: open };
    // An interpret question counts against the user_questions budget of this slot (U11; parent ruling c).
    const used = requestsOf(view, slot, envelope.kind).length +
      (envelope.kind === 'ask_user' ? requestsOf(view, slot, 'interpret').length : 0);
    const limit = slotDef.budget[envelope.kind === 'ask_user' ? 'user_questions' : 'tool_requests'];
    // The graph half of gate 4 (U12). With no graph query the half is not_built, so graphQuery stays undefined.
    let graphQuery;
    if (graphConfigured() && envelope.kind === 'tool_request' && GRAPH_TOOLS.includes(envelope.tool)) {
      graphQuery = (req) => checkedGraphResult(ports.graph.query(caseId, req.tool, structuredClone(req.arguments)));
    } else if (graphConfigured()) {
      // U12 limit: no criterion has a subject field in the case state, so the ask_user graph half has no rows yet (spec 10.3
      // bullet 15). A non-graph tool has no graph query either. The gate then passes on the miss.
      graphQuery = () => ({ status: 'not_built', query: envelope.kind, reason: 'no graph query applies to this request' });
    }
    const ran = runGates({ request: envelope, slotDef, view, used, allowlist: readOnlyTools, graphQuery });
    const gates = [...ran.gates];
    const writeRecord = (outcome, extra) => {
      const requestId = newRequestId();
      if (!nonEmpty(requestId)) throw new TypeError('newRequestId must return a non-empty string');
      appendRequest(run, caseId, {
        requestId,
        slot,
        kind: envelope.kind,
        reason: { criterion_id: envelope.request_reason.criterion_id, unknown: envelope.request_reason.unknown },
        key: ran.key,
        ...(envelope.kind === 'ask_user' ? { question: envelope.question } : { tool: envelope.tool, args: envelope.arguments }),
        gates,
        outcome,
        ...extra,
      });
      return requestId;
    };
    // A tool result that holds a secret value is not kept (U17, decision P3; spec 10.7 bullet 6). The request is recorded as refused, with no
    // result, and the case is not blocked: the refusal goes back to the fill, as any refused request does. A request record ends at a refusing
    // gate, so the refusal replaces the pass of gate 5 as its last gate. Decision A: the result is copied once, and that copy is scanned,
    // written and returned, so a getter in the result is read once.
    const keepResult = (result) => {
      const refuse = (path, pattern) => {
        recordSecretRefusal(run, { caseId, path, pattern, source: 'evidence.request' });
        gates[gates.length - 1] = { gate: 5, result: 'refuse', detail: 'the tool result holds a secret value, so it is not kept' };
        writeRecord('refused', {});
        return { status: 'refused', reason: SECRET_REASON, used, limit };
      };
      let plain;
      try {
        plain = toPlainData(result);
      } catch {
        return refuse('$', 'unreadable');
      }
      const problem = checkNoSecrets(plain);
      if (problem !== null) return refuse(problem.path, problem.pattern);
      writeRecord('sent', { tool_result: plain });
      return { status: 'sent', tool_result: plain };
    };
    if (ran.outcome === 'refused') {
      writeRecord('refused', {});
      return { status: 'refused', reason: gates.at(-1).detail, used, limit };
    }
    if (ran.outcome === 'known') {
      writeRecord('known', { known: ran.known });
      return { status: 'known', known: ran.known };
    }
    // U23 (tool block, spec 10.8 bullet 3): a request gate that blocks with no record writes its block here, with no refs. A judged gate block
    // is not written here: judgeGauge reaches egressGate, which writes the egress_refusal block (Navigator Q4).
    if (!gaugeConfigured()) {
      const reason = 'gauge port not configured: ' + NECESSITY_CRITERION.id;
      recordBlock(run, caseId, 'tool_block', reason, []);
      return { status: 'blocked', reason };
    }
    const judged = judgeGauge(run, caseId, slot, [NECESSITY_CRITERION], necessityBody(envelope));
    if (isGateBlock(judged)) return { status: 'blocked', reason: judged.blocked };
    if (judged !== null) {
      gates.push({ gate: 5, result: 'refuse', detail: `the unknown is not shown to be necessary (${judged.kind}): ${judged.values.reason}` });
      writeRecord('refused', {});
      return { status: 'refused', reason: gates.at(-1).detail, used, limit };
    }
    gates.push({ gate: 5, result: 'pass', detail: 'the unknown is necessary for the criterion' });
    // The question goes to the user (spec 9.5). The record stays waiting until the user's Answer command names this request.
    if (envelope.kind === 'ask_user') {
      const requestId = writeRecord('waiting', {});
      return { status: 'waiting', requestId };
    }
    // A graph tool is answered by the graph port, not the tool port (U12; spec 10.3 bullet 17). Gate 1 has already checked that the
    // tool is on the allowlist. With no graph query the call is blocked with no record, as with the gauge port above.
    if (GRAPH_TOOLS.includes(envelope.tool)) {
      if (!graphConfigured()) {
        const reason = 'graph port not configured: the tool needs the code graph (U12)';
        recordBlock(run, caseId, 'tool_block', reason, []);
        return { status: 'blocked', reason };
      }
      return keepResult(checkedGraphResult(ports.graph.query(caseId, envelope.tool, structuredClone(envelope.arguments))));
    }
    // The tool call. The port returns the result as data; the result is stored with the record, so a repeat is known (gate 4).
    const toolResult = callPort(ports, 'tool', 'call', { caseId, tool: envelope.tool, arguments: structuredClone(envelope.arguments) });
    if (toolResult === undefined) throw new TypeError('tool port must return a result');
    return keepResult(toolResult);
  }

  // Fills a slot from the propose role. Each reply is read against the slot contract first. A non-answer waits, with
  // no write and no attempt spent. Before each propose call the slot's attempts since the entry into the state are read
  // from the record: a stop (no progress, or the budget used up) ends the step with its outcome, and no call is made (U8).
  // An answer is checked by the code criteria in priority order: a blocked criterion blocks the step, and a failed one is
  // coached and asked again. An answer that passes every code criterion is judged by the gauge, one gauge criterion per
  // call in priority order (U7). A No or a Not sure is a failure, coached the same way. Every answer examined is recorded
  // as evidence.slot_attempt, passed or failed (U8). An answer that passes every gauge criterion is written.
  function fillSlot(run, caseId, step) {
    const defs = getSlotDefinitions();
    if (!Object.hasOwn(defs.slots, step.slot)) throw new TypeError('unknown slot ' + step.slot);
    const slotDef = defs.slots[step.slot];
    const codeCriteria = codeCriteriaOf(slotDef);
    const gaugeCriteria = gaugeCriteriaOf(slotDef);
    // Two coaches (U9; spec 10.3 bullet 9). The attempt coach is the coach of the last failed answer. The refusal coach is the coach of
    // the last refused request. A refusal is shown first. A known or a sent request clears only the refusal coach, so the attempt
    // coach of an earlier failed answer still reaches the propose role.
    let attemptCoach = null;
    let refusalCoach = null;
    // The context of this fill, given to each propose call as data (U9; spec 9.5, 9.6, 10.7): the answers the user gave in this
    // state, read from the record, then the known and sent results of this fill. The results of this fill are not persisted:
    // after a restart they are rebuilt only when the same request repeats and gate 4 finds it known.
    const context = answerContextOf(viewOf(snapshot(), caseId), step.slot);
    for (;;) {
      const view = viewOf(snapshot(), caseId);
      const attempts = slotAttemptsOf(view, step.slot);
      // A second known hit on one request is no progress (U9): it stops the slot with the no-progress outcome, read from the record.
      const attemptStop = slotStopOf(attempts, slotDef.budget.attempts);
      const stop = attemptStop ?? (repeatedKnownOf(view, step.slot) ? 'no progress' : null);
      if (stop !== null) {
        // U23 (Navigator Q7): the block refers to what the stop read. An attempt stop reads the attempts; a known-repeat stop reads only the
        // known request records, so it lists those and no attempts.
        const refs = attemptStop !== null ? slotEventIdsOf(view, step.slot, 'evidence.slot_attempt')
          : slotEventIdsOf(view, step.slot, 'evidence.request', (p) => p.outcome === 'known');
        recordBlock(run, caseId, 'slot_stop', slotStopReasonOf(step.slot, stop), refs);
        return slotStopOutcome(caseId, step.slot, attempts, stop);
      }
      // The request carries the slot's schema and criteria (spec 10.2 bullet 7), and the coach once there is one.
      const args = {
        caseId, step, schema: slotDef.body, criteria: slotDef.criteria,
        ...(context.length > 0 ? { context: [...context] } : {}),
      };
      const coach = refusalCoach ?? attemptCoach;
      // U17 (decision B): a slot with gauge criteria sends content to the gauge too, so a gauge that the setting refuses blocks the slot here,
      // before the propose call. The pre-flight uses the gate that gatedCall uses. judgeGauge keeps its own gate as the choke point.
      if (gaugeCriteria.length > 0) {
        const gaugeGate = egressGate(run, caseId, 'gauge', GAUGE_CLASSES);
        if (gaugeGate !== null) return blocked(caseId, gaugeGate.blocked);
      }
      // U17 (decision A): the user class is sent only when the context holds user data (proposeClassesOf).
      const reply = gatedCall(run, caseId, 'propose', 'fill', coach === null ? args : { ...args, coach }, proposeClassesOf(context));
      if (isGateBlock(reply)) return blocked(caseId, reply.blocked);
      const read = readEnvelope(reply, slotDef, step.targets);
      // Every propose call is recorded with its validation result (U18; spec 10.2 bullet 12). The model is the configured propose model, since a
      // propose reply carries no model id (limit (e)); 'propose port' when none is configured.
      recordModelCall(run, caseId, 'propose', {
        model: nonEmpty(ports?.models?.propose) ? ports.models.propose : 'propose port',
        input: coach === null ? args : { ...args, coach },
        output: boundedRawOf(reply),
        result: read.ok ? { ok: true, reason: null } : { ok: false, reason: read.problems.join('; ') },
      });
      if (!read.ok) throw new TypeError('propose reply refused: ' + read.problems.join('; '));
      const { envelope } = read;
      if (envelope.kind === 'tool_request' || envelope.kind === 'ask_user') {
        const done = examineRequest(run, caseId, step.slot, slotDef, envelope);
        if (done.status === 'blocked') return blocked(caseId, done.reason);
        // A question goes to the user with its request id; the fill ends here, and the user's Answer resumes it (spec 9.5).
        if (done.status === 'waiting') return { status: 'waiting', caseId, step, envelope, requestId: done.requestId };
        if (done.status === 'refused') {
          // A refused request past its budget stops the slot, with the same best-attempt outcome as the attempt stop: a refused
          // request spends no attempt, so without this stop a propose call that keeps asking would loop (U9).
          if (done.used >= done.limit) {
            // U23 (Navigator Q6): the refs are the slot's attempts, then its requests, since entry. The request record just written is among them,
            // and it is written before this block, so the block is the case's last event.
            const after = viewOf(snapshot(), caseId);
            recordBlock(run, caseId, 'slot_stop', slotStopReasonOf(step.slot, 'requests'), [
              ...slotEventIdsOf(after, step.slot, 'evidence.slot_attempt'),
              ...slotEventIdsOf(after, step.slot, 'evidence.request'),
            ]);
            return slotStopOutcome(caseId, step.slot, slotAttemptsOf(after, step.slot), 'requests');
          }
          // The coach names a criterion only when it is one of this slot: a model-supplied id is never echoed into the coach (U9).
          const named = slotDef.criteria.some((c) => c.id === envelope.request_reason.criterion_id) ? envelope.request_reason.criterion_id : null;
          refusalCoach = { criterionId: named, text: fillCoachText(REQUEST_REFUSED_COACH, { reason: done.reason }) };
          continue;
        }
        // A known or a sent result goes to the next propose call as data, and the request is not a failure.
        if (envelope.kind === 'ask_user') addAnswer(context, envelope, done.known);
        else context.push({ kind: 'tool_result', tool: envelope.tool, arguments: envelope.arguments, result: done.status === 'known' ? done.known : done.tool_result });
        refusalCoach = null;
        continue;
      }
      if (envelope.kind !== 'answer') return { status: 'waiting', caseId, step, envelope };
      const verdicts = codeCriteria.map((criterion) => ({
        criterion,
        verdict: codeVerdict(run, caseId, criterion.check, envelope.body),
      }));
      const stuck = verdicts.find(({ verdict }) => verdict?.blocked !== undefined);
      if (stuck !== undefined) {
        // U23 (Navigator decision, kind criterion_unavailable, refs []): the first code check that could not run.
        recordBlock(run, caseId, 'criterion_unavailable', stuck.verdict.blocked, []);
        return blocked(caseId, stuck.verdict.blocked);
      }
      // Each code verdict of this attempt, in priority order (U18; spec 10.3 bullet 18). A failed verdict carries its values, a pass carries null.
      // A blocked check never reaches here: it returns above and writes no attempt (documented limit (v)).
      const codeVerdicts = verdicts.map(({ criterion, verdict }) => ({
        criterion: criterion.id,
        check: criterion.check,
        passed: verdict === null,
        values: verdict === null ? null : (verdict.values ?? null),
      }));
      // A failed code criterion is coached first, and only an answer that passes every code criterion reaches the gauge.
      // The failed list holds every failed code criterion; the coached one is the first failed in priority order.
      let examined;
      const failed = verdicts.find(({ verdict }) => verdict !== null);
      if (failed !== undefined) {
        examined = {
          failed: verdicts.filter(({ verdict }) => verdict !== null).map(({ criterion }) => criterion.id),
          coached: failed.criterion.id,
          text: fillCoachText(failed.criterion.coach_prompt, failed.verdict.values),
        };
      } else {
        // A slot with gauge criteria is blocked, with no write and no coach, until the gauge port is configured (U7).
        if (gaugeCriteria.length > 0 && !gaugeConfigured()) {
          const reason = 'gauge port not configured: ' + gaugeCriteria[0].id;
          recordBlock(run, caseId, 'gauge_unconfigured', reason, []);
          return blocked(caseId, reason);
        }
        const judged = judgeGauge(run, caseId, step.slot, gaugeCriteria, envelope.body);
        if (isGateBlock(judged)) return blocked(caseId, judged.blocked);
        if (judged === null) {
          appendSlotAttempt(run, caseId, {
            slot: step.slot, outcome: 'passed', coached: null, failed: [], answer: envelope.body, verdicts: codeVerdicts,
          });
          return writeAnswer(run, caseId, slotDef, step.slot, envelope.body);
        }
        // Not sure is a failed verdict (spec 9.3, 10.3 bullet 8): it is coached with the fixed Not sure text.
        const coachPrompt = judged.kind === 'Not sure' ? NOT_SURE_COACH : judged.criterion.coach_prompt;
        examined = {
          failed: [judged.criterion.id],
          coached: judged.criterion.id,
          text: fillCoachText(coachPrompt, judged.values),
        };
      }
      appendSlotAttempt(run, caseId, {
        slot: step.slot, outcome: 'failed', coached: examined.coached, failed: examined.failed, answer: envelope.body, verdicts: codeVerdicts,
      });
      // The refusal coach, if any, was shown to the call that gave this answer, so it is spent here.
      attemptCoach = { criterionId: examined.coached, text: examined.text };
      refusalCoach = null;
    }
  }

  // The code_work cap (U8): every state has one. Integrate uses INTEGRATE_MAX_ATTEMPTS, and the others CODE_WORK_MAX_ATTEMPTS.
  // Each count is of evidence.attempt events (step attempts only) in the current state since its entry, read from the record.
  function codeWork(run, caseId, step) {
    const view = viewOf(snapshot(), caseId);
    const state = view.state.state;
    // The work area is checked first, before any record (U16, Navigator Q4 and Q5). A refusal is a fault of the configuration, not an
    // attempt, so it writes nothing and counts no attempt. The port is not called.
    const areaProblem = workAreaProblem(workArea);
    if (areaProblem !== null) {
      // U23 (Navigator decision, kind work_area_refused, refs []): checked before any record, so nothing is cited.
      const reason = `work area refused: ${areaProblem}`;
      recordBlock(run, caseId, 'work_area_refused', reason, []);
      return blocked(caseId, reason);
    }
    // U17 (Navigator decision): the egress gate runs before any record of the step. A refused code call writes its evidence.egress_refused
    // only, once for each case, role and reason, and no evidence.attempt. The refusal is written without a requeue, so the case is not run
    // again in this submit. The code port is not called.
    const codeRefusal = egressGate(run, caseId, 'code', CODE_CLASSES);
    if (codeRefusal !== null) return blocked(caseId, codeRefusal.blocked);
    const cap = state === 'Integrate' ? integrateMaxAttempts : codeWorkMaxAttempts;
    const since = view.evidence.filter(({ index }) => index > view.entryIndex).map(({ event }) => event);
    const attempts = since.filter((e) => e.type === 'evidence.attempt' && e.payload.state === state).length;
    if (attempts >= cap) {
      // U23 (Navigator Q10, re-decided: kind attempt_cap): the cap return writes its block, which refers to the attempts_exhausted record for
      // this state, the one just written or the earlier one. A repeat with nothing in between writes no second block (recordBlock).
      const exhausted = since.find((e) => e.type === 'evidence.attempts_exhausted' && e.payload.state === state) ??
        appendEvidence(run, caseId, 'evidence.attempts_exhausted', { state });
      const reason = state === 'Integrate' ? 'integrate attempts exhausted' : `code work attempts exhausted: ${state}`;
      recordBlock(run, caseId, 'attempt_cap', reason, [exhausted.id]);
      return blocked(caseId, reason);
    }
    appendEvidence(run, caseId, 'evidence.attempt', { step: step.target ?? 'work', state });
    // The per-call path runs only in Implement, where the scope applies (U16, Navigator Q7). Other states keep the single run() call.
    if (state === 'Implement' && typeof ports?.code?.next === 'function') return codeWorkByCall(run, caseId, step, state);
    // The choke point (U17). The pre-check above has passed, so this call is refused only if the gate changes, and then the case is blocked.
    const result = gatedCall(run, caseId, 'code', 'run', { caseId, step, workArea }, CODE_CLASSES);
    if (isGateBlock(result)) return blocked(caseId, result.blocked);
    return finishCodeWork(run, caseId, step, state, result);
  }

  // The per-call path (U16; spec 7.4 and 10.7 bullet 3; Navigator Q2, Q3, Q6). The engine examines each proposed call against the task
  // case's files before the call is performed. An allowed call writes evidence.scope with outOfScope false, then runs through the tool
  // port, and its result is passed to the next turn. A denied call writes evidence.scope with outOfScope true, performs nothing, and
  // returns null. The case is requeued by that write, so the rules then close it through task.scope_violation (legal-steps.js 180).
  function codeWorkByCall(run, caseId, step, state) {
    const files = scopeFiles(taskScopeFiles(snapshot(), caseId));
    let last;
    // U23 (Navigator decision): the ids of the evidence.scope records this run appended, the turns the cap return reads.
    const scopeIds = [];
    for (let turn = 0; turn < CODE_CALL_MAX_TURNS; turn += 1) {
      // The reply is copied once here. The check and the tool call then read the same copy, so a getter in the port's object cannot
      // show one value to the check and another to the tool (review finding 1).
      const raw = gatedCall(run, caseId, 'code', 'next', { caseId, step, workArea, last }, CODE_CLASSES);
      if (isGateBlock(raw)) return blocked(caseId, raw.blocked);
      if (!isPlainObject(raw)) throw new TypeError('code port next must return { call } or { done: true, evidence }');
      let reply;
      try {
        reply = structuredClone(raw);
      } catch {
        throw new TypeError('code port next reply must be copyable data');
      }
      if (reply.done === true) {
        // The engine is the only writer of evidence.scope in this path: each call is checked and recorded by the engine (review finding 2).
        if (Array.isArray(reply.evidence) && reply.evidence.some((e) => e?.type === 'evidence.scope')) {
          throw new TypeError('code port may not write evidence.scope in the per-call path: the engine writes it for each call');
        }
        return finishCodeWork(run, caseId, step, state, reply);
      }
      if (!isPlainObject(reply) || !isPlainObject(reply.call)) {
        throw new TypeError('code port next must return { call } or { done: true, evidence }');
      }
      const { call } = reply;
      const check = checkToolCall(call, files);
      const tool = typeof call.tool === 'string' ? call.tool : null;
      scopeIds.push(appendEvidence(run, caseId, 'evidence.scope', { outOfScope: !check.allowed, tool, path: check.path, reason: check.reason }).id);
      if (!check.allowed) return null;
      const toolResult = callPort(ports, 'tool', 'call', { caseId, tool: call.tool, arguments: call.arguments });
      if (toolResult === undefined) throw new TypeError('tool port must return a result');
      last = toolResult;
    }
    const reason = `code call turns exhausted: ${state}`;
    recordBlock(run, caseId, 'call_turns_exhausted', reason, scopeIds);
    return blocked(caseId, reason);
  }

  // The result of a code port step: its evidence is checked against the types the state allows, written, and the step's transition
  // follows when the step is done.
  function finishCodeWork(run, caseId, step, state, result) {
    if (result === null || typeof result !== 'object' || typeof result.done !== 'boolean' || !Array.isArray(result.evidence)) {
      throw new TypeError('code port must return { done, evidence }');
    }
    const allowed = CODE_EVIDENCE[state] ?? [];
    for (const entry of result.evidence) {
      if (!isPlainObject(entry) || !allowed.includes(entry.type)) {
        throw new TypeError(`code port may not write ${entry?.type} in state ${state}`);
      }
      assertEvidence(entry.type, entry.payload);
    }
    for (const entry of result.evidence) appendEvidence(run, caseId, entry.type, entry.payload);
    if (step.target !== null && result.done) {
      return stopIfRefused(run, caseId, appendTransition(run, caseId, SYSTEM, step.target, {}));
    }
    return null;
  }

  // Does the step. Returns an outcome when the case stops here, or null when it goes on.
  function execute(run, caseId, step) {
    if (step.action === 'fill_slot') return fillSlot(run, caseId, step);
    if (step.action === 'code_work') return codeWork(run, caseId, step);
    if (step.action === 'record' || step.action === 'close') {
      if (step.opens === 'task') return releaseWorkItem(run, caseId);
      return stopIfRefused(run, caseId, appendTransition(run, caseId, SYSTEM, step.target, {}));
    }
    throw new TypeError(`unexpected step action ${step.action}`);
  }

  // Runs queued cases until the queue is empty. Returns null, or the reason the budget stopped the run. A SecretRefusal from a step ends that
  // case as blocked (U17, decision B), and the queue goes on. The events written before the refusal stay in the record.
  function advance(run) {
    while (run.queue.length > 0) {
      const caseId = run.queue.shift();
      run.queued.delete(caseId);
      let halted;
      try {
        halted = advanceCase(run, caseId);
      } catch (err) {
        if (!(err instanceof SecretRefusal)) throw err;
        blockBySecret(run, caseId, err);
        continue;
      }
      if (halted !== null) return halted;
    }
    return null;
  }

  // One step of one queued case. Returns the reason the budget stopped the run, or null.
  function advanceCase(run, caseId) {
    const { state, facts, lastEvent } = viewOf(snapshot(), caseId);
    if (state.state === 'Closed') {
      run.outcomes.set(caseId, { status: 'closed', caseId, reason: state.closure.reason });
      return null;
    }
    const sel = selectStep(legalStepsOf(state, lastEvent, facts));
    if (sel.outcome === 'none') {
      // The open-child reason stays derived from the children (site 1). Only the no-cause case writes a block (Navigator decision).
      const open = blockReason(state, facts);
      if (open === null) recordBlock(run, caseId, 'no_legal_step', 'no legal step', []);
      run.outcomes.set(caseId, blocked(caseId, open ?? 'no legal step'));
      return null;
    }
    const pick = sel.outcome === 'step' ? { step: sel.step } : chooseByTriage(run, caseId, sel.steps);
    if (pick.blocked !== undefined) {
      run.outcomes.set(caseId, blocked(caseId, pick.blocked));
      return null;
    }
    const step = pick.step;
    if (step.action === 'ask_user' || step.action === 'ask_approval') {
      run.outcomes.set(caseId, { status: 'waiting', caseId, step });
      return null;
    }
    if (run.steps >= STEP_BUDGET) return `step budget of ${STEP_BUDGET} steps used`;
    run.steps += 1;
    const outcome = execute(run, caseId, step);
    if (outcome !== null) run.outcomes.set(caseId, outcome);
    return null;
  }

  // One submit (U17, decision B): its own writes, then the queued steps. The command's own payload is copied and scanned before any write,
  // including the closing write of supersedeInterpret, so a secret in it writes nothing else. The write gets the scanned copy. A secret blocks
  // the case, and no step runs. Returns the submit result: its events and the outcome of its case.
  function runWrites(run, caseId, source, payload, write) {
    const written = writeOrBlock(run, caseId, () => write(scannedCopy(caseId, source, payload)));
    if (!written) return { ok: true, events: run.appended, outcome: run.outcomes.get(caseId) };
    const halted = advance(run);
    const outcome = halted === null ? run.outcomes.get(caseId) : { status: 'stopped', reason: halted };
    return { ok: true, events: run.appended, outcome };
  }

  // A structured command closes a waiting interpret question before its own event (U11; limit (r)). The closing record is a
  // system-written evidence.answer that names the command. So a case never has two interpret questions waiting, and a question
  // is never left open after the command has moved the case on. Written into the command's run, before the command's event.
  function supersedeInterpret(run, caseId, view, type) {
    const waiting = waitingRequestOf(view, 'interpret');
    if (waiting === null) return;
    const closing = { requestId: waiting.requestId, key: waiting.key, answer: `superseded by ${type}` };
    assertEvidence('evidence.answer', closing);
    appendEvent(run, caseId, SYSTEM, 'evidence.answer', closing, false);
  }

  // The Answer command (U9; spec 9.5). It answers one waiting question of this case, named by requestId. The answer is written as
  // evidence.answer with the key of that request and the answering actor, and the case is queued, so the slot is filled again with
  // the answer in its context (answerContextOf). A question answers once. A closed case takes no answer.
  function submitAnswer(command, supersede) {
    const { caseId, actor, payload } = command;
    const view = viewOf(snapshot(), caseId);
    if (view.state.state === 'Closed') return { ok: false, reason: 'case is closed and must not open again' };
    const asked = view.evidence.find(({ event }) => event.type === 'evidence.request' && event.payload.requestId === payload.requestId);
    if (asked === undefined) return { ok: false, reason: 'no question of this case has this requestId' };
    if (asked.event.payload.outcome !== 'waiting') return { ok: false, reason: 'only a waiting question takes an answer' };
    // An interpret question (U11) is answered in free text, so the typed Answer command refuses it.
    if (asked.event.payload.kind === 'interpret') return { ok: false, reason: 'an interpret question is answered in free text' };
    if (view.evidence.some(({ event }) => event.type === 'evidence.answer' && event.payload.requestId === payload.requestId)) {
      return { ok: false, reason: 'this question is already answered' };
    }
    const answerPayload = { requestId: payload.requestId, key: asked.event.payload.key, answer: payload.answer };
    assertEvidence('evidence.answer', answerPayload);
    const run = newRun();
    return runWrites(run, caseId, 'evidence.answer', answerPayload, (plain) => {
      if (supersede) supersedeInterpret(run, caseId, view, command.type);
      appendEvent(run, caseId, actor, 'evidence.answer', plain);
    });
  }

  // The Amend and Reject commands at Verify (U10a; spec 10.4 bullet 4, limit (i) in the header). Verify has no approval slot, so nothing
  // is filled or cleared: the record has no slot and the case stays in Verify. Only a waiting outcome approval may be amended or rejected.
  // Approve is not here: it stays change.outcome_accepted, from the user only (spec 10.4 bullet 3).
  function submitOutcomeApproval(command, supersede, view) {
    const { caseId, actor, type, payload } = command;
    const waiting = legalStepsOf(view.state, view.lastEvent, view.facts).some((s) => s.action === 'ask_approval');
    if (!waiting) return { ok: false, reason: 'no proposal is waiting for approval' };
    const [written, writtenPayload] = type === AMEND ? ['evidence.amendment', { text: payload.text }] : ['evidence.rejection', {}];
    assertEvidence(written, writtenPayload);
    const run = newRun();
    return runWrites(run, caseId, written, writtenPayload, (plain) => {
      if (supersede) supersedeInterpret(run, caseId, view, type);
      appendEvent(run, caseId, actor, written, plain);
    });
  }

  // The Amend and Reject commands (U10; spec 7.2, 10.4 bullet 4). Each answers the approval request of Define or Plan. Its record
  // clears slotFilled (factsOf), so the case is queued, the propose role fills the slot again, and the approval of the new proposal
  // is asked after that fill. Only a proposal that is waiting may be amended or rejected. A closed case takes neither. Verify is
  // handled by submitOutcomeApproval (U10a, limit (i)).
  function submitApproval(command, supersede) {
    const { caseId, actor, type, payload } = command;
    const view = viewOf(snapshot(), caseId);
    if (view.state.state === 'Closed') return { ok: false, reason: 'case is closed and must not open again' };
    if (view.state.state === 'Verify') return submitOutcomeApproval(command, supersede, view);
    const slot = APPROVAL_SLOTS[view.state.state];
    if (slot === undefined) return { ok: false, reason: `${type} is not defined in state ${view.state.state}` };
    if (view.facts.slotFilled !== true) return { ok: false, reason: 'no proposal is waiting for approval' };
    // The amendment text is data: it is stored, and it reaches the next propose call as context (answerContextOf), never parsed.
    const [written, writtenPayload] = type === AMEND
      ? ['evidence.amendment', { slot, text: payload.text }]
      : ['evidence.rejection', { slot }];
    assertEvidence(written, writtenPayload);
    const run = newRun();
    return runWrites(run, caseId, written, writtenPayload, (plain) => {
      if (supersede) supersedeInterpret(run, caseId, view, type);
      appendEvent(run, caseId, actor, written, plain);
    });
  }

  // The triage port is configured when it has the interpret method and both model ids. A missing part refuses, with no call.
  const triageConfigured = () => typeof ports?.triage?.interpret === 'function' && modelsConfigured();

  // Asks the user one question (U11; spec 6, 10.4 bullet 5). A waiting interpret question is not asked again: its id comes back with
  // no new record. Otherwise the question counts against its slot's user_questions, or, in a state with no slot, against
  // INTERPRET_QUESTION_LIMIT. The result carries the question and the reason, so the user is never left with a silent refusal.
  function askUser(run, caseId, view, waiting, reason) {
    const text = REASON_TEXT[reason];
    const asking = (requestId) => ({
      ok: true,
      events: run.appended,
      question: { requestId, text: QUESTION_TEXT, reason: text },
      outcome: { status: 'waiting', caseId },
    });
    if (waiting !== null) return asking(waiting.requestId);
    const slot = APPROVAL_SLOTS[view.state.state] ?? view.state.state;
    const slotDef = getSlotDefinitions().slots[slot];
    const interpreted = requestsOf(view, slot, 'interpret').length;
    const used = slotDef === undefined ? interpreted : requestsOf(view, slot, 'ask_user').length + interpreted;
    const limit = slotDef === undefined ? INTERPRET_QUESTION_LIMIT : slotDef.budget.user_questions;
    const requestId = newRequestId();
    if (!nonEmpty(requestId)) throw new TypeError('newRequestId must return a non-empty string');
    if (used >= limit) {
      // A refused question is a request too, so it is on the record with the budget reason (spec 10.3; parent ruling 2). It counts
      // in the budget as every refused request does (requestsOf); the budget is already used up here, so no outcome changes.
      const refusal = `${text} No more questions can be asked in this state.`;
      appendRequest(run, caseId, { requestId, slot, kind: 'interpret', key: 'interpret', question: QUESTION_TEXT, outcome: 'refused', gates: [], refusal });
      return { ok: false, reason: refusal };
    }
    appendRequest(run, caseId, { requestId, slot, kind: 'interpret', key: 'interpret', question: QUESTION_TEXT, outcome: 'waiting' });
    return asking(requestId);
  }

  // Applies the one mapped event through submit, so every guard still applies (U11; spec 7.2). If an interpret question waits, the
  // applied event closes it with an evidence.answer that carries the user's text. A refused event leaves the question open.
  function applyMapped(caseId, text, type, waiting, run) {
    const payload = type === AMEND ? { text } : {};
    // No supersede here: the question is closed below with the user's text, so it is not closed twice.
    const applied = runSubmit({ type, caseId, actor: USER, payload }, false);
    if (!applied.ok) return { ok: false, reason: applied.reason };
    const events = [...run.appended, ...applied.events];
    if (waiting === null) return { ok: true, events, outcome: applied.outcome };
    const answer = { requestId: waiting.requestId, key: waiting.key, answer: text };
    assertEvidence('evidence.answer', answer);
    const closing = newRun();
    appendEvent(closing, caseId, USER, 'evidence.answer', answer, false);
    return { ok: true, events: [...events, ...closing.appended], outcome: applied.outcome };
  }

  // Free text (U11; spec 6, 7.2). The triage role maps the text to one event of a closed list. A high-confidence mapping is applied
  // through submit. A low-confidence, empty or malformed reading asks the user one question. Structured commands never reach this
  // path (spec 10.2 bullet 6). Refusals come before any port call. Returns { ok: false, reason }, or { ok: true, events, outcome,
  // question } where question is { requestId, text, reason } whenever a question is waiting for the user.
  function submitText(command) {
    const refusal = textCommandProblem(command);
    if (refusal !== null) return { ok: false, reason: refusal };
    const { caseId, text } = command;
    const view = viewOf(snapshot(), caseId);
    if (view.state.state === 'Closed') return { ok: false, reason: 'case is closed and must not open again' };
    const askedUser = waitingRequestOf(view, 'ask_user');
    if (askedUser !== null) {
      return { ok: false, reason: `a question waits for an answer (requestId ${askedUser.requestId}); use the Answer command` };
    }
    // No event can come from free text in this state (Verify, Execute, or Define with no filled slot). No model call, no question.
    const closed = closedEventsFor({ state: view.state.state, slotFilled: view.facts.slotFilled });
    if (closed.length === 0) return { ok: false, reason: NO_ACTION_TEXT };
    if (!triageConfigured()) return { ok: false, reason: TRIAGE_NOT_CONFIGURED };
    const waiting = waitingRequestOf(view, 'interpret');
    // The run is made first: a refused call writes its refusal into it (U17). It is not returned on a refusal, as no other refusal of this
    // path returns events.
    const run = newRun();
    // The free text is scanned before the gate and the triage call (U17). A secret in it makes no model call. One refusal is written, with
    // the source user_text, and the text is not stored. Nothing is kept on the case, so a clean resubmit proceeds.
    const textProblem = checkNoSecrets({ text });
    if (textProblem !== null) {
      recordSecretRefusal(run, { caseId, path: textProblem.path, pattern: textProblem.pattern, source: USER_TEXT_SOURCE });
      return { ok: false, reason: SECRET_REASON };
    }
    // U23 (Navigator Q8): a refused free-text call returns ok false and leaves the case where it was, so it writes no block.
    const reply = gatedCall(run, caseId, 'triage', 'interpret', {
      caseId, text, events: closed, question: waiting === null ? null : QUESTION_TEXT,
    }, ['user', 'case'], false);
    if (isGateBlock(reply)) return { ok: false, reason: reply.blocked };
    const read = fromTriageModel(reply) ? parseInterpretation(reply, closed) : { ok: false, reason: TRIAGE_FOREIGN_REPLY };
    // Every triage call is recorded with its validation result (spec 10.2 bullet 12). The input is what the port received; the
    // text is stored inline, as for the gauge (owner item e). Dropped types are counted, not stored, so their length is not kept.
    // The record names the model that answered, so a foreign reply is recorded under its own model (review round 3, finding 1).
    const answeredBy = modelNameOf(reply, ports.models.gauge);
    // The input holds the user's text, so this write is the one that refuses a secret in free text (U17). The text is then never applied.
    const written = writeOrBlock(run, caseId, () => recordModelCall(run, caseId, 'triage', {
      model: answeredBy,
      input: { text, events: closed, question: waiting === null ? null : QUESTION_TEXT },
      output: read.ok ? { candidates: read.candidates, droppedCount: read.dropped.length } : boundedRawOf(reply),
      result: read.ok ? { ok: true, reason: null } : { ok: false, reason: read.reason },
    }));
    if (!written) return { ok: true, events: run.appended, outcome: run.outcomes.get(caseId) };
    if (!read.ok) return askUser(run, caseId, view, waiting, 'malformed');
    const decision = decide(read.candidates);
    if (decision.kind === 'ask') return askUser(run, caseId, view, waiting, decision.reason);
    return applyMapped(caseId, text, decision.type, waiting, run);
  }

  // Every structured command closes a waiting interpret question first (U11; limit (r)). Only applyMapped runs without that.
  function submit(command) {
    return runSubmit(command, true);
  }

  function runSubmit(command, supersede) {
    const refusal = commandProblem(command);
    if (refusal !== null) return { ok: false, reason: refusal };
    if (command.type === ANSWER) return submitAnswer(command, supersede);
    if (command.type === AMEND || command.type === REJECT) return submitApproval(command, supersede);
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
    return runWrites(run, caseId, type, payload, (plain) => {
      if (supersede) supersedeInterpret(run, caseId, view, type);
      appendEvent(run, caseId, actor, type, plain);
    });
  }

  // The settings command (U19; decision b, parent conditions 2 to 4). It writes one settings.changed event on the settings case of this
  // repository, through the one record append (storeEvent), with no requeue. It does not go through checkEvent: the settings case is not
  // a work case. Everything is checked before the write (the shape, the names, the actor and the secret check), so a refused command
  // writes nothing. The store changes only through apply, after the append.
  function setRepositorySetting(command) {
    if (!isPlainObject(command)) return { ok: false, reason: 'command must be an object' };
    if (!Object.keys(command).every((key) => SETTINGS_COMMAND_KEYS.includes(key))) {
      return { ok: false, reason: 'the settings command has a key that is not known' };
    }
    if (command.repositoryId !== repositoryId) return { ok: false, reason: "repositoryId is not this engine's repository" };
    const base = { repositoryId: command.repositoryId, profile: command.profile, setting: command.setting };
    const payload = Object.hasOwn(command, 'kinds') ? { ...base, kinds: command.kinds } : base;
    const shapeWhy = validateSetting(payload);
    if (shapeWhy !== null) return { ok: false, reason: shapeWhy };
    if (ports?.models !== undefined) {
      const namesWhy = checkNames(payload.profile, namesOf(ports.models));
      if (namesWhy !== null) return { ok: false, reason: namesWhy };
    }
    let plain;
    try {
      plain = toPlainData(payload);
    } catch {
      return { ok: false, reason: 'payload cannot be read' };
    }
    const caseId = settingsCaseId(repositoryId);
    const eventWhy = settingsEventProblem({ caseId, type: SETTINGS_EVENT, actor: command.actor, payload: plain });
    if (eventWhy !== null) return { ok: false, reason: eventWhy };
    const run = newRun();
    const stored = storeEvent(run, caseId, command.actor, SETTINGS_EVENT, plain, false);
    const applied = egressStore.apply(stored);
    if (!applied.ok) throw new Error(`the stored settings event was not applied: ${applied.reason}`);
    return { ok: true, events: run.appended };
  }

  // resume (U19; decision c, parent condition 4, Navigator decision h). It runs a case again after a settings change. It accepts a case
  // that is not Closed and has an egress refusal in its history. The case then runs as any queued case does: the gate, the step budget
  // and the attempt counts are those of a first call, and the gate decides again. It writes no event of its own.
  function resume(caseId) {
    if (isSettingsCaseId(caseId)) throw new SettingsCaseError(caseId);
    if (isSessionCaseId(caseId)) throw new SessionCaseError(caseId);
    const snap = snapshot();
    const entries = snap.byCase.get(caseId) ?? [];
    if (entries.length === 0) return { ok: false, reason: 'unknown case' };
    const view = viewOf(snap, caseId);
    if (view.state.state === 'Closed') return { ok: false, reason: 'case is closed and must not open again' };
    // A case with an egress refusal anywhere in its history (Navigator decision h). The gate decides again on each call, and the U17 dedupe
    // writes no second refusal, so a case that moved on after a refusal can still run once the setting allows it.
    if (!entries.some(({ event }) => event.type === 'evidence.egress_refused')) {
      return { ok: false, reason: 'the case has no egress refusal in its history' };
    }
    const run = newRun();
    enqueue(run, caseId);
    const halted = advance(run);
    const outcome = halted === null ? run.outcomes.get(caseId) : { status: 'stopped', reason: halted };
    return { ok: true, events: run.appended, outcome };
  }

  // ---- Sessions (U20; spec 7.6 and 10.8; the vocabulary and the folds are in src/sessions.js) ----
  // A session's events are in its own stream, session:<sessionId>. Each command is checked before its one write (storeEvent, no requeue), so a
  // refused command writes nothing. Attach and detach change no change case: its events and its state are not touched, and no rule runs.

  const sessionEventsOf = (snap, streamId) => (snap.byCase.get(streamId) ?? []).map(({ event }) => event);

  // The ids of the open child cases of a change case, sorted. The block justification names them, so they are read from the events and never
  // made up from the count.
  function openChildIdsOf(snap, caseId) {
    return childViews(snap, caseId).filter((c) => c.state.state !== 'Closed').map((c) => c.caseId).sort();
  }

  // The justification of a block (U20 and U23; spec 10.8 bullet 3), in one of two shapes that Array.isArray tells apart. The open-child
  // statements come first and are unchanged. When they give nothing, the object of the case's own evidence.block is returned, and only when
  // that event is the case's last event (Navigator Q1). Otherwise null. Read from the record only.
  function justificationOf(snap, caseId) {
    const view = viewOf(snap, caseId);
    const open = blockJustificationOf(view.state, view.facts, openChildIdsOf(snap, caseId));
    if (open !== null) return open;
    return evidenceBlockJustification(caseId, (snap.byCase.get(caseId) ?? []).at(-1)?.event);
  }

  // What an attach returns (spec 7.6; 10.8 bullet 2): the summary, the justification of a block, the changes since the last session and the next
  // step. The next step is the one the rules select now. Nothing is run: attach is a read of the rules (Navigator ruling, attach option A).
  function attachView(snap, caseId) {
    const view = viewOf(snap, caseId);
    const childCases = childViews(snap, caseId);
    const children = childCases.map((c) => ({ caseId: c.caseId, state: c.state.state }));
    const sel = selectStep(legalStepsOf(view.state, view.lastEvent, view.facts));
    const nextStep = sel.outcome === 'step' ? { outcome: 'step', step: sel.step }
      : sel.outcome === 'tie' ? { outcome: 'tie', steps: sel.steps } : { outcome: 'none' };
    const justification = justificationOf(snap, caseId);
    // The changes list: the change case and its child task cases, cut at the change case's cursor (U24; spec 7.6; parent condition 1).
    const boundary = detachBoundary(snap.all.map((event, index) => ({ event, index })), caseId);
    const parts = [caseId, ...childCases.map((c) => c.caseId)]
      .map((id) => ({ caseId: id, entries: snap.byCase.get(id) ?? [] }));
    return {
      summary: { ...summaryOf(view, children), justification },
      changes: changesWithChildren(parts, boundary),
      nextStep,
    };
  }

  // The attach command (U20; spec 10.8 bullet 1). Its keys are exactly actor, caseId and sessionId. It is refused, with nothing written, when the
  // sessionId is not valid, the caseId is not a change case of this record, or the session is attached to another change case (detach it first).
  // Attaching to the case it is already attached to writes nothing and returns the same view (idempotent).
  function attachSession(command) {
    if (!isPlainObject(command)) return { ok: false, reason: 'command must be an object' };
    if (Object.keys(command).sort().join(',') !== 'actor,caseId,sessionId') {
      return { ok: false, reason: 'the attach command is exactly sessionId, caseId and actor' };
    }
    const idWhy = sessionIdProblem(command.sessionId);
    if (idWhy !== null) return { ok: false, reason: idWhy };
    if (!nonEmpty(command.caseId)) return { ok: false, reason: 'caseId must be a non-empty string' };
    if (isSettingsCaseId(command.caseId) || isSessionCaseId(command.caseId)) {
      return { ok: false, reason: 'a session attaches to a change case only' };
    }
    const snap = snapshot();
    const { state } = viewOf(snap, command.caseId);
    if (state.state === 'None') return { ok: false, reason: 'unknown case' };
    if (state.kind !== 'change') return { ok: false, reason: 'a session attaches to a change case only' };
    const streamId = sessionCaseId(command.sessionId);
    // Every attach is checked, the idempotent one too: the actor and the payload are the same rules whether or not a write follows.
    const payload = { sessionId: command.sessionId, caseId: command.caseId };
    const why = sessionEventProblem({ caseId: streamId, type: SESSION_ATTACHED, actor: command.actor, payload });
    if (why !== null) return { ok: false, reason: why };
    const bound = bindingOf(sessionEventsOf(snap, streamId));
    if (bound !== null && bound !== command.caseId) {
      return { ok: false, reason: 'the session is attached to another change case; detach it first' };
    }
    const run = newRun();
    if (bound === null) storeEvent(run, streamId, command.actor, SESSION_ATTACHED, payload, false);
    return { ok: true, events: run.appended, ...attachView(snapshot(), command.caseId) };
  }

  // The detach command (U20; Navigator ruling, detach option A). Its keys are exactly actor, caseId and sessionId. It is refused when the session
  // has no binding or is attached to another case. It writes one session.detached on the session's stream and touches no case stream.
  function detachSession(command) {
    if (!isPlainObject(command)) return { ok: false, reason: 'command must be an object' };
    if (Object.keys(command).sort().join(',') !== 'actor,caseId,sessionId') {
      return { ok: false, reason: 'the detach command is exactly sessionId, caseId and actor' };
    }
    const idWhy = sessionIdProblem(command.sessionId);
    if (idWhy !== null) return { ok: false, reason: idWhy };
    if (!nonEmpty(command.caseId)) return { ok: false, reason: 'caseId must be a non-empty string' };
    const streamId = sessionCaseId(command.sessionId);
    const bound = bindingOf(sessionEventsOf(snapshot(), streamId));
    if (bound === null) return { ok: false, reason: 'the session is not attached to a case' };
    if (bound !== command.caseId) return { ok: false, reason: 'the session is attached to another case' };
    const payload = { sessionId: command.sessionId, caseId: command.caseId };
    const why = sessionEventProblem({ caseId: streamId, type: SESSION_DETACHED, actor: command.actor, payload });
    if (why !== null) return { ok: false, reason: why };
    const run = newRun();
    storeEvent(run, streamId, command.actor, SESSION_DETACHED, payload, false);
    return { ok: true, events: run.appended };
  }

  // The read-only query of the case a session is attached to (U20). It writes nothing. Null when the session has no binding.
  function sessionCase(sessionId) {
    const why = sessionIdProblem(sessionId);
    if (why !== null) throw new TypeError(why);
    return bindingOf(sessionEventsOf(snapshot(), sessionCaseId(sessionId)));
  }

  // The read-only query of why a case is blocked (U20; spec 10.8 bullet 3). It reads the record and writes nothing. It is null when the case is not
  // blocked, is closed or is unknown. The blocked outcome of a step is unchanged (Navigator ruling and parent condition 6).
  function blockJustification(caseId) {
    if (isSettingsCaseId(caseId)) throw new SettingsCaseError(caseId);
    if (isSessionCaseId(caseId)) throw new SessionCaseError(caseId);
    return justificationOf(snapshot(), caseId);
  }

  // The read-only view of the cases in the record (U21; spec 4 table row "Read model and viewer"; spec 10.8 bullets 4 and 5). It writes nothing,
  // calls no model and returns plain, frozen data. A case is an id with a change or task transition. The settings and session streams are not
  // cases (U19, U20), and an id with only evidence has no kind, so none of them is listed. A child task case nests under its parent by the
  // childViews rule. A task case that no listed change case claims is listed at the top level with orphan set (spec 10.1: exactly one parent).
  function caseViews() {
    const snap = snapshot();
    const views = new Map();
    for (const [caseId, entries] of snap.byCase) {
      if (isSettingsCaseId(caseId) || isSessionCaseId(caseId)) continue;
      if (!entries.some(({ event }) => isTransition(event.type))) continue;
      views.set(caseId, viewOf(snap, caseId));
    }
    const nodes = new Map([...views.values()].map((view) => [view.caseId, caseNodeOf(snap, view)]));
    const claimed = new Set();
    for (const view of views.values()) {
      if (view.state.kind !== 'change') continue;
      for (const child of childViews(snap, view.caseId)) {
        const node = nodes.get(child.caseId);
        if (node === undefined) continue;
        nodes.get(view.caseId).children.push(node);
        claimed.add(child.caseId);
      }
    }
    const top = [];
    for (const view of views.values()) {
      if (view.state.kind === 'task' && claimed.has(view.caseId)) continue;
      const node = nodes.get(view.caseId);
      if (view.state.kind === 'task') node.orphan = true;
      top.push(node);
    }
    return Object.freeze(top.map(freezeNode));
  }

  // The versions one case used (U22; spec 10.6 bullet 2), read from its opening event. Null when the case has no opening event with a versions
  // field: a case opened before U22, or no case at all. A settings or session stream is not a case, so it throws, as state does.
  function caseVersions(caseId) {
    if (isSettingsCaseId(caseId)) throw new SettingsCaseError(caseId);
    if (isSessionCaseId(caseId)) throw new SessionCaseError(caseId);
    const opening = record.byCase(caseId).find((ev) => OPENING_TYPES.includes(ev.type));
    const versions = opening?.payload.versions;
    if (!isPlainObject(versions) || rulesVersionsProblem(versions) !== null) return null;
    return Object.freeze({ ontology: versions.ontology, policy: versions.policy });
  }

  // A settings case is not a case (U19, parent condition 5): its state, facts and steps are refused with the named error. A session stream is
  // not a case either (U20): it has no state, no facts, no steps and no resume.
  return Object.freeze({
    submit,
    submitText,
    caseViews,
    setRepositorySetting,
    resume,
    attachSession,
    detachSession,
    sessionCase,
    blockJustification,
    caseVersions,
    state: (caseId) => {
      if (isSettingsCaseId(caseId)) throw new SettingsCaseError(caseId);
      if (isSessionCaseId(caseId)) throw new SessionCaseError(caseId);
      return viewOf(snapshot(), caseId).state;
    },
    facts: (caseId) => {
      if (isSettingsCaseId(caseId)) throw new SettingsCaseError(caseId);
      if (isSessionCaseId(caseId)) throw new SessionCaseError(caseId);
      return viewOf(snapshot(), caseId).facts;
    },
    steps: (caseId) => {
      if (isSettingsCaseId(caseId)) throw new SettingsCaseError(caseId);
      if (isSessionCaseId(caseId)) throw new SessionCaseError(caseId);
      const view = viewOf(snapshot(), caseId);
      return legalStepsOf(view.state, view.lastEvent, view.facts);
    },
  });
}
