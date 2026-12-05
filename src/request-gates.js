// Request gates (U9; spec 9.5, 9.6, 10.3 bullets 14 to 18). Pure: no I/O, no clock, no randomness, no model or network call.
// The engine calls these and writes the records. Code gives permission (gates 1 to 4). The gauge decides only whether the
// unknown is necessary (gate 5), and that call stays in the engine, where judgeGauge is (spec 12 decision 14).
// Each gate returns { gate, result, detail }. A run stops at the first refusal or at a known result.
//
// LIMITS (owned by a later unit; neither is changed here):
// (a) Gate 4 searches the case file, then the code graph port (U12). The graph half is wired: Precedent and Constraint answer
//     not_built, which is a pass here, and a missing port gives gate 4 not_built.
// (b) Gate 3 checks that the named criterion belongs to the slot. It does not check that the criterion is open, because
//     per-criterion verdicts are not recorded: an attempt records only its failed list, which may be partial (U8).

// The six graph tools (spec 10.5 bullet 3). A graph tool's stored result is a record only and is never known on a repeat: the
// graph is asked live each time (Navigator batch 4, option B).
export const GRAPH_TOOLS = Object.freeze([
  'graph_locate', 'graph_impact', 'graph_verify', 'graph_precedent', 'graph_constraint', 'graph_risk',
]);

// The read-only tools the propose role may call (spec 9.7, 10.3 bullet 17). It is the graph tools and no other tool. Data, not
// code: gate 1 refuses any tool not on it.
export const READ_ONLY_TOOLS = GRAPH_TOOLS;

// Deterministic JSON with sorted keys. An undefined object value is skipped, as JSON.stringify skips it.
export function canonicalJson(value) {
  if (Array.isArray(value)) return `[${value.map((v) => (v === undefined ? 'null' : canonicalJson(v))).join(',')}]`;
  if (value !== null && typeof value === 'object') {
    const keys = Object.keys(value).filter((k) => value[k] !== undefined).sort();
    return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(value[k])}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

// The key of a request (decision 4). A question is keyed by its criterion and its unknown. A tool request is keyed by the tool
// and its arguments exactly as given, with keys sorted. The slot is never in the key: it is provenance only. The kind is in the
// key, so a question and a tool request never match.
export function requestKey(request) {
  if (request.kind === 'ask_user') {
    return JSON.stringify(['ask_user', request.request_reason.criterion_id, request.request_reason.unknown]);
  }
  return JSON.stringify(['tool_request', request.tool, canonicalJson(request.arguments)]);
}

const gateRecord = (gate, result, detail) => ({ gate, result, detail });

// Gate 1: code. A question is a permitted act of the propose role. A tool request needs a tool on the read-only allowlist.
function gate1(request, allowlist) {
  if (request.kind === 'ask_user') return gateRecord(1, 'pass', 'a question is permitted in the propose role');
  if (allowlist.includes(request.tool)) return gateRecord(1, 'pass', `${request.tool} is a read-only tool`);
  // The refusal text is fixed: the tool name is model-supplied, so it is not echoed into the record's detail or the coach (U9).
  return gateRecord(1, 'refuse', 'the requested tool is not permitted in the propose role');
}

// A question is one question: one line, with at most one question mark. A closed check on the text, and a heuristic: it cannot
// see every compound question (spec 9.5 asks whether it is one question).
function isOneQuestion(text) {
  return !/[\r\n]/.test(text) && (text.match(/\?/g) ?? []).length <= 1;
}

// Gate 2: code. The request is within its slot budget, counted from the record since the state entry with the refused requests
// included (decision 2). A question must be one question.
function gate2(request, used, limit) {
  const budget = request.kind === 'ask_user' ? 'user_questions' : 'tool_requests';
  if (used >= limit) return gateRecord(2, 'refuse', `the ${budget} budget of ${limit} is used up`);
  if (request.kind === 'ask_user' && !isOneQuestion(request.question)) {
    return gateRecord(2, 'refuse', 'the question is not one question');
  }
  return gateRecord(2, 'pass', `${used} of ${limit} used`);
}

// Gate 3: code. The request reason names a criterion of this slot and the unknown. The shape is checked when the envelope is read;
// this gate checks the criterion against the slot (see limit (b) above).
function gate3(request, slotDef) {
  const { criterion_id: id } = request.request_reason;
  // The refusal text is fixed: the id is model-supplied, so it is not echoed into the record's detail or the coach (U9).
  if (!slotDef.criteria.some((c) => c.id === id)) return gateRecord(3, 'refuse', 'the request reason does not name a criterion of this slot');
  return gateRecord(3, 'pass', `${id} is a criterion of this slot`);
}

// Gate 4: code. Is the result already known? A question is known when an answer with the same key is in the case file. A tool
// request is known when a sent request with the same key holds its result. The whole case file is searched, not only the
// entries since the state entry. A refused or waiting request is never known. A graph tool's stored result is not known (U12, see
// GRAPH_TOOLS). Then the graph half (U12): an answer of the graph port with items is known; a miss passes to gate 5; no graph port
// is not_built. The detail never carries the port's reason.
function gate4(request, key, view, graphQuery) {
  if (request.kind === 'ask_user') {
    const answer = view.evidence.filter(({ event }) => event.type === 'evidence.answer' && event.payload.key === key).at(-1);
    if (answer !== undefined) {
      return { gate: gateRecord(4, 'known', 'the answer is in the case file'), known: answer.event.payload.answer };
    }
  } else if (!GRAPH_TOOLS.includes(request.tool)) {
    const prior = view.evidence
      .filter(({ event }) => event.type === 'evidence.request' && event.payload.key === key && event.payload.outcome === 'sent')
      .at(-1);
    if (prior !== undefined) {
      return { gate: gateRecord(4, 'known', 'the result of this call is in the case file'), known: prior.event.payload.tool_result };
    }
  }
  if (graphQuery === undefined) return { gate: gateRecord(4, 'not_built', 'the code graph port is not configured') };
  const r = graphQuery(request);
  // A rejected request is refused here, before gate 5 (code decides permission, spec 9.6): no gauge call is made for it.
  if (r.status === 'rejected') return { gate: gateRecord(4, 'refuse', 'the code graph refuses the arguments of this request') };
  if (r.status === 'answered' && Array.isArray(r.items) && r.items.length > 0) {
    return { gate: gateRecord(4, 'known', 'the code graph answers this request'), known: r };
  }
  return { gate: gateRecord(4, 'pass', 'the code graph has no answer for this request') };
}

// Runs gates 1 to 4 in order. The result gives the gate records, the request key, and an outcome: refused (stopped at a refusing
// gate), known (stopped at gate 4, with the known value), or proceed (gates 1 to 4 pass with no known result; the engine runs gate 5).
// slotDef is the slot definition. view.evidence is a list of { event, index } of the whole case. used counts the requests of this
// kind since the state entry, refused ones included. graphQuery(request) is the engine's graph half of gate 4 (U12); undefined
// means no graph port is configured.
export function runGates({ request, slotDef, view, used, allowlist = READ_ONLY_TOOLS, graphQuery }) {
  const key = requestKey(request);
  const limit = slotDef.budget[request.kind === 'ask_user' ? 'user_questions' : 'tool_requests'];
  const gates = [];
  for (const step of [() => gate1(request, allowlist), () => gate2(request, used, limit), () => gate3(request, slotDef)]) {
    const g = step();
    gates.push(g);
    if (g.result === 'refuse') return { gates, outcome: 'refused', key };
  }
  const four = gate4(request, key, view, graphQuery);
  gates.push(four.gate);
  if (four.gate.result === 'refuse') return { gates, outcome: 'refused', key };
  if (four.gate.result === 'known') return { gates, outcome: 'known', key, known: four.known };
  return { gates, outcome: 'proceed', key };
}
