// Viewer (U21; spec.md section 4 table row "Read model and viewer"; spec 10.8 bullets 4 and 5). Pure: no I/O, no clock, no model call and no write.
// viewerModel takes the output of the engine's caseViews() and returns plain, frozen data with the pseudo streams removed. renderText turns
// that data into plain text. The pseudo ids settings:<repositoryId> (U19) and session:<sessionId> (U20) are streams, not cases, so they are
// dropped at every depth. The engine already leaves them out; this is a second guard, and the tests pin both.

import { isSettingsCaseId } from './profiles.js';
import { isSessionCaseId } from './sessions.js';

const isPseudoCaseId = (caseId) => isSettingsCaseId(caseId) || isSessionCaseId(caseId);

function modelOf(node) {
  return Object.freeze({
    ...node,
    children: Object.freeze(node.children.filter((child) => !isPseudoCaseId(child.caseId)).map(modelOf)),
  });
}

// The listing of the viewer. nodes is the list that engine.caseViews() returns. The result has no settings or session id at any depth.
export function viewerModel(nodes) {
  if (!Array.isArray(nodes)) throw new TypeError('viewerModel takes the list of case nodes from caseViews()');
  return Object.freeze(nodes.filter((node) => !isPseudoCaseId(node.caseId)).map(modelOf));
}

const actorText = (actor) => (actor.role === undefined ? actor.kind : `${actor.kind}/${actor.role}`);

function codeText(verdicts) {
  if (verdicts === null) return 'none recorded';
  if (verdicts.length === 0) return 'no code criteria';
  return verdicts.map((v) => `${v.criterion}:${v.passed ? 'pass' : 'fail'}`).join(' ');
}

function gaugeText(call) {
  const verdict = call.verdict ?? 'no verdict';
  const result = call.result.ok ? 'ok' : `not ok: ${call.result.reason}`;
  return `${call.criterionId} v${call.criterionVersion} ${verdict} (${result})`;
}

// A gate 5 verdict on a request: the necessity criterion, its verdict and its result (U21).
function requestVerdictText(verdict) {
  const result = verdict.result.ok ? 'ok' : `not ok: ${verdict.result.reason}`;
  return `${verdict.criterionId} ${verdict.verdict ?? 'no verdict'} (${result})`;
}

function renderNode(node, depth, lines) {
  const pad = '  '.repeat(depth);
  const head = [`${node.kind} ${node.caseId}`, `[${node.state}]`];
  if (node.closure !== null) head.push(`closed: ${node.closure}`);
  if (node.parent !== null) head.push(`parent: ${node.parent}`);
  if (node.orphan) head.push('ORPHAN: no listed change case claims this task case');
  lines.push(pad + head.join(' '));
  lines.push(`${pad}  history (${node.history.length}):`);
  for (const ev of node.history) {
    lines.push(`${pad}    #${ev.recordIndex} seq ${ev.seq} ${ev.type} by ${actorText(ev.actor)}`);
  }
  const slots = [...new Set([...node.attempts, ...node.requestVerdicts].map((item) => item.slot))];
  for (const slot of slots) {
    lines.push(`${pad}  slot ${slot}:`);
    for (const attempt of node.attempts.filter((a) => a.slot === slot)) {
      const coached = attempt.coached === null ? '' : ` coached ${attempt.coached}`;
      const window = attempt.sinceEntry ? 'since state entry' : 'before state entry';
      lines.push(`${pad}    attempt #${attempt.recordIndex} ${attempt.outcome}${coached} (${window})`);
      lines.push(`${pad}      code: ${codeText(attempt.verdicts)}`);
      for (const call of attempt.gauge) lines.push(`${pad}      gauge #${call.recordIndex} ${gaugeText(call)}`);
    }
    for (const verdict of node.requestVerdicts.filter((r) => r.slot === slot)) {
      const next = verdict.requestIndex === null ? 'no request record after it' : `request #${verdict.requestIndex}`;
      lines.push(`${pad}    request verdict #${verdict.recordIndex} ${requestVerdictText(verdict)} -> ${next}`);
    }
  }
  if (node.unpairedGauge.length > 0) {
    lines.push(`${pad}  unpaired gauge calls:`);
    for (const call of node.unpairedGauge) lines.push(`${pad}    #${call.recordIndex} ${gaugeText(call)}`);
  }
  if (node.children.length > 0) {
    lines.push(`${pad}  children:`);
    for (const child of node.children) renderNode(child, depth + 2, lines);
  }
}

// The plain-text render of a viewer model. It names each case, its state and its closure, its parent or orphan flag, its history, its
// attempts grouped by slot with their code verdicts and gauge calls, its unpaired gauge calls and its children.
export function renderText(model) {
  if (!Array.isArray(model)) throw new TypeError('renderText takes the list of a viewer model');
  if (model.length === 0) return 'No cases.\n';
  const lines = [];
  for (const node of model) renderNode(node, 0, lines);
  return `${lines.join('\n')}\n`;
}
