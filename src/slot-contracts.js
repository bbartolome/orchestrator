// Slot contracts for the gauge loop. Implements spec.md 9.2 and 9.3 (the slot ontology and the slot
// criteria), 7.3 (the envelope of a reply), 10.2 bullets 7 to 9 (each propose request has a schema and
// the slot criteria, code reads the envelope, the same validators for every provider), 10.3 (the fields
// of a criterion, closed questions, no code verdict from the gauge, fixed coach prompts, priority,
// budget, and the slot criteria as data) and 10.7 (a reply is data, never an instruction).
//
// Pure: no module dependency, no I/O, no clock, no randomness, no network call. Every checker returns a
// result object and never throws. The one throw is the load-time check of the developer data below.

const ID_RE = /^[a-z][a-z0-9_]*$/;
const PLACEHOLDER_RE = /^[a-z_]+$/;
const TOKEN_RE = /\{([^{}]*)\}/g;
const TEXT_TYPES = ['string', 'non_empty_string'];
// The keys each schema node type may carry. A field entry of an object also carries a boolean required key.
const NODE_KEYS = Object.freeze({
  string: ['type', 'free_text'],
  non_empty_string: ['type', 'free_text'],
  boolean: ['type'],
  integer: ['type'],
  enum: ['type', 'values'],
  array: ['type', 'items', 'unique_by', 'min_items'],
  object: ['type', 'fields'],
});
const SLOT_KEYS = ['body', 'criteria', 'budget'];
const CRITERION_KEYS = ['id', 'version', 'question', 'kind', 'priority', 'coach_prompt', 'check', 'seed', 'needs_user_review'];
const CRITERION_REQUIRED = ['id', 'version', 'question', 'kind', 'priority', 'coach_prompt'];
const BUDGET_KEYS = ['attempts', 'tool_requests', 'user_questions', 'seed', 'needs_user_review'];
const BUDGET_REQUIRED = ['attempts', 'tool_requests', 'user_questions'];
const FLAGS = ['seed', 'needs_user_review'];

export const ENVELOPE_KINDS = Object.freeze(['answer', 'ask_user', 'tool_request', 'not_possible']);
const ENVELOPE_FIELDS = Object.freeze({
  answer: ['kind', 'body'],
  ask_user: ['kind', 'question', 'request_reason'],
  tool_request: ['kind', 'tool', 'arguments', 'request_reason'],
  not_possible: ['kind', 'reason', 'question'],
});

// True only for objects made by a literal, Object.create(null) or JSON.parse.
const isPlainObject = (v) => {
  if (v === null || typeof v !== 'object') return false;
  const proto = Object.getPrototypeOf(v);
  return proto === Object.prototype || proto === null;
};
// True for a primitive, or for an array or plain object whose values are all plain data. A class instance is not.
// The seen set stops at a cycle, which is plain data too.
function isPlainData(v, seen = new Set()) {
  if (v === null || typeof v !== 'object') return true;
  if (seen.has(v)) return true;
  seen.add(v);
  if (!Array.isArray(v) && !isPlainObject(v)) return false;
  return Object.values(v).every((value) => isPlainData(value, seen));
}
const nonEmpty = (v) => typeof v === 'string' && v.length > 0;
// An own property whose value is not undefined counts as present.
const hasKey = (obj, key) => Object.hasOwn(obj, key) && obj[key] !== undefined;
const result = (problems) => (problems.length === 0 ? { ok: true, problems: [] } : { ok: false, problems });

function deepFreeze(o) {
  if (Array.isArray(o) || isPlainObject(o)) {
    for (const v of Object.values(o)) deepFreeze(v);
    Object.freeze(o);
  }
  return o;
}

// The name of a thrown value, read without throwing (a thrown null or a throwing name getter has none).
function errorName(error) {
  try {
    return typeof error?.name === 'string' ? error.name : 'unknown';
  } catch {
    return 'unknown';
  }
}

// Runs one checker. An input whose read throws (a getter, a Proxy trap, a copy that cannot be made) is reported
// as a problem that names the error.
function guarded(name, check) {
  try {
    return check();
  } catch (error) {
    return { ok: false, problems: [`${name}: the input could not be read (${errorName(error)})`] };
  }
}

// Extra keys (not in allowed) and missing keys (required, and not present).
function keyProblems(obj, allowed, required, label) {
  const extra = Object.keys(obj).filter((k) => !allowed.includes(k));
  const missing = required.filter((k) => !hasKey(obj, k));
  return [
    ...extra.map((k) => `${label}.${k}: is not a key of this object`),
    ...missing.map((k) => `${label}.${k}: is required`),
  ];
}

function flagProblems(obj, path) {
  return FLAGS.filter((f) => hasKey(obj, f) && typeof obj[f] !== 'boolean').map((f) => `${path}.${f}: must be a boolean`);
}

// The slot definitions (spec 9.2, 9.3). The plan criteria come from spec 9.3 and carry no seed flag.
// The plan, requirements and scope budgets all carry seed: true and needs_user_review: true. The
// requirements_testable and scope_reason_from_case_file criteria carry seed and needs_user_review too.
// Coach texts are fixed (spec 10.3). U7 (version 2): requirements_testable, plan_verifiable and plan_single_purpose
// used {id}, and a gauge verdict carries no item id, so their texts use only {reason} and {quote}.
export const SLOT_DEFINITIONS = deepFreeze({
  schema_version: 1,
  slots: {
    'requirements': {
      body: { type: 'object', fields: {
        requirements: { type: 'array', required: true, unique_by: 'id', min_items: 1, items: { type: 'object', fields: {
          id: { type: 'non_empty_string', required: true },
          text: { type: 'string', required: true, free_text: true },
        } } },
      } },
      criteria: [
        { id: 'requirements_testable', version: 2, question: 'Each requirement can be checked with a test or an observation.', kind: 'gauge', priority: 1,
          coach_prompt: { text: 'A requirement cannot be checked: {reason}. Quoted: {quote}. Rewrite it so that a test or an observation can show it.', placeholders: ['reason', 'quote'] },
          seed: true, needs_user_review: true },
      ],
      budget: { attempts: 3, tool_requests: 2, user_questions: 2, seed: true, needs_user_review: true },
    },
    'plan': {
      body: { type: 'object', fields: {
        workItems: { type: 'array', required: true, unique_by: 'id', items: { type: 'object', fields: {
          id: { type: 'non_empty_string', required: true },
          objective: { type: 'string', required: true, free_text: true },
          // files, dependsOn and covers: file paths for plan_files_in_graph, and the spec 8.2 link names dependsOn and covers.
          files: { type: 'array', required: true, items: { type: 'non_empty_string' } },
          dependsOn: { type: 'array', required: true, items: { type: 'non_empty_string' } },
          covers: { type: 'array', required: true, items: { type: 'non_empty_string' } },
        } } },
      } },
      criteria: [
        { id: 'plan_files_in_graph', version: 1, question: 'Each file that the answer names is in the code graph.', kind: 'code', priority: 1, check: 'plan_files_in_graph',
          coach_prompt: { text: 'These files do not exist: {list}. Use only files from the context pack.', placeholders: ['list'] } },
        { id: 'plan_criteria_covered', version: 1, question: 'Each acceptance criterion has a minimum of one work item.', kind: 'code', priority: 2, check: 'plan_criteria_covered',
          coach_prompt: { text: 'No work item covers: {list}. Add a work item or tell why not.', placeholders: ['list'] } },
        { id: 'plan_no_cycles', version: 1, question: 'The dependencies have no cycles.', kind: 'code', priority: 3, check: 'plan_no_cycles',
          coach_prompt: { text: 'This cycle exists: {list}. Remove one dependency.', placeholders: ['list'] } },
        { id: 'plan_ontology_consistent', version: 1, question: 'The answer is consistent with the ontology.', kind: 'code', priority: 4, check: 'plan_ontology_consistent',
          coach_prompt: { text: 'This contradiction exists: {justification}. Correct it.', placeholders: ['justification'] } },
        { id: 'plan_verifiable', version: 2, question: 'Each work item tells how to verify it.', kind: 'gauge', priority: 5,
          coach_prompt: { text: 'A work item has no verification: {reason}. Quoted: {quote}. Name a test or a check.', placeholders: ['reason', 'quote'] } },
        { id: 'plan_single_purpose', version: 2, question: 'Each work item is one change with one purpose.', kind: 'gauge', priority: 6,
          coach_prompt: { text: 'A work item has two purposes: {reason}. Quoted: {quote}. Divide it.', placeholders: ['reason', 'quote'] } },
        { id: 'plan_no_extra_scope', version: 1, question: 'The answer does not add scope that the requirements do not have.', kind: 'gauge', priority: 7,
          coach_prompt: { text: 'This is not in the requirements: {quote}. Remove it or ask the user.', placeholders: ['quote'] } },
      ],
      budget: { attempts: 3, tool_requests: 2, user_questions: 2, seed: true, needs_user_review: true },
    },
    'objective and scope': {
      body: { type: 'event_choice' },
      criteria: [
        { id: 'scope_reason_from_case_file', version: 1, question: 'The answer has a reason that comes from the case file.', kind: 'gauge', priority: 1,
          coach_prompt: { text: 'This reason is not in the case file: {quote}. Use only what the case file says.', placeholders: ['quote'] },
          seed: true, needs_user_review: true },
      ],
      budget: { attempts: 3, tool_requests: 2, user_questions: 2, seed: true, needs_user_review: true },
    },
  },
});

// The coach text of a Not sure verdict (spec 9.3, 10.3 bullets 7 and 8). Not sure counts as a failed verdict until U9
// adds the user path, and this one fixed text serves every gauge criterion, so it has no version. Its only placeholder
// is the verdict's reason. A model never writes it (spec 10.3 bullet 8).
export const NOT_SURE_COACH = deepFreeze({
  text: 'The check could not confirm this criterion: {reason}. Rewrite the answer and quote the exact words that meet it.',
  placeholders: ['reason'],
});

// The coach text of a refused request (U9; spec 9.6, the coach after a refusal). It is a fixed text. Its only placeholder is the
// reason the gate gave. A model never writes it (spec 10.3 bullet 8).
export const REQUEST_REFUSED_COACH = deepFreeze({
  text: 'The request was not carried out: {reason}. Continue with the known data, or give a better request reason.',
  placeholders: ['reason'],
});

// The gate 5 question (U9; spec 9.6 gate 5, spec 10.3 bullet 16). It is a gauge criterion, and it is not a slot criterion: it is
// never in a slot's criteria and never counts in a verdict. The judge gets the request as its answer, so the unknown in the
// request text is what the quote must come from. Only a Yes passes gate 5. A model never writes this text.
export const NECESSITY_CRITERION = deepFreeze({
  id: 'necessity',
  version: 1,
  kind: 'gauge',
  question: 'Is the unknown named in this request necessary to check the named slot criterion?',
});

// ---- Schema language (spec 9.2). A body is checked against a schema node, value by value. ----

// Problems of one schema node. A field entry (isField) also carries a boolean required key.
function validateSchemaNode(node, where, isField = false) {
  if (!isPlainObject(node)) return [`${where}: must be a schema node (a plain object)`];
  const { type } = node;
  if (type === 'event_choice') return [`${where}.type: event_choice is valid only as a slot body`];
  if (typeof type !== 'string' || !Object.hasOwn(NODE_KEYS, type)) {
    return [`${where}.type: must be one of ${Object.keys(NODE_KEYS).join(', ')}`];
  }
  const allowed = isField ? [...NODE_KEYS[type], 'required'] : NODE_KEYS[type];
  const problems = [];
  for (const key of Object.keys(node)) {
    if (allowed.includes(key)) continue;
    problems.push(key === 'free_text'
      ? `${where}.free_text: allowed only on string and non_empty_string nodes`
      : `${where}.${key}: is not a key of a ${type} node`);
  }
  if (isField && typeof node.required !== 'boolean') problems.push(`${where}.required: must be a boolean`);
  if (TEXT_TYPES.includes(type) && Object.hasOwn(node, 'free_text') && typeof node.free_text !== 'boolean') {
    problems.push(`${where}.free_text: must be a boolean`);
  }
  if (type === 'enum' && !(Array.isArray(node.values) && node.values.length > 0 && node.values.every(nonEmpty))) {
    problems.push(`${where}.values: must be a non-empty array of non-empty strings`);
  }
  if (type === 'array') problems.push(...arrayNodeProblems(node, where));
  if (type === 'object') problems.push(...objectNodeProblems(node, where));
  return problems;
}

function arrayNodeProblems(node, where) {
  const problems = validateSchemaNode(node.items, `${where}.items`);
  if (node.min_items !== undefined && !(Number.isInteger(node.min_items) && node.min_items >= 0)) {
    problems.push(`${where}.min_items: must be an integer >= 0`);
  }
  if (node.unique_by !== undefined) {
    const items = node.items;
    if (!nonEmpty(node.unique_by)) {
      problems.push(`${where}.unique_by: must be a non-empty string`);
    } else if (!isPlainObject(items) || items.type !== 'object') {
      problems.push(`${where}.unique_by: is valid only when items is an object`);
    } else if (!isPlainObject(items.fields) || !Object.hasOwn(items.fields, node.unique_by)) {
      problems.push(`${where}.unique_by: must name a field of the items`);
    }
  }
  return problems;
}

function objectNodeProblems(node, where) {
  if (!isPlainObject(node.fields)) return [`${where}.fields: must be a plain object`];
  return Object.keys(node.fields).flatMap((name) => validateSchemaNode(node.fields[name], `${where}.fields.${name}`, true));
}

// Problems of a value against a schema node that already passed validateSchemaNode.
function valueProblems(node, value, path) {
  switch (node.type) {
    case 'string': return typeof value === 'string' ? [] : [`${path}: must be a string`];
    case 'non_empty_string': return nonEmpty(value) ? [] : [`${path}: must be a non-empty string`];
    case 'boolean': return typeof value === 'boolean' ? [] : [`${path}: must be a boolean`];
    case 'integer': return Number.isInteger(value) ? [] : [`${path}: must be an integer`];
    case 'enum': return node.values.includes(value) ? [] : [`${path}: must be one of ${node.values.join(', ')}`];
    case 'array': return arrayValueProblems(node, value, path);
    case 'object': return objectValueProblems(node, value, path);
    default: return [`${path}: unknown schema type`];
  }
}

function arrayValueProblems(node, value, path) {
  if (!Array.isArray(value)) return [`${path}: must be an array`];
  const problems = [];
  const min = node.min_items ?? 0;
  if (value.length < min) problems.push(`${path}: must have at least ${min} item(s)`);
  for (let i = 0; i < value.length; i += 1) {
    problems.push(...valueProblems(node.items, value[i], `${path}[${i}]`));
  }
  if (node.unique_by !== undefined) problems.push(...uniqueProblems(value, node.unique_by, path));
  return problems;
}

// The values of one field must be pairwise different. A Set compares them as SameValueZero: the same as ===,
// except that two NaN values count as equal (NaN fails every field type anyway). An item without the field is skipped.
function uniqueProblems(items, field, path) {
  const problems = [];
  const seen = new Set();
  for (let i = 0; i < items.length; i += 1) {
    const item = items[i];
    if (!isPlainObject(item) || !hasKey(item, field)) continue;
    const value = item[field];
    if (seen.has(value)) problems.push(`${path}[${i}].${field}: duplicate value`);
    else seen.add(value);
  }
  return problems;
}

// A closed object: an undeclared key is a problem, and each required field must be present.
function objectValueProblems(node, value, path) {
  if (!isPlainObject(value)) return [`${path}: must be a plain object`];
  const problems = Object.keys(value)
    .filter((k) => !Object.hasOwn(node.fields, k))
    .map((k) => `${path}.${k}: is not a field of this object`);
  for (const [name, entry] of Object.entries(node.fields)) {
    if (hasKey(value, name)) problems.push(...valueProblems(entry, value[name], `${path}.${name}`));
    else if (entry.required) problems.push(`${path}.${name}: is required`);
  }
  return problems;
}

// Problems of a value against a body schema. The schema is checked first, so a bad schema is reported.
function bodyProblems(schema, value, path) {
  const schemaIssues = validateSchemaNode(schema, 'schema');
  return schemaIssues.length > 0 ? schemaIssues : valueProblems(schema, value, path);
}

export function checkBody(schema, value) {
  return guarded('checkBody', () => {
    if (isPlainObject(schema) && schema.type === 'event_choice') {
      return result(['event_choice has no body schema']);
    }
    return result(bodyProblems(schema, value, 'value'));
  });
}

// ---- Slot definitions (spec 9.2, 9.3, 10.3). ----

// The fixed coach text: its {name} tokens must equal the declared placeholders.
function coachProblems(coach, path) {
  if (!isPlainObject(coach)) return [`${path}: must be a plain object with text and placeholders`];
  const problems = keyProblems(coach, ['text', 'placeholders'], ['text', 'placeholders'], path);
  if (hasKey(coach, 'text') && !nonEmpty(coach.text)) problems.push(`${path}.text: must be a non-empty string`);
  let declared = null;
  if (hasKey(coach, 'placeholders')) {
    const list = coach.placeholders;
    if (!Array.isArray(list)) {
      problems.push(`${path}.placeholders: must be an array of strings`);
    } else {
      declared = [];
      for (let i = 0; i < list.length; i += 1) {
        const name = list[i];
        if (typeof name !== 'string' || !PLACEHOLDER_RE.test(name)) {
          problems.push(`${path}.placeholders[${i}]: must match ${PLACEHOLDER_RE}`);
        } else if (declared.includes(name)) {
          problems.push(`${path}.placeholders[${i}]: duplicate ${name}`);
        } else {
          declared.push(name);
        }
      }
    }
  }
  if (nonEmpty(coach.text) && declared !== null) {
    const used = [...new Set([...coach.text.matchAll(TOKEN_RE)].map((m) => m[1]))];
    for (const token of used) {
      if (!PLACEHOLDER_RE.test(token)) problems.push(`${path}.text: {${token}} must match ${PLACEHOLDER_RE}`);
      else if (!declared.includes(token)) problems.push(`${path}.text: {${token}} is not declared in placeholders`);
    }
    for (const name of declared) {
      if (!used.includes(name)) problems.push(`${path}.placeholders: ${name} is not used in text`);
    }
  }
  return problems;
}

function criterionProblems(c, path) {
  if (!isPlainObject(c)) return [`${path}: must be a plain object`];
  const problems = keyProblems(c, CRITERION_KEYS, CRITERION_REQUIRED, path);
  if (hasKey(c, 'id') && !(typeof c.id === 'string' && ID_RE.test(c.id))) {
    problems.push(`${path}.id: must match ${ID_RE}`);
  }
  if (hasKey(c, 'version') && !(Number.isInteger(c.version) && c.version >= 1)) {
    problems.push(`${path}.version: must be an integer >= 1`);
  }
  if (hasKey(c, 'question') && !(nonEmpty(c.question) && /[.?]$/.test(c.question))) {
    problems.push(`${path}.question: must be a closed question ending in . or ?`);
  }
  if (hasKey(c, 'kind') && c.kind !== 'code' && c.kind !== 'gauge') problems.push(`${path}.kind: must be code or gauge`);
  if (hasKey(c, 'priority') && !(Number.isInteger(c.priority) && c.priority >= 1)) {
    problems.push(`${path}.priority: must be an integer >= 1`);
  }
  if (hasKey(c, 'coach_prompt')) problems.push(...coachProblems(c.coach_prompt, `${path}.coach_prompt`));
  if (c.kind === 'code') {
    if (!hasKey(c, 'check')) problems.push(`${path}.check: is required on a code criterion`);
    else if (!(typeof c.check === 'string' && ID_RE.test(c.check))) problems.push(`${path}.check: must match ${ID_RE}`);
  }
  if (c.kind === 'gauge' && hasKey(c, 'check')) {
    problems.push(`${path}.check: is refused on a gauge criterion (a gauge gives no code verdict)`);
  }
  return [...problems, ...flagProblems(c, path)];
}

function criteriaProblems(criteria, path) {
  if (!Array.isArray(criteria)) return [`${path}: must be an array`];
  if (criteria.length === 0) return [`${path}: must have at least one criterion`];
  const problems = [];
  const ids = [];
  const priorities = [];
  for (let i = 0; i < criteria.length; i += 1) {
    const c = criteria[i];
    const at = `${path}[${i}]`;
    problems.push(...criterionProblems(c, at));
    if (!isPlainObject(c)) continue;
    if (typeof c.id === 'string') {
      if (ids.includes(c.id)) problems.push(`${at}.id: duplicate id ${c.id} in this slot`);
      else ids.push(c.id);
    }
    if (Number.isInteger(c.priority)) {
      if (priorities.includes(c.priority)) problems.push(`${at}.priority: duplicate priority ${c.priority} in this slot`);
      else priorities.push(c.priority);
    }
  }
  // U5 convention from the Navigator's decision D4, not a spec fact: every code criterion has a lower priority
  // number than every gauge criterion of the same slot. It is not spec 10.3 bullet 3, which is about the order
  // of examination (code before gauge), not about priority.
  const priorityOf = (kind) => criteria
    .filter((c) => isPlainObject(c) && c.kind === kind && Number.isInteger(c.priority))
    .map((c) => c.priority);
  const codes = priorityOf('code');
  const gauges = priorityOf('gauge');
  if (codes.length > 0 && gauges.length > 0 && Math.max(...codes) >= Math.min(...gauges)) {
    problems.push(`${path}: every code criterion must have a lower priority number than every gauge criterion (U5 convention)`);
  }
  return problems;
}

function budgetProblems(budget, path) {
  if (!isPlainObject(budget)) return [`${path}: must be a plain object`];
  const problems = keyProblems(budget, BUDGET_KEYS, BUDGET_REQUIRED, path);
  if (hasKey(budget, 'attempts') && !(Number.isInteger(budget.attempts) && budget.attempts >= 1)) {
    problems.push(`${path}.attempts: must be an integer >= 1`);
  }
  for (const key of ['tool_requests', 'user_questions']) {
    if (hasKey(budget, key) && !(Number.isInteger(budget[key]) && budget[key] >= 0)) {
      problems.push(`${path}.${key}: must be an integer >= 0`);
    }
  }
  return [...problems, ...flagProblems(budget, path)];
}

// A slot body is { type: 'event_choice' } (the step is a choice of event) or an object schema.
function bodyDefinitionProblems(body, path) {
  if (!isPlainObject(body)) return [`${path}: must be { type: 'event_choice' } or an object schema`];
  if (body.type === 'event_choice') {
    return Object.keys(body).length === 1 ? [] : [`${path}: event_choice takes no other keys`];
  }
  if (body.type !== 'object') return [`${path}.type: a slot body must be object or event_choice`];
  return validateSchemaNode(body, path);
}

function slotProblems(slot, path) {
  if (!isPlainObject(slot)) return [`${path}: must be a plain object`];
  const problems = keyProblems(slot, SLOT_KEYS, SLOT_KEYS, path);
  if (hasKey(slot, 'body')) problems.push(...bodyDefinitionProblems(slot.body, `${path}.body`));
  if (hasKey(slot, 'criteria')) problems.push(...criteriaProblems(slot.criteria, `${path}.criteria`));
  if (hasKey(slot, 'budget')) problems.push(...budgetProblems(slot.budget, `${path}.budget`));
  return problems;
}

function definitionsProblems(defs) {
  if (!isPlainObject(defs)) return ['definitions: must be a plain object'];
  const problems = keyProblems(defs, ['schema_version', 'slots'], ['schema_version', 'slots'], 'definitions');
  if (hasKey(defs, 'schema_version') && defs.schema_version !== 1) problems.push('definitions.schema_version: must be 1');
  if (!hasKey(defs, 'slots')) return problems;
  const { slots } = defs;
  if (!isPlainObject(slots)) return [...problems, 'definitions.slots: must be a plain object'];
  const names = Object.keys(slots);
  if (names.length === 0) problems.push('definitions.slots: must have at least one slot');
  for (const name of names) {
    if (name.length === 0) problems.push('definitions.slots: slot names must be non-empty strings');
    problems.push(...slotProblems(slots[name], `slots.${name}`));
  }
  return problems;
}

export function validateSlotDefinitions(defs) {
  return guarded('validateSlotDefinitions', () => result(definitionsProblems(defs)));
}

export function getSlotDefinitions() {
  return SLOT_DEFINITIONS;
}

// ---- Envelope reader (spec 7.3, 10.2 bullet 8). The reply is data: only its shape is read. ----

function targetsProblems(targets) {
  const valid = Array.isArray(targets) && Array.from(targets).every(nonEmpty);
  return valid ? [] : ['targets: must be an array of non-empty strings'];
}

// The request reason is read for its shape only: a criterion id and an unknown, both non-empty strings. Whether the criterion
// belongs to this slot is checked at gate 3 of the request, so a request that names another criterion is refused and coached
// there, and is not thrown here (U9; spec 10.3 bullet 14).
function requestReasonProblems(reason, label) {
  if (!isPlainObject(reason)) return [`${label}: must be a plain object with criterion_id and unknown`];
  const problems = keyProblems(reason, ['criterion_id', 'unknown'], ['criterion_id', 'unknown'], label);
  if (hasKey(reason, 'criterion_id') && !nonEmpty(reason.criterion_id)) problems.push(`${label}.criterion_id: must be a non-empty string`);
  if (hasKey(reason, 'unknown') && !nonEmpty(reason.unknown)) problems.push(`${label}.unknown: must be a non-empty string`);
  return problems;
}

// An event_choice body is { event, payload }: the event must be one of the step targets.
function answerProblems(body, slot, targets) {
  if (slot.body.type !== 'event_choice') return bodyProblems(slot.body, body, 'reply.body');
  if (!isPlainObject(body)) return ['reply.body: must be a plain object with event and payload'];
  const problems = keyProblems(body, ['event', 'payload'], ['event', 'payload'], 'reply.body');
  if (hasKey(body, 'event') && !(Array.isArray(targets) && targets.includes(body.event))) {
    problems.push('reply.body.event: must be one of the step targets');
  }
  if (hasKey(body, 'payload') && !isPlainObject(body.payload)) problems.push('reply.body.payload: must be a plain object');
  return problems;
}

function replyProblems(reply, slot, targets) {
  if (!isPlainObject(reply)) return ['reply: must be a plain object'];
  const { kind } = reply;
  if (!ENVELOPE_KINDS.includes(kind)) {
    return ['reply.kind: unknown kind; must be answer, ask_user, tool_request or not_possible'];
  }
  const fields = ENVELOPE_FIELDS[kind];
  const problems = keyProblems(reply, fields, fields, 'reply');
  // A field that is present is checked here. A missing field is reported once, by keyProblems.
  const check = (key, fn) => (hasKey(reply, key) ? fn(reply[key]) : []);
  const text = (key) => check(key, (v) => (nonEmpty(v) ? [] : [`reply.${key}: must be a non-empty string`]));
  const reason = () => check('request_reason', (r) => requestReasonProblems(r, 'reply.request_reason'));
  switch (kind) {
    case 'answer':
      return [...problems, ...check('body', (b) => answerProblems(b, slot, targets))];
    case 'ask_user':
      return [...problems, ...text('question'), ...reason()];
    case 'tool_request':
      return [
        ...problems,
        ...text('tool'),
        ...check('arguments', (a) => (isPlainObject(a) ? [] : ['reply.arguments: must be a plain object'])),
        ...reason(),
      ];
    default: // not_possible
      return [...problems, ...text('reason'), ...text('question')];
  }
}

// The third argument, targets, is read only for an event_choice slot. The reply is read from a copy: the copy is
// validated and returned, never the caller's object. A function or a throwing getter makes the copy throw.
export function readEnvelope(reply, slot, targets = []) {
  return guarded('readEnvelope', () => {
    // A slot that fails validation is reported first; the reply is not read against it.
    const slotIssues = slotProblems(slot, 'slot');
    if (slotIssues.length > 0) return { ok: false, problems: slotIssues };
    const targetIssues = slot.body.type === 'event_choice' ? targetsProblems(targets) : [];
    // A class instance, at any depth, is refused here, before the copy: a copy of it would be plain data.
    if (!isPlainData(reply)) {
      return { ok: false, problems: [...targetIssues, 'reply: must hold only plain objects, arrays and values'] };
    }
    const envelope = structuredClone(reply);
    const problems = [...targetIssues, ...replyProblems(envelope, slot, targets)];
    return problems.length === 0 ? { ok: true, envelope } : { ok: false, problems };
  });
}

// Developer data is checked once, at load. This is the only throw in the module.
const loadCheck = validateSlotDefinitions(SLOT_DEFINITIONS);
if (!loadCheck.ok) throw new Error('slot definitions are invalid: ' + loadCheck.problems.join('; '));
