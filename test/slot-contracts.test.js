import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  ENVELOPE_KINDS,
  NOT_SURE_COACH,
  SLOT_DEFINITIONS,
  checkBody,
  getSlotDefinitions,
  readEnvelope,
  validateSlotDefinitions,
} from '../src/slot-contracts.js';
import { fillCoachText } from '../src/code-criteria.js';

// Spec 7.3, 9.2, 9.3 and 10.2 to 10.3. Every value is built here; no model, file, clock or network is used.
// Tests build copies and never change SLOT_DEFINITIONS.
const SCOPE = 'objective and scope';
const SCOPE_TARGETS = ['task.scope_recorded', 'task.escalated'];
const BUDGET = { attempts: 3, tool_requests: 2, user_questions: 2 };
const COACH = { text: 'Fix {id}.', placeholders: ['id'] };

const ok = (defs) => validateSlotDefinitions(defs).ok;
const copy = () => structuredClone(SLOT_DEFINITIONS);
const planSlot = () => structuredClone(SLOT_DEFINITIONS.slots.plan);
const scopeSlot = () => structuredClone(SLOT_DEFINITIONS.slots[SCOPE]);
const slotNamed = (name) => structuredClone(SLOT_DEFINITIONS.slots[name]);
const drop = (obj, key) => {
  const out = { ...obj };
  delete out[key];
  return out;
};
// A one-slot definition set around the given criteria.
const withCriteria = (criteria) => ({
  schema_version: 1,
  slots: { s: { body: { type: 'event_choice' }, criteria, budget: { ...BUDGET } } },
});
const codeCriterion = (over = {}) => ({
  id: 'a_code', version: 1, question: 'Is it closed?', kind: 'code', priority: 1, check: 'a_check', coach_prompt: COACH, ...over,
});
const gaugeCriterion = (over = {}) => ({
  id: 'a_gauge', version: 1, question: 'Is it closed?', kind: 'gauge', priority: 2, coach_prompt: COACH, ...over,
});

// Spec 9.3 table for the plan slot: id, kind, priority and the coach text with each token written as {name}. The two
// gauge texts that named {id} are the U7 version 2 texts: a verdict carries no item id (see src/slot-contracts.js).
const PLAN_CRITERIA = [
  ['plan_files_in_graph', 'code', 1, 'These files do not exist: {list}. Use only files from the context pack.'],
  ['plan_criteria_covered', 'code', 2, 'No work item covers: {list}. Add a work item or tell why not.'],
  ['plan_no_cycles', 'code', 3, 'This cycle exists: {list}. Remove one dependency.'],
  ['plan_ontology_consistent', 'code', 4, 'This contradiction exists: {justification}. Correct it.'],
  ['plan_verifiable', 'gauge', 5, 'A work item has no verification: {reason}. Quoted: {quote}. Name a test or a check.'],
  ['plan_single_purpose', 'gauge', 6, 'A work item has two purposes: {reason}. Quoted: {quote}. Divide it.'],
  ['plan_no_extra_scope', 'gauge', 7, 'This is not in the requirements: {quote}. Remove it or ask the user.'],
];

// One valid reply of each kind for a slot. Each request reason names a criterion of that slot.
const REPLY_FOR = {
  plan: {
    answer: { kind: 'answer', body: { workItems: [{ id: 'w1', objective: 'Add the helper', files: [], dependsOn: [], covers: [] }] } },
    ask_user: { kind: 'ask_user', question: 'Which file holds the helper?', request_reason: { criterion_id: 'plan_verifiable', unknown: 'file name' } },
    tool_request: { kind: 'tool_request', tool: 'locate', arguments: { name: 'helper' }, request_reason: { criterion_id: 'plan_files_in_graph', unknown: 'file of the helper' } },
    not_possible: { kind: 'not_possible', reason: 'The requirements name no file.', question: 'Which file holds the helper?' },
  },
  [SCOPE]: {
    answer: { kind: 'answer', body: { event: 'task.scope_recorded', payload: {} } },
    ask_user: { kind: 'ask_user', question: 'Is the reason in the case file?', request_reason: { criterion_id: 'scope_reason_from_case_file', unknown: 'reason' } },
    tool_request: { kind: 'tool_request', tool: 'locate', arguments: { name: 'reason' }, request_reason: { criterion_id: 'scope_reason_from_case_file', unknown: 'reason' } },
    not_possible: { kind: 'not_possible', reason: 'The case file has no reason.', question: 'What is the reason?' },
  },
};

// Each row: a label, the slot name, and a reply that must be refused.
const REFUSED = [
  ['a tool_request whose arguments is a string', 'plan', {
    kind: 'tool_request', tool: 'locate', arguments: 'name', request_reason: { criterion_id: 'plan_files_in_graph', unknown: 'file' },
  }],
  ['a tool_request whose arguments is an array', 'plan', {
    kind: 'tool_request', tool: 'locate', arguments: ['name'], request_reason: { criterion_id: 'plan_files_in_graph', unknown: 'file' },
  }],
  ['a tool_request with an empty tool', 'plan', {
    kind: 'tool_request', tool: '', arguments: { name: 'helper' }, request_reason: { criterion_id: 'plan_files_in_graph', unknown: 'file' },
  }],
  ['a request_reason with an extra key', 'plan', {
    kind: 'ask_user', question: 'Which file?', request_reason: { criterion_id: 'plan_verifiable', unknown: 'file', extra: 'x' },
  }],
  ['a request_reason with an empty unknown', 'plan', {
    kind: 'ask_user', question: 'Which file?', request_reason: { criterion_id: 'plan_verifiable', unknown: '' },
  }],
  ['a request_reason that is a string', 'plan', {
    kind: 'ask_user', question: 'Which file?', request_reason: 'plan_verifiable',
  }],
  ['an event_choice payload that is an array', SCOPE, {
    kind: 'answer', body: { event: 'task.scope_recorded', payload: [] },
  }],
  ['an event_choice body with no event key', SCOPE, {
    kind: 'answer', body: { payload: {} },
  }],
  ['a not_possible with no question key', 'plan', { kind: 'not_possible', reason: 'The requirements name no file.' }],
  ['an unknown kind', 'plan', { kind: 'maybe', body: { workItems: [] } }],
  ['a kind that is not a string', 'plan', { kind: 1, body: { workItems: [] } }],
  ['a reply that is null', 'plan', null],
  ['a reply that is an array', 'plan', []],
  ['a reply that is a string', 'plan', 'answer'],
  ['a reply that is a number', 'plan', 42],
  ['an extra field', 'plan', { ...REPLY_FOR.plan.answer, extra: 1 }],
  ['a missing body', 'plan', { kind: 'answer' }],
  ['a plan body with a duplicate work item id', 'plan', {
    kind: 'answer', body: { workItems: [{ id: 'w1', objective: 'a' }, { id: 'w1', objective: 'b' }] },
  }],
  ['an empty reason', 'plan', { kind: 'not_possible', reason: '', question: 'Which file?' }],
  ['an empty question', 'plan', { kind: 'ask_user', question: '', request_reason: { criterion_id: 'plan_verifiable', unknown: 'file' } }],
  ['a missing request_reason', 'plan', { kind: 'ask_user', question: 'Which file?' }],
  ['an empty criterion_id in the request_reason', 'plan', {
    kind: 'ask_user', question: 'Which file?', request_reason: { criterion_id: '', unknown: 'file' },
  }],
  ['an event not in the targets', SCOPE, { kind: 'answer', body: { event: 'task.merged', payload: {} } }],
  ['an event_choice body with an extra key', SCOPE, {
    kind: 'answer', body: { event: 'task.scope_recorded', payload: {}, extra: 1 },
  }],
];

// Each row: a label and a function that builds a fresh definition set which validateSlotDefinitions must refuse.
const withBudget = (budget) => {
  const d = withCriteria([codeCriterion()]);
  d.slots.s.budget = budget;
  return d;
};
const DEFINITION_REFUSED = [
  ['a criterion id that breaks the pattern', () => withCriteria([codeCriterion({ id: 'Bad-Id' })])],
  ['a criterion with version 0', () => withCriteria([codeCriterion({ version: 0 })])],
  ['a criterion with a kind that is neither code nor gauge', () => withCriteria([codeCriterion({ kind: 'other' })])],
  ['a criterion with priority 0', () => withCriteria([codeCriterion({ priority: 0 })])],
  ['a seed flag that is not a boolean', () => withCriteria([gaugeCriterion({ seed: 'yes' })])],
  ['a needs_user_review flag that is not a boolean', () => withCriteria([gaugeCriterion({ needs_user_review: 'yes' })])],
  ['a code check that breaks the id pattern', () => withCriteria([codeCriterion({ check: 'Bad Check' })])],
  ['a coach placeholder that breaks the pattern', () => withCriteria([
    codeCriterion({ coach_prompt: { text: 'Fix {Bad}.', placeholders: ['Bad'] } }),
  ])],
  ['a coach placeholder declared twice', () => withCriteria([
    codeCriterion({ coach_prompt: { text: 'Fix {id}.', placeholders: ['id', 'id'] } }),
  ])],
  ['a criterion with no question', () => withCriteria([drop(codeCriterion(), 'question')])],
  ['a budget with an unknown key', () => withBudget({ ...BUDGET, extra: 1 })],
  ['a schema node with min_items -1', () => {
    const d = copy();
    d.slots.requirements.body.fields.requirements.min_items = -1;
    return d;
  }],
  ['an array whose unique_by names a field the items do not declare', () => {
    const d = copy();
    d.slots.requirements.body.fields.requirements.unique_by = 'missing';
    return d;
  }],
  ['an enum schema node with an empty values list', () => {
    const d = copy();
    d.slots.requirements.body.fields.colour = { type: 'enum', required: false, values: [] };
    return d;
  }],
];

describe('10.2 bullet 7 (each slot has a body, criteria and a budget; the validator refuses a missing part)', () => {
  it('the three slots exist, and each has a body', () => {
    assert.deepEqual(Object.keys(SLOT_DEFINITIONS.slots).sort(), ['objective and scope', 'plan', 'requirements']);
    for (const slot of Object.values(SLOT_DEFINITIONS.slots)) assert.ok(slot.body);
  });

  it('the requirements and plan bodies are object schemas, and the objective and scope body is event_choice', () => {
    assert.equal(SLOT_DEFINITIONS.slots.requirements.body.type, 'object');
    assert.equal(SLOT_DEFINITIONS.slots.plan.body.type, 'object');
    assert.deepEqual(SLOT_DEFINITIONS.slots[SCOPE].body, { type: 'event_choice' });
  });

  it('a slot missing body, criteria or budget is refused (one case each)', () => {
    for (const key of ['body', 'criteria', 'budget']) {
      const d = copy();
      delete d.slots.plan[key];
      const r = validateSlotDefinitions(d);
      assert.equal(r.ok, false, key);
      assert.ok(r.problems.some((p) => p.includes(key)), `${key} is named in ${r.problems.join('; ')}`);
    }
  });

  it('the definition has exactly schema_version 1 and its slots, and at least one slot', () => {
    const wrongVersion = { ...copy(), schema_version: 2 };
    assert.equal(ok(wrongVersion), false);
    assert.equal(ok({ ...copy(), slots: {} }), false);
    assert.equal(ok({ ...copy(), extra: 1 }), false);
  });
});

describe('10.2 bullet 8 (each reply is one envelope, and code reads it)', () => {
  it('one valid reply of each kind is read for the plan slot and for the objective and scope slot', () => {
    for (const name of ['plan', SCOPE]) {
      for (const kind of ENVELOPE_KINDS) {
        const reply = REPLY_FOR[name][kind];
        assert.deepEqual(readEnvelope(reply, slotNamed(name), SCOPE_TARGETS), { ok: true, envelope: reply }, `${name} ${kind}`);
      }
    }
  });

  for (const [label, name, reply] of REFUSED) {
    it(`refuses ${label}`, () => {
      assert.equal(readEnvelope(reply, slotNamed(name), SCOPE_TARGETS).ok, false);
    });
  }

  it('reads a request_reason that names a criterion outside the slot: membership is checked at gate 3, not here (U9)', () => {
    const outside = { kind: 'ask_user', question: 'Which file?', request_reason: { criterion_id: 'no_such_criterion', unknown: 'file' } };
    assert.equal(readEnvelope(outside, planSlot()).ok, true);
    const otherSlot = { kind: 'ask_user', question: 'Is it?', request_reason: { criterion_id: 'plan_verifiable', unknown: 'x' } };
    assert.equal(readEnvelope(otherSlot, scopeSlot(), SCOPE_TARGETS).ok, true);
  });

  it('refuses targets that is not an array of non-empty strings, for the event_choice slot', () => {
    assert.equal(readEnvelope(REPLY_FOR[SCOPE].answer, scopeSlot(), 'task.scope_recorded').ok, false);
    assert.equal(readEnvelope(REPLY_FOR[SCOPE].answer, scopeSlot(), ['']).ok, false);
  });

  it('an answer for an object-body slot passes with no third argument, and its targets are not read', () => {
    assert.equal(readEnvelope(REPLY_FOR.plan.answer, planSlot()).ok, true);
    assert.equal(readEnvelope(REPLY_FOR.plan.answer, planSlot(), 'task.scope_recorded').ok, true);
    assert.equal(readEnvelope(REPLY_FOR.plan.answer, planSlot(), ['']).ok, true);
  });

  it('a valid answer for the requirements slot passes with no third argument', () => {
    const body = { requirements: [{ id: 'r1', text: 'The page loads.' }] };
    assert.equal(readEnvelope({ kind: 'answer', body }, slotNamed('requirements')).ok, true);
  });

  it('the envelope is a copy, not the caller object', () => {
    const reply = structuredClone(REPLY_FOR.plan.answer);
    const r = readEnvelope(reply, planSlot());
    assert.equal(r.ok, true);
    assert.notEqual(r.envelope, reply);
  });

  it('a reply holding a function is refused, not thrown, and the problem names the copy error', () => {
    const r = readEnvelope({ kind: 'answer', body: { text: () => 'x' } }, planSlot());
    assert.equal(r.ok, false);
    assert.match(r.problems.join('; '), /could not be read \(DataCloneError\)/);
    const asked = { kind: 'ask_user', question: () => 'x', request_reason: { criterion_id: 'plan_verifiable', unknown: 'file' } };
    assert.equal(readEnvelope(asked, planSlot()).ok, false);
  });

  it('a reply holding a getter that throws is refused, not thrown', () => {
    const reply = {
      kind: 'ask_user',
      get question() { throw new Error('getter'); },
      request_reason: { criterion_id: 'plan_verifiable', unknown: 'file' },
    };
    assert.equal(readEnvelope(reply, planSlot()).ok, false);
  });

  it('a reply holding a non-plain object (a Map) at any depth is refused, as a reply is plain data', () => {
    const reply = { kind: 'answer', body: { event: 'task.scope_recorded', payload: { at: new Map() } } };
    assert.equal(readEnvelope(reply, scopeSlot(), SCOPE_TARGETS).ok, false);
  });

  it('the kinds are exactly the four envelope kinds, frozen', () => {
    assert.deepEqual([...ENVELOPE_KINDS], ['answer', 'ask_user', 'tool_request', 'not_possible']);
    assert.ok(Object.isFrozen(ENVELOPE_KINDS));
  });

  it('never throws on odd input (undefined, a null-prototype object, a class instance, a throwing Proxy) and returns ok false', () => {
    const throwing = new Proxy({}, { get() { throw new Error('trap'); } });
    class Reply {
      constructor() {
        this.kind = 'answer';
        this.body = { workItems: [] };
      }
    }
    const odd = [undefined, Object.assign(Object.create(null), { kind: 'answer' }), new Reply(), throwing, 'answer', 3, [], () => {}];
    for (const reply of odd) {
      for (const slot of [undefined, null, {}, planSlot()]) {
        assert.equal(readEnvelope(reply, slot, []).ok, false);
      }
    }
    assert.equal(checkBody(throwing, 1).ok, false);
    assert.equal(validateSlotDefinitions(throwing).ok, false);
  });
});

describe('10.2 bullet 9 (the same validators for all providers; the module is pure)', () => {
  const source = readFileSync(new URL('../src/slot-contracts.js', import.meta.url), 'utf8');

  it('the source has no import statement', () => {
    assert.ok(!/\bimport\b/.test(source));
  });

  it('the source names no model provider', () => {
    assert.ok(!/anthropic|openai|claude|gemini|ollama|llama|mistral/i.test(source));
  });

  it('the source uses no clock, randomness, I/O, eval or network', () => {
    const forbidden = [
      'Date', 'Math.random', 'node:', 'readFile', 'process', 'eval(', 'Function(', 'fetch(',
      'require(', 'console', 'globalThis', 'performance', 'setTimeout',
    ];
    for (const word of forbidden) assert.ok(!source.includes(word), `${word} must not appear in the module`);
  });
});

describe('10.3 bullet 1 (each slot criterion has an identifier, a version, a kind, a priority and a coach prompt)', () => {
  it('a valid criterion passes, and removing any one of the five fields fails', () => {
    assert.equal(ok(withCriteria([codeCriterion()])), true);
    for (const key of ['id', 'version', 'kind', 'priority', 'coach_prompt']) {
      assert.equal(ok(withCriteria([drop(codeCriterion(), key)])), false, key);
    }
  });
});

describe('10.3 bullet 2 (each slot criterion is a closed question)', () => {
  it('an empty question and a question with no final . or ? are refused', () => {
    for (const question of ['', 'Is it closed', 'Is it closed. Maybe']) {
      assert.equal(ok(withCriteria([codeCriterion({ question })])), false, JSON.stringify(question));
    }
  });

  it('a question that ends with ? is accepted', () => {
    assert.equal(ok(withCriteria([codeCriterion({ question: 'Is it closed?' })])), true);
  });
});

describe('10.3 bullet 4 (the gauge never gives a verdict for a code criterion)', () => {
  it('a gauge criterion with a check is refused', () => {
    assert.equal(ok(withCriteria([gaugeCriterion({ check: 'a_check' })])), false);
  });

  it('a code criterion without a check is refused', () => {
    assert.equal(ok(withCriteria([drop(codeCriterion(), 'check')])), false);
  });
});

describe('10.3 coach prompts are fixed texts (the engine fills them, a reply does not write them)', () => {
  it('an undeclared token in the coach text is refused', () => {
    const coach_prompt = { text: 'Fix {id} and {reason}.', placeholders: ['id'] };
    assert.equal(ok(withCriteria([codeCriterion({ coach_prompt })])), false);
  });

  it('a declared placeholder that the text does not use is refused', () => {
    const coach_prompt = { text: 'Fix {id}.', placeholders: ['id', 'reason'] };
    assert.equal(ok(withCriteria([codeCriterion({ coach_prompt })])), false);
  });

  it('a coach prompt written as a plain string is refused', () => {
    assert.equal(ok(withCriteria([codeCriterion({ coach_prompt: 'Fix it.' })])), false);
  });
});

describe('priority (U5 convention from Navigator decision D4: a code criterion has a lower priority number than every gauge criterion; priority and id are unique in a slot)', () => {
  it('a gauge with priority 1 and a code with priority 2 are refused, and the reverse order passes', () => {
    assert.equal(ok(withCriteria([gaugeCriterion({ priority: 1 }), codeCriterion({ priority: 2 })])), false);
    assert.equal(ok(withCriteria([codeCriterion({ priority: 1 }), gaugeCriterion({ priority: 2 })])), true);
  });

  it('a duplicate priority in a slot is refused', () => {
    const twoGauges = [gaugeCriterion({ id: 'g1', priority: 2 }), gaugeCriterion({ id: 'g2', priority: 2 })];
    assert.equal(ok(withCriteria(twoGauges)), false);
  });

  it('a duplicate id in a slot is refused', () => {
    const twoGauges = [gaugeCriterion({ priority: 2 }), gaugeCriterion({ priority: 3 })];
    assert.equal(ok(withCriteria(twoGauges)), false);
  });
});

describe('10.3 budget (each slot has a budget for attempts, tool requests and questions to the user)', () => {
  it('attempts 0, negative tool requests and a missing field are refused; the shipped budget passes', () => {
    assert.equal(ok(withBudget({ ...BUDGET, attempts: 0 })), false);
    assert.equal(ok(withBudget({ ...BUDGET, tool_requests: -1 })), false);
    assert.equal(ok(withBudget(drop(BUDGET, 'user_questions'))), false);
    assert.equal(ok(copy()), true);
  });
});

describe('definition refusals (spec 9.2, 10.3): each row is refused by validateSlotDefinitions', () => {
  for (const [label, build] of DEFINITION_REFUSED) {
    it(`refuses ${label}`, () => {
      assert.equal(validateSlotDefinitions(build()).ok, false);
    });
  }
});

describe('10.3 last bullet (the slot criteria and coach prompts are data: frozen and JSON-serializable)', () => {
  it('SLOT_DEFINITIONS survives a JSON round trip unchanged', () => {
    assert.deepEqual(JSON.parse(JSON.stringify(SLOT_DEFINITIONS)), SLOT_DEFINITIONS);
  });

  it('nested objects and arrays are frozen', () => {
    const plan = SLOT_DEFINITIONS.slots.plan;
    const frozen = [
      SLOT_DEFINITIONS, SLOT_DEFINITIONS.slots, plan, plan.criteria, plan.criteria[0],
      plan.criteria[0].coach_prompt, plan.criteria[0].coach_prompt.placeholders, plan.budget,
      plan.body.fields.workItems.items.fields.id,
    ];
    for (const value of frozen) assert.ok(Object.isFrozen(value));
  });

  it('getSlotDefinitions returns the same frozen object, and it validates', () => {
    assert.equal(getSlotDefinitions(), SLOT_DEFINITIONS);
    assert.ok(Object.isFrozen(getSlotDefinitions()));
    assert.equal(validateSlotDefinitions(getSlotDefinitions()).ok, true);
  });
});

describe('9.3 example (the plan slot criteria: code 1 to 4, gauge 5 to 7)', () => {
  it('the seven plan criteria have the ids, kinds and priorities of the spec', () => {
    const got = SLOT_DEFINITIONS.slots.plan.criteria.map((c) => [c.id, c.kind, c.priority]);
    assert.deepEqual(got, PLAN_CRITERIA.map((row) => row.slice(0, 3)));
  });

  it('each coach prompt text is the 9.3 text, with the tokens written as {name}', () => {
    const texts = SLOT_DEFINITIONS.slots.plan.criteria.map((c) => c.coach_prompt.text);
    assert.deepEqual(texts, PLAN_CRITERIA.map((row) => row[3]));
  });

  it('the plan criteria carry no seed flag', () => {
    assert.ok(SLOT_DEFINITIONS.slots.plan.criteria.every((c) => !('seed' in c)));
  });

  it('the three budgets (plan, requirements, scope) and the requirements_testable and scope_reason_from_case_file criteria carry seed true and needs_user_review true', () => {
    for (const name of ['plan', 'requirements', SCOPE]) {
      const { budget } = SLOT_DEFINITIONS.slots[name];
      assert.equal(budget.seed, true, `${name} budget seed`);
      assert.equal(budget.needs_user_review, true, `${name} budget needs_user_review`);
    }
    const flagged = [
      SLOT_DEFINITIONS.slots.requirements.criteria.find((c) => c.id === 'requirements_testable'),
      SLOT_DEFINITIONS.slots[SCOPE].criteria.find((c) => c.id === 'scope_reason_from_case_file'),
    ];
    for (const c of flagged) {
      assert.ok(c, 'the criterion exists');
      assert.equal(c.seed, true, `${c.id} seed`);
      assert.equal(c.needs_user_review, true, `${c.id} needs_user_review`);
    }
  });
});

describe('9.2 free text (a field marked free_text is text; the mark is allowed only on text nodes)', () => {
  it('the objective and the text fields carry free_text true', () => {
    assert.equal(SLOT_DEFINITIONS.slots.plan.body.fields.workItems.items.fields.objective.free_text, true);
    assert.equal(SLOT_DEFINITIONS.slots.requirements.body.fields.requirements.items.fields.text.free_text, true);
  });

  it('free_text on an integer node is refused, and it is the only problem in an otherwise valid definition', () => {
    const d = copy();
    d.slots.requirements.body.fields.count = { type: 'integer', required: false, free_text: true };
    const r = validateSlotDefinitions(d);
    assert.equal(r.ok, false);
    assert.equal(r.problems.length, 1);
    assert.ok(r.problems[0].includes('free_text'), r.problems[0]);
  });
});

describe('9.2 schema walker (checkBody): closed objects, required fields, min_items, unique_by, event_choice', () => {
  const PLAN_BODY = SLOT_DEFINITIONS.slots.plan.body;
  const REQ_BODY = SLOT_DEFINITIONS.slots.requirements.body;

  it('a closed object refuses an extra key', () => {
    assert.equal(checkBody(PLAN_BODY, { workItems: [], extra: 1 }).ok, false);
  });

  it('a required field refuses a missing key', () => {
    assert.equal(checkBody(PLAN_BODY, {}).ok, false);
    assert.equal(checkBody(REQ_BODY, {}).ok, false);
  });

  it('min_items refuses an empty array when it is 1, and accepts one when it is 0 (the plan body)', () => {
    assert.equal(checkBody(REQ_BODY, { requirements: [] }).ok, false);
    assert.equal(checkBody(PLAN_BODY, { workItems: [] }).ok, true);
  });

  it('unique_by refuses two items with the same id', () => {
    const r = checkBody(PLAN_BODY, { workItems: [{ id: 'w1', objective: 'a' }, { id: 'w1', objective: 'b' }] });
    assert.equal(r.ok, false);
    assert.match(r.problems.join('; '), /id: duplicate value/);
  });

  it('event_choice given to checkBody is refused with its reason', () => {
    assert.deepEqual(checkBody({ type: 'event_choice' }, {}), { ok: false, problems: ['event_choice has no body schema'] });
  });

  it('an invalid schema node is reported as a problem, not thrown', () => {
    assert.equal(checkBody({ type: 'integer', free_text: true }, 1).ok, false);
    assert.equal(checkBody({ type: 'nope' }, 1).ok, false);
  });

  it('a valid requirements body passes checkBody', () => {
    assert.equal(checkBody(REQ_BODY, { requirements: [{ id: 'r1', text: 'The page loads.' }] }).ok, true);
  });

  it('the walker accepts a valid enum value and refuses one that is not in the list', () => {
    const colour = { type: 'enum', values: ['red', 'green'] };
    assert.equal(checkBody(colour, 'red').ok, true);
    assert.equal(checkBody(colour, 'blue').ok, false);
  });

  it('the walker accepts true as a boolean and refuses the string yes', () => {
    assert.equal(checkBody({ type: 'boolean' }, true).ok, true);
    assert.equal(checkBody({ type: 'boolean' }, 'yes').ok, false);
  });

  it('the walker accepts the integer 3 and refuses 3.5', () => {
    assert.equal(checkBody({ type: 'integer' }, 3).ok, true);
    assert.equal(checkBody({ type: 'integer' }, 3.5).ok, false);
  });
});

describe('10.2 bullet 7 (the plan body agrees with planProblem in src/engine.js)', () => {
  // planProblem is private to engine.js, so the expected column is written by hand from its rules.
  // planProblem checks files, dependsOn and covers too (since U6). It does not refuse an extra field: see the known
  // divergence below.
  const PLAN_BODY = SLOT_DEFINITIONS.slots.plan.body;
  const rows = [
    ['workItems is not an array', { workItems: 'w1' }, false],
    ['workItems is missing', {}, false],
    ['an item is not a plain object', { workItems: ['w1'] }, false],
    ['an item has no id', { workItems: [{ objective: 'a' }] }, false],
    ['an item has an empty id', { workItems: [{ id: '', objective: 'a' }] }, false],
    ['an item has a non-string objective', { workItems: [{ id: 'w1', objective: 3 }] }, false],
    ['an item has no objective', { workItems: [{ id: 'w1' }] }, false],
    ['two items share an id', { workItems: [{ id: 'w1', objective: 'a' }, { id: 'w1', objective: 'b' }] }, false],
    ['an empty array', { workItems: [] }, true],
    ['an item has no files', { workItems: [{ id: 'w1', objective: 'a', dependsOn: [], covers: [] }] }, false],
    ['an item has no dependsOn', { workItems: [{ id: 'w1', objective: 'a', files: [], covers: [] }] }, false],
    ['an item has no covers', { workItems: [{ id: 'w1', objective: 'a', files: [], dependsOn: [] }] }, false],
    ['an item with three empty arrays', { workItems: [{ id: 'w1', objective: 'a', files: [], dependsOn: [], covers: [] }] }, true],
    ['one valid item', { workItems: [{ id: 'w1', objective: 'a', files: ['src/a.js'], dependsOn: [], covers: ['r1'] }] }, true],
  ];
  for (const [label, value, expected] of rows) {
    it(`${label}: checkBody agrees (${expected ? 'pass' : 'fail'})`, () => {
      assert.equal(checkBody(PLAN_BODY, value).ok, expected);
    });
  }

  it('KNOWN DIVERGENCE (closed objects, recorded in the PR): an item with an extra field is refused by the walker and accepted by planProblem', () => {
    assert.equal(checkBody(PLAN_BODY, { workItems: [{ id: 'w1', objective: 'a', extra: 1 }] }).ok, false);
  });

  it('an item with an extra field is refused even when it has the three new keys', () => {
    const item = { id: 'w1', objective: 'a', files: [], dependsOn: [], covers: [], extra: 1 };
    assert.equal(checkBody(PLAN_BODY, { workItems: [item] }).ok, false);
  });
});

describe('plan work item fields: files, dependsOn and covers are required arrays of non-empty strings', () => {
  const PLAN_BODY = SLOT_DEFINITIONS.slots.plan.body;
  const KEYS = ['files', 'dependsOn', 'covers'];
  const WORK_ITEM = { id: 'w1', objective: 'Add the helper', files: ['src/helper.js'], dependsOn: [], covers: ['r1'] };
  const withItem = (over) => ({ workItems: [{ ...WORK_ITEM, ...over }] });
  const answerWith = (body) => ({ kind: 'answer', body });

  it('each field is a required array of non-empty strings, with no min_items and no unique_by', () => {
    const fields = PLAN_BODY.fields.workItems.items.fields;
    for (const key of KEYS) {
      assert.deepEqual(fields[key], { type: 'array', required: true, items: { type: 'non_empty_string' } }, key);
    }
  });

  for (const key of KEYS) {
    it(`a work item without ${key} is refused by checkBody and by readEnvelope`, () => {
      const body = { workItems: [drop(WORK_ITEM, key)] };
      const r = checkBody(PLAN_BODY, body);
      assert.equal(r.ok, false);
      assert.ok(r.problems.includes(`value.workItems[0].${key}: is required`), r.problems.join('; '));
      const e = readEnvelope(answerWith(body), planSlot());
      assert.equal(e.ok, false);
      assert.ok(e.problems.includes(`reply.body.workItems[0].${key}: is required`), e.problems.join('; '));
    });
  }

  it('an entry that is not a non-empty string is refused in each field, and a field that is not an array is refused', () => {
    for (const key of KEYS) {
      for (const bad of [[''], [3], [null], 'src/helper.js']) {
        assert.equal(checkBody(PLAN_BODY, withItem({ [key]: bad })).ok, false, `${key} ${JSON.stringify(bad)}`);
      }
    }
  });

  it('empty arrays for all three are accepted, by checkBody and by readEnvelope', () => {
    const empty = withItem({ files: [], dependsOn: [], covers: [] });
    assert.equal(checkBody(PLAN_BODY, empty).ok, true);
    assert.equal(readEnvelope(answerWith(empty), planSlot()).ok, true);
  });

  it('non-empty lists of strings are accepted in each field', () => {
    const full = withItem({ files: ['a.js', 'b.js'], dependsOn: ['w0'], covers: ['r1', 'r2'] });
    assert.equal(checkBody(PLAN_BODY, full).ok, true);
  });
});

// U7 (spec 9.1, 9.3, 10.3 bullets 5 to 9): a gauge verdict carries a reason and a quote, and no item id, so every gauge
// coach text fills from those two values only. The texts that named {id} are version 2.
describe('U7 gauge coach texts (spec 9.3, 10.3 bullets 8 and 9): filled from the verdict, never from an id', () => {
  const gaugeCriteria = Object.values(SLOT_DEFINITIONS.slots).flatMap((slot) => slot.criteria.filter((c) => c.kind === 'gauge'));
  const tokensOf = (text) => [...new Set([...text.matchAll(/\{([^{}]*)\}/g)].map((m) => m[1]))].sort();

  it('every gauge criterion declares only the placeholders reason and quote, and its text uses only those', () => {
    assert.ok(gaugeCriteria.length > 0);
    for (const c of gaugeCriteria) {
      const allowed = c.coach_prompt.placeholders.every((p) => p === 'reason' || p === 'quote');
      assert.ok(allowed, `${c.id} declares ${c.coach_prompt.placeholders.join(', ')}`);
      assert.deepEqual(tokensOf(c.coach_prompt.text), [...c.coach_prompt.placeholders].sort(), `${c.id} tokens`);
    }
  });

  it('the three criteria that used {id} are version 2, and the two that did not stay version 1', () => {
    const version = (id) => gaugeCriteria.find((c) => c.id === id).version;
    assert.equal(version('requirements_testable'), 2);
    assert.equal(version('plan_verifiable'), 2);
    assert.equal(version('plan_single_purpose'), 2);
    assert.equal(version('plan_no_extra_scope'), 1);
    assert.equal(version('scope_reason_from_case_file'), 1);
  });

  it('each gauge coach text fills from a verdict reason and quote, with no token left over', () => {
    for (const c of gaugeCriteria) {
      const out = fillCoachText(c.coach_prompt, { reason: 'the reason', quote: 'the quote' });
      assert.equal(out.includes('{'), false, `${c.id} leaves a token: ${out}`);
    }
  });

  it('NOT_SURE_COACH has one placeholder, reason, and its text uses only that token; it is frozen', () => {
    assert.deepEqual(NOT_SURE_COACH.placeholders, ['reason']);
    assert.deepEqual(tokensOf(NOT_SURE_COACH.text), ['reason']);
    assert.equal(Object.isFrozen(NOT_SURE_COACH), true);
  });

  it('NOT_SURE_COACH fills with the reason alone', () => {
    assert.equal(
      fillCoachText(NOT_SURE_COACH, { reason: 'no quote from the answer was given' }),
      'The check could not confirm this criterion: no quote from the answer was given. Rewrite the answer and quote the exact words that meet it.',
    );
  });
});
