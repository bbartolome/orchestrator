import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  CONTENT_CLASSES,
  GUARDED_ARTEFACTS,
  MODEL_ROLES,
  REASONING_KEYS,
  canChange,
  checkEgress,
  checkNoSecrets,
  stripReasoning,
  toPlainData,
} from '../src/data-control.js';

// U17 data control (spec 10.7 bullets 5 to 8). Each behaviour of the pure module is pinned here. No I/O, no network, no model call.
// The secret-looking values are built at run time from fragments, and each one is synthetic.

const DEPTH_MESSAGE = 'value is nested too deeply to be read as plain data';
const ALL = ['repository', 'user', 'case'];
const FULL_SETTING = { cloud: ALL };

const FIXTURES = {
  privateKeyBlock: ['-----BEGIN ', 'RSA ', 'PRIVATE KEY-----'].join(''),
  awsAccessId: 'AK' + 'IA' + 'A'.repeat(16),
  githubPersonal: 'gh' + 'p_' + 'a'.repeat(36),
  githubFineGrained: 'github' + '_pat_' + 'B'.repeat(22),
  skStyle: 'sk' + '-' + 'c'.repeat(20),
  xoxStyle: 'xox' + 'b-' + '0123456789',
  jwtStyle: 'eyJ' + 'a'.repeat(10) + '.' + 'b'.repeat(10) + '.' + 'c'.repeat(10),
};

// The name that the value scan reports for each fixture (U17 decision P3).
const FIXTURE_PATTERN = {
  privateKeyBlock: 'private_key',
  awsAccessId: 'aws_access_key',
  githubPersonal: 'github_token',
  githubFineGrained: 'github_pat',
  skStyle: 'api_key_sk',
  xoxStyle: 'slack_token',
  jwtStyle: 'jwt',
};

const wrapObjects = (leaf, levels) => {
  let v = leaf;
  for (let i = 0; i < levels; i++) v = { n: v };
  return v;
};

const wrapArrays = (leaf, levels) => {
  let v = leaf;
  for (let i = 0; i < levels; i++) v = [v];
  return v;
};

// ---- Exported constants ----

test('the exported lists have the names and order the spec gives, and they are frozen', () => {
  assert.deepEqual(MODEL_ROLES, ['triage', 'gauge', 'propose', 'code']);
  assert.deepEqual(CONTENT_CLASSES, ['repository', 'user', 'case']);
  assert.deepEqual(REASONING_KEYS, [
    'reasoning',
    'reasoning_text',
    'reasoning_content',
    'chain_of_thought',
    'cot',
    'thinking',
    'thoughts',
    'scratchpad',
  ]);
  assert.deepEqual(GUARDED_ARTEFACTS, ['ontology', 'policy_rules', 'slot_criteria', 'coach_prompts']);
  for (const list of [MODEL_ROLES, CONTENT_CLASSES, REASONING_KEYS, GUARDED_ARTEFACTS]) {
    assert.ok(Object.isFrozen(list));
  }
});

// ---- toPlainData (normalisation behind U17 decisions P1 and P3) ----

test('toPlainData returns null, undefined, strings, numbers, booleans, functions and symbols as they are', () => {
  for (const v of [null, undefined, 'text', 7, true]) assert.equal(toPlainData(v), v);
  const fn = () => 1;
  const sym = Symbol('label');
  assert.equal(toPlainData(fn), fn);
  assert.equal(toPlainData(sym), sym);
});

test('toPlainData copies a plain object, and the copy is not the same reference', () => {
  const input = { a: { b: 1 }, list: [1, 'x'] };
  const out = toPlainData(input);
  assert.notEqual(out, input);
  assert.notEqual(out.a, input.a);
  assert.notEqual(out.list, input.list);
  assert.deepEqual(out, input);
});

test('toPlainData throws a TypeError, without the value in the message, for a value that cannot be normalised', () => {
  const plainWord = 'plain-word';
  const cyclic = { note: plainWord };
  cyclic.self = cyclic;
  const bad = [
    10n,
    { big: 10n },
    cyclic,
    { toJSON: () => undefined },
    {
      toJSON() {
        throw new Error(plainWord);
      },
    },
  ];
  for (const v of bad) {
    assert.throws(() => toPlainData(v), { name: 'TypeError', message: 'value cannot be normalised as plain data' });
  }
});

test('toPlainData reads a container at depth 64, and throws a TypeError for one at depth 65', () => {
  assert.doesNotThrow(() => toPlainData(wrapObjects({ leaf: 'kept' }, 64)));
  assert.throws(() => toPlainData(wrapObjects({ leaf: 'kept' }, 65)), { name: 'TypeError', message: DEPTH_MESSAGE });
  assert.throws(() => toPlainData(wrapArrays(['kept'], 65)), { name: 'TypeError', message: DEPTH_MESSAGE });
});

// ---- stripReasoning (U17 decision P1) ----

test('stripReasoning drops each reasoning key at any depth, whatever the case of its name', () => {
  for (const key of REASONING_KEYS) {
    assert.deepEqual(stripReasoning({ [key.toUpperCase()]: 1, kept: 2 }), { kept: 2 });
  }
  const input = {
    keep: 1,
    nested: { deeper: { scratchpad: 'x', value: 'kept' } },
  };
  assert.deepEqual(stripReasoning(input), { keep: 1, nested: { deeper: { value: 'kept' } } });
});

test('stripReasoning matches the exact lowercased name only', () => {
  const input = { 'chain-of-thought': 1, 'reasoning-text': 2, thinkingCap: 3, reasoningish: 4 };
  assert.deepEqual(stripReasoning(input), input);
});

test('stripReasoning walks arrays and keeps the other values', () => {
  const input = [{ thoughts: 1, a: 2 }, 'text', 3, null, true, [{ cot: 'x' }, { b: [{ thinking: 'y', c: 'z' }] }]];
  assert.deepEqual(stripReasoning(input), [{ a: 2 }, 'text', 3, null, true, [{}, { b: [{ c: 'z' }] }]]);
});

test('stripReasoning returns primitives unchanged', () => {
  for (const v of ['s', 5, true, null, undefined]) assert.equal(stripReasoning(v), v);
});

test('stripReasoning on a class instance returns plain data without the reasoning key, and does not mutate the instance', () => {
  class Turn {
    constructor() {
      this.text = 'answer';
      this.reasoning = 'private steps';
      this.nested = { thinking: 'more', keep: 1 };
    }
  }
  const input = new Turn();
  const before = JSON.stringify(input);
  const out = stripReasoning(input);
  assert.deepEqual(out, { text: 'answer', nested: { keep: 1 } });
  assert.equal(Object.getPrototypeOf(out), Object.prototype);
  assert.equal(JSON.stringify(input), before);
  assert.equal(input.reasoning, 'private steps');
  assert.ok(input instanceof Turn);
});

test('stripReasoning and checkNoSecrets read a Date as its ISO string', () => {
  const when = new Date(0);
  assert.deepEqual(stripReasoning({ when }), { when: '1970-01-01T00:00:00.000Z' });
  assert.equal(checkNoSecrets({ when }), null);
});

test('stripReasoning and checkNoSecrets read a Map as an empty object', () => {
  const map = new Map([
    ['reasoning', 'kept only as a Map entry'],
    ['k', 'v'],
  ]);
  assert.deepEqual(stripReasoning({ map }), { map: {} });
  assert.equal(checkNoSecrets({ map }), null);
});

test('stripReasoning returns a new value and does not mutate the input', () => {
  const input = { reasoning: 'r', nested: { thinking: 't', list: [{ cot: 'c', v: 1 }] } };
  const before = structuredClone(input);
  const out = stripReasoning(input);
  assert.notEqual(out, input);
  assert.notEqual(out.nested, input.nested);
  assert.deepEqual(out, { nested: { list: [{ v: 1 }] } });
  assert.deepEqual(input, before);
});

test('stripReasoning keeps a key named __proto__ as an own property', () => {
  const input = JSON.parse('{"__proto__": {"x": 1}, "reasoning": "r"}');
  const out = stripReasoning(input);
  assert.equal(Object.getPrototypeOf(out), Object.prototype);
  assert.deepEqual(Object.keys(out), ['__proto__']);
  assert.deepEqual(Object.getOwnPropertyDescriptor(out, '__proto__').value, { x: 1 });
});

test('stripReasoning throws a TypeError for a cycle and leaves the input intact', () => {
  const node = { name: 'a' };
  node.self = node;
  assert.throws(() => stripReasoning(node), { name: 'TypeError', message: 'value cannot be normalised as plain data' });
  assert.equal(node.self, node);

  const list = [1];
  list.push(list);
  assert.throws(() => stripReasoning(list), TypeError);
  assert.equal(list[1], list);
});

test('stripReasoning throws a TypeError for a BigInt inside an object', () => {
  const payload = { input: { count: 10n } };
  assert.throws(() => stripReasoning(payload), { name: 'TypeError', message: 'value cannot be normalised as plain data' });
});

test('stripReasoning walks a shared object that is not on the current path', () => {
  const shared = { x: 1, thoughts: 'drop' };
  assert.deepEqual(stripReasoning({ a: shared, b: [shared] }), { a: { x: 1 }, b: [{ x: 1 }] });
});

test('stripReasoning reads a value with a container at depth 64 (no throw)', () => {
  let cur = stripReasoning(wrapObjects({ leaf: 'kept' }, 64));
  for (let i = 0; i < 64; i++) cur = cur.n;
  assert.deepEqual(cur, { leaf: 'kept' });

  let arr = stripReasoning(wrapArrays(['kept'], 64));
  for (let i = 0; i < 64; i++) arr = arr[0];
  assert.deepEqual(arr, ['kept']);
});

test('stripReasoning throws a TypeError for a container at depth 65, and returns no marker', () => {
  assert.throws(() => stripReasoning(wrapObjects({ leaf: 'kept' }, 65)), { name: 'TypeError', message: DEPTH_MESSAGE });
  assert.throws(() => stripReasoning(wrapArrays(['kept'], 65)), { name: 'TypeError', message: DEPTH_MESSAGE });
  assert.throws(() => stripReasoning({ input: wrapObjects({ leaf: 'kept' }, 65) }), TypeError);
});

// ---- checkEgress (U17 decision P2) ----

test('checkEgress: a local model passes for every role, whatever the setting or classes', () => {
  for (const role of MODEL_ROLES) {
    assert.deepEqual(checkEgress({ role, modelKind: 'local' }), { ok: true });
    assert.deepEqual(checkEgress({ role, modelKind: 'local', classes: ['not-a-class'], setting: null }), { ok: true });
    assert.deepEqual(checkEgress({ role, modelKind: 'local', classes: ALL, setting: { cloud: [] } }), { ok: true });
  }
});

test('checkEgress: an unknown role throws a TypeError, also for a local model', () => {
  assert.throws(() => checkEgress({ role: 'oracle', modelKind: 'local' }), {
    name: 'TypeError',
    message: 'unknown model role',
  });
  assert.throws(() => checkEgress({ role: 'oracle', modelKind: 'cloud', setting: FULL_SETTING }), TypeError);
  assert.throws(() => checkEgress(), { name: 'TypeError', message: 'unknown model role' });
});

test('checkEgress: a cloud call with no setting gives no_egress_context', () => {
  const expected = { ok: false, reason: 'no_egress_context' };
  assert.deepEqual(checkEgress({ role: 'gauge', modelKind: 'cloud', classes: ['repository'] }), expected);
  assert.deepEqual(checkEgress({ role: 'gauge', modelKind: 'cloud' }), expected);
  assert.deepEqual(checkEgress({ role: 'gauge', modelKind: 'remote', classes: ['repository'] }), expected);
  assert.deepEqual(checkEgress({ role: 'gauge' }), expected);
});

test('checkEgress: a cloud call with an empty cloud list denies', () => {
  assert.deepEqual(checkEgress({ role: 'code', modelKind: 'cloud', setting: { cloud: [] } }), {
    ok: false,
    reason: 'egress_denied',
  });
  assert.deepEqual(checkEgress({ role: 'code', modelKind: 'cloud', classes: ['repository'], setting: { cloud: [] } }), {
    ok: false,
    reason: 'egress_denied',
  });
});

test('checkEgress: a cloud call passes when the list holds the needed classes', () => {
  assert.deepEqual(
    checkEgress({ role: 'propose', modelKind: 'cloud', classes: ['repository'], setting: { cloud: ['repository'] } }),
    { ok: true },
  );
  assert.deepEqual(
    checkEgress({ role: 'propose', modelKind: 'cloud', classes: ['user', 'case'], setting: { cloud: ['case', 'user', 'repository'] } }),
    { ok: true },
  );
});

test('checkEgress: a partial list denies', () => {
  const denied = { ok: false, reason: 'egress_denied' };
  assert.deepEqual(checkEgress({ role: 'triage', modelKind: 'cloud', setting: { cloud: ['repository', 'user'] } }), denied);
  assert.deepEqual(
    checkEgress({ role: 'triage', modelKind: 'cloud', classes: ['repository', 'case'], setting: { cloud: ['repository'] } }),
    denied,
  );
});

test('checkEgress: an unknown class in the call denies, even when the list names it', () => {
  assert.deepEqual(
    checkEgress({ role: 'code', modelKind: 'cloud', classes: ['repository', 'secrets'], setting: { cloud: ['repository', 'secrets'] } }),
    { ok: false, reason: 'egress_denied' },
  );
});

test('checkEgress: an unknown name in setting.cloud allows nothing', () => {
  assert.deepEqual(checkEgress({ role: 'code', modelKind: 'cloud', classes: ['repository'], setting: { cloud: ['bogus'] } }), {
    ok: false,
    reason: 'egress_denied',
  });
  assert.deepEqual(
    checkEgress({ role: 'code', modelKind: 'cloud', classes: ['repository'], setting: { cloud: ['bogus', 'repository'] } }),
    { ok: true },
  );
});

test('checkEgress: a null, non-object or malformed setting denies', () => {
  const malformed = [null, 'all', 3, true, ['repository'], {}, { cloud: 'repository' }, { cloud: { 0: 'repository' } }, { cloud: undefined }, { cloud: ['repository', 5] }, { cloud: [null] }];
  for (const setting of malformed) {
    assert.deepEqual(checkEgress({ role: 'gauge', modelKind: 'cloud', classes: ['repository'], setting }), {
      ok: false,
      reason: 'egress_denied',
    });
  }
});

test('checkEgress: empty, null or missing classes mean all three classes', () => {
  assert.deepEqual(checkEgress({ role: 'code', modelKind: 'cloud', setting: FULL_SETTING }), { ok: true });
  assert.deepEqual(checkEgress({ role: 'code', modelKind: 'cloud', classes: null, setting: FULL_SETTING }), { ok: true });
  assert.deepEqual(checkEgress({ role: 'code', modelKind: 'cloud', classes: [], setting: FULL_SETTING }), { ok: true });

  const partial = { cloud: ['repository', 'user'] };
  const denied = { ok: false, reason: 'egress_denied' };
  assert.deepEqual(checkEgress({ role: 'code', modelKind: 'cloud', setting: partial }), denied);
  assert.deepEqual(checkEgress({ role: 'code', modelKind: 'cloud', classes: null, setting: partial }), denied);
  assert.deepEqual(checkEgress({ role: 'code', modelKind: 'cloud', classes: [], setting: partial }), denied);
});

test('checkEgress: a non-array classes value denies, and so does a sparse array', () => {
  assert.deepEqual(checkEgress({ role: 'code', modelKind: 'cloud', classes: 'repository', setting: FULL_SETTING }), {
    ok: false,
    reason: 'egress_denied',
  });
  assert.deepEqual(checkEgress({ role: 'code', modelKind: 'cloud', classes: new Array(1), setting: FULL_SETTING }), {
    ok: false,
    reason: 'egress_denied',
  });
  assert.deepEqual(checkEgress({ role: 'code', modelKind: 'cloud', classes: ['repository'], setting: { cloud: new Array(3) } }), {
    ok: false,
    reason: 'egress_denied',
  });
});

test('checkEgress: the classes check comes before the setting check', () => {
  assert.deepEqual(checkEgress({ role: 'code', modelKind: 'cloud', classes: ['nope'] }), {
    ok: false,
    reason: 'egress_denied',
  });
});

test('checkEgress does not mutate its input', () => {
  const input = { role: 'gauge', modelKind: 'cloud', classes: ['repository'], setting: { cloud: ['repository', 'bogus'] } };
  const before = structuredClone(input);
  assert.deepEqual(checkEgress(input), { ok: true });
  assert.deepEqual(input, before);
});

// ---- checkNoSecrets (U17 decision P3) ----

test('checkNoSecrets returns null for a clean payload', () => {
  const payload = {
    input: { text: 'plain words', count: 3, flag: true, none: null },
    output: ['a', 1, null, { note: 'ok' }],
    meta: { token: null, secret: undefined },
  };
  assert.equal(checkNoSecrets(payload), null);
});

test('checkNoSecrets passes a reference under a secret-named key', () => {
  assert.equal(checkNoSecrets({ input: { token: { ref: 'vault/example-name' } } }), null);
});

test('checkNoSecrets fails a secret-named key that holds a plain string, at that path, as secret_named_key', () => {
  assert.deepEqual(checkNoSecrets({ input: { token: 'plain-value' } }), {
    reason: 'secret_in_payload',
    path: 'payload.input.token',
    pattern: 'secret_named_key',
  });
});

test('checkNoSecrets fails a secret-named key that holds a non-reference object as not_a_reference', () => {
  assert.deepEqual(checkNoSecrets({ input: { token: { other: 'plain' } } }), {
    reason: 'secret_in_payload',
    path: 'payload.input.token',
    pattern: 'not_a_reference',
  });
});

test('checkNoSecrets gives an array index in the path', () => {
  assert.deepEqual(checkNoSecrets({ output: [{ ok: 1 }, { ok: 2 }, { password: 'plain' }] }), {
    reason: 'secret_in_payload',
    path: 'payload.output[2].password',
    pattern: 'secret_named_key',
  });
});

test('checkNoSecrets matches secret-named keys after removing _ and - and lowercasing', () => {
  const cases = [
    ['API_KEY', 'payload.API_KEY'],
    ['Api-Key', 'payload["Api-Key"]'],
    ['passwd', 'payload.passwd'],
    ['Private-Key', 'payload["Private-Key"]'],
    ['Credential', 'payload.Credential'],
    ['AUTHORIZATION', 'payload.AUTHORIZATION'],
  ];
  for (const [key, path] of cases) {
    assert.deepEqual(checkNoSecrets({ [key]: 'plain' }), { reason: 'secret_in_payload', path, pattern: 'secret_named_key' });
  }
});

test('checkNoSecrets does not match the bare word key or a substring of a secret name', () => {
  assert.equal(checkNoSecrets({ key: 'plain', tokenizer: 'plain', mytoken: 'plain', credentials: 'plain', passwordHint: 'plain' }), null);
});

test('checkNoSecrets fails a secret-named key whose value is not null or a reference, with the pattern for its kind', () => {
  const bad = [
    [5, 'not_a_reference'],
    [false, 'not_a_reference'],
    ['vault/example-name', 'secret_named_key'],
    [['vault/example-name'], 'not_a_reference'],
    [{}, 'not_a_reference'],
    [{ ref: '' }, 'not_a_reference'],
    [{ ref: 7 }, 'not_a_reference'],
    [{ ref: 'x', extra: 1 }, 'not_a_reference'],
    [{ other: 'x' }, 'not_a_reference'],
  ];
  for (const [value, pattern] of bad) {
    assert.deepEqual(checkNoSecrets({ token: value }), { reason: 'secret_in_payload', path: 'payload.token', pattern });
  }
});

test('checkNoSecrets passes null and undefined under a secret-named key', () => {
  assert.equal(checkNoSecrets({ token: null, password: undefined }), null);
});

test('checkNoSecrets finds each known secret shape in a string value, under the name the spec gives', () => {
  for (const [key, pattern] of Object.entries(FIXTURE_PATTERN)) {
    const fixture = FIXTURES[key];
    assert.deepEqual(checkNoSecrets({ input: { note: fixture } }), { reason: 'secret_in_payload', path: 'payload.input.note', pattern });
    assert.deepEqual(checkNoSecrets({ output: ['fine', fixture] }), { reason: 'secret_in_payload', path: 'payload.output[1]', pattern });
    assert.deepEqual(checkNoSecrets(fixture), { reason: 'secret_in_payload', path: 'payload', pattern });
  }
});

test('the anchored shapes do not match a fixture inside a longer run of letters or digits', () => {
  // The lookbehind is checked for every anchored shape. Only aws_access_key and github_token also end at a boundary, so the trailing
  // check covers those two. The other shapes have an open-ended tail, so a trailing letter is part of the same run and is not tested.
  for (const key of ['awsAccessId', 'githubPersonal', 'githubFineGrained', 'skStyle', 'xoxStyle', 'jwtStyle']) {
    assert.equal(checkNoSecrets({ note: `X${FIXTURES[key]}` }), null, `${key} after a letter`);
  }
  for (const key of ['awsAccessId', 'githubPersonal']) {
    assert.equal(checkNoSecrets({ note: `${FIXTURES[key]}Z` }), null, `${key} before a letter`);
  }
});

test('the anchored shapes do not match after a hyphen or an underscore, and do match after a space', () => {
  // The lookbehind excludes letters, digits, underscores and hyphens. The jwt shape already excluded the last two.
  for (const key of ['awsAccessId', 'githubPersonal', 'githubFineGrained', 'skStyle', 'xoxStyle', 'jwtStyle']) {
    const fixture = FIXTURES[key];
    for (const sep of ['-', '_']) {
      assert.equal(checkNoSecrets({ note: `word${sep}${fixture}` }), null, `${key} after '${sep}'`);
    }
    assert.deepEqual(checkNoSecrets({ note: `word ${fixture}` }), {
      reason: 'secret_in_payload',
      path: 'payload.note',
      pattern: FIXTURE_PATTERN[key],
    }, `${key} after a space`);
  }
});

test('a hyphenated word that holds sk- and a long lowercase tail is not refused as api_key_sk', () => {
  const tail = ['data', 'model', 'selection', 'plan'].join('_');
  assert.equal(tail.length, 25);
  assert.equal(checkNoSecrets({ note: 'use-sk-' + tail }), null);
});

test('a real-shaped api_key_sk value at the start of a string is refused as api_key_sk', () => {
  // 'sk-' followed by 24 synthetic characters, built at run time.
  const value = 'sk' + '-' + 'Q7'.repeat(12);
  assert.deepEqual(checkNoSecrets({ note: value }), { reason: 'secret_in_payload', path: 'payload.note', pattern: 'api_key_sk' });
  assert.deepEqual(checkNoSecrets(value), { reason: 'secret_in_payload', path: 'payload', pattern: 'api_key_sk' });
});

test('checkNoSecrets names aws_access_key for an AWS-style key, and no result of any call contains the fixture text', () => {
  const fixture = FIXTURES.awsAccessId;
  const results = [
    checkNoSecrets({ input: { note: fixture } }),
    checkNoSecrets({ input: { note: `prefix ${fixture}` } }),
    checkNoSecrets({ [fixture]: { note: fixture } }),
    checkNoSecrets({ input: { note: { toJSON: () => fixture } } }),
  ];
  for (const result of results) {
    assert.equal(result.reason, 'secret_in_payload');
    assert.equal(result.pattern, 'aws_access_key');
    assert.ok(!JSON.stringify(result).includes(fixture));
  }
});

test('checkNoSecrets scans string values only, not key names', () => {
  assert.equal(checkNoSecrets({ [FIXTURES.awsAccessId]: 'plain' }), null);
});

test('checkNoSecrets redacts a key that matches a secret shape when it is on the path', () => {
  const fixture = FIXTURES.githubPersonal;
  const result = checkNoSecrets({ [fixture]: { note: fixture } });
  assert.deepEqual(result, { reason: 'secret_in_payload', path: 'payload["[redacted key]"].note', pattern: 'github_token' });
  assert.ok(!JSON.stringify(result).includes(fixture));
});

test('checkNoSecrets redacts an AWS-style key glued to a letter, and the refusal never contains the key', () => {
  const fixture = FIXTURES.awsAccessId;
  for (const key of ['X' + fixture, fixture + 'Z']) {
    const result = checkNoSecrets({ input: { [key]: { password: 'plain-value' } } });
    assert.deepEqual(result, {
      reason: 'secret_in_payload',
      path: 'payload.input["[redacted key]"].password',
      pattern: 'secret_named_key',
    });
    assert.ok(!JSON.stringify(result).includes(fixture));
  }
});

test('checkNoSecrets keeps a plain word key such as answer in the path unchanged', () => {
  assert.deepEqual(checkNoSecrets({ answer: { note: FIXTURES.githubPersonal } }), {
    reason: 'secret_in_payload',
    path: 'payload.answer.note',
    pattern: 'github_token',
  });
});

test('checkNoSecrets redacts a key with sk- and 20 or more characters inside a longer word', () => {
  const glued = 'de' + FIXTURES.skStyle;
  assert.deepEqual(checkNoSecrets({ input: { [glued]: { password: 'plain-value' } } }), {
    reason: 'secret_in_payload',
    path: 'payload.input["[redacted key]"].password',
    pattern: 'secret_named_key',
  });
  // Only 19 characters after sk- is not a secret shape, so the key is kept.
  const short = 'de' + 'sk-' + 'c'.repeat(19);
  assert.deepEqual(checkNoSecrets({ input: { [short]: { password: 'plain-value' } } }), {
    reason: 'secret_in_payload',
    path: 'payload.input[' + JSON.stringify(short) + '].password',
    pattern: 'secret_named_key',
  });
});

test('checkNoSecrets reports the first problem in key order', () => {
  assert.deepEqual(checkNoSecrets({ a: { token: 'x' }, b: { password: 'y' } }), {
    reason: 'secret_in_payload',
    path: 'payload.a.token',
    pattern: 'secret_named_key',
  });
});

test('checkNoSecrets refuses a cycle, even when a problem sits beside it, without echoing a field value', () => {
  const a = { name: 'plain-name' };
  a.self = a;
  a.list = [a];
  const result = checkNoSecrets({ a });
  assert.deepEqual(result, { reason: 'secret_in_payload', path: '$', pattern: 'unreadable' });
  assert.ok(!JSON.stringify(result).includes('plain-name'));

  const p = { n: {} };
  p.n.self = p.n;
  p.n.token = 'plain-value';
  const refused = checkNoSecrets(p);
  assert.deepEqual(refused, { reason: 'secret_in_payload', path: '$', pattern: 'unreadable' });
  assert.ok(!JSON.stringify(refused).includes('plain-value'));
});

test('checkNoSecrets refuses a class instance with a secret-named field holding a plain string', () => {
  class Box {
    constructor() {
      this.token = 'plain-value';
    }
  }
  assert.deepEqual(checkNoSecrets({ input: new Box() }), {
    reason: 'secret_in_payload',
    path: 'payload.input.token',
    pattern: 'secret_named_key',
  });
});

test('checkNoSecrets refuses a class instance whose field holds a secret-shaped value, without echoing it', () => {
  const fixture = FIXTURES.awsAccessId;
  class Holder {
    constructor() {
      this.note = fixture;
    }
  }
  const result = checkNoSecrets({ input: new Holder() });
  assert.deepEqual(result, { reason: 'secret_in_payload', path: 'payload.input.note', pattern: 'aws_access_key' });
  assert.ok(!JSON.stringify(result).includes(fixture));
});

test('checkNoSecrets refuses an object whose toJSON gives a secret-shaped string, without echoing it', () => {
  const fixture = FIXTURES.githubPersonal;
  const payload = { input: { note: { toJSON: () => fixture } } };
  const result = checkNoSecrets(payload);
  assert.deepEqual(result, { reason: 'secret_in_payload', path: 'payload.input.note', pattern: 'github_token' });
  assert.ok(!JSON.stringify(result).includes(fixture));
});

test('checkNoSecrets refuses a getter or toJSON that throws, and a top-level toJSON that gives nothing', () => {
  const throwingGetter = {
    get value() {
      throw new Error('unreadable');
    },
  };
  const throwingToJSON = {
    toJSON() {
      throw new Error('unreadable');
    },
  };
  for (const bad of [throwingGetter, throwingToJSON]) {
    assert.deepEqual(checkNoSecrets({ input: bad }), { reason: 'secret_in_payload', path: '$', pattern: 'unreadable' });
    assert.throws(() => stripReasoning({ input: bad }), TypeError);
  }
  const emptyToJSON = { toJSON: () => undefined };
  assert.deepEqual(checkNoSecrets(emptyToJSON), { reason: 'secret_in_payload', path: '$', pattern: 'unreadable' });
});

test('checkNoSecrets refuses a BigInt inside an object', () => {
  assert.deepEqual(checkNoSecrets({ input: { count: 10n } }), { reason: 'secret_in_payload', path: '$', pattern: 'unreadable' });
});

test('checkNoSecrets refuses a value nested 65 levels deep as unreadable, and reads one at depth 64', () => {
  assert.equal(checkNoSecrets(wrapObjects({ leaf: 'kept' }, 64)), null);
  assert.deepEqual(checkNoSecrets(wrapObjects({ leaf: 'kept' }, 65)), { reason: 'secret_in_payload', path: '$', pattern: 'unreadable' });
  assert.deepEqual(checkNoSecrets({ input: wrapArrays(['kept'], 65) }), { reason: 'secret_in_payload', path: '$', pattern: 'unreadable' });
});

test('checkNoSecrets handles a payload that is not an object', () => {
  assert.equal(checkNoSecrets('plain'), null);
  assert.equal(checkNoSecrets(undefined), null);
  assert.equal(checkNoSecrets(null), null);
});

test('checkNoSecrets error results never contain the fixture text', () => {
  for (const [key, pattern] of Object.entries(FIXTURE_PATTERN)) {
    const fixture = FIXTURES[key];
    const shape = checkNoSecrets({ output: [{ note: fixture }] });
    assert.deepEqual(shape, { reason: 'secret_in_payload', path: 'payload.output[0].note', pattern });
    assert.ok(!JSON.stringify(shape).includes(fixture));

    const named = checkNoSecrets({ input: { password: fixture } });
    assert.deepEqual(named, { reason: 'secret_in_payload', path: 'payload.input.password', pattern: 'secret_named_key' });
    assert.ok(!JSON.stringify(named).includes(fixture));
  }
});

test('checkNoSecrets does not mutate its input', () => {
  const payload = { input: { token: { ref: 'vault/example-name' }, text: 'plain' }, output: [{ password: 'x' }] };
  const before = structuredClone(payload);
  checkNoSecrets(payload);
  assert.deepEqual(payload, before);
});

// ---- canChange (U17 decision P4) ----

test('canChange allows the user for each of the four guarded artefacts', () => {
  for (const artefact of GUARDED_ARTEFACTS) {
    assert.deepEqual(canChange({ actor: { kind: 'user' }, artefact }), { ok: true });
  }
});

test('canChange refuses a role actor with no approval', () => {
  assert.deepEqual(canChange({ actor: { kind: 'role', role: 'propose' }, artefact: 'ontology' }), {
    ok: false,
    reason: 'not_approved',
  });
  assert.deepEqual(canChange({ actor: { kind: 'system' }, artefact: 'ontology' }), { ok: false, reason: 'not_approved' });
});

test('canChange allows a role actor with a user-approved approval for the same artefact', () => {
  const approval = { proposalId: 'proposal-1', approvedBy: { kind: 'user' }, artefact: 'policy_rules' };
  assert.deepEqual(canChange({ actor: { kind: 'role', role: 'propose' }, artefact: 'policy_rules', approval }), { ok: true });
  assert.deepEqual(canChange({ actor: { kind: 'system' }, artefact: 'policy_rules', approval }), { ok: true });
});

test('canChange refuses an approval that the user did not give', () => {
  for (const approvedBy of [{ kind: 'role' }, { kind: 'system' }, undefined, 'user']) {
    const approval = { proposalId: 'proposal-1', approvedBy, artefact: 'slot_criteria' };
    assert.deepEqual(canChange({ actor: { kind: 'role' }, artefact: 'slot_criteria', approval }), {
      ok: false,
      reason: 'not_approved',
    });
  }
});

test('canChange refuses an approval for another artefact', () => {
  const approval = { proposalId: 'proposal-1', approvedBy: { kind: 'user' }, artefact: 'ontology' };
  assert.deepEqual(canChange({ actor: { kind: 'role' }, artefact: 'slot_criteria', approval }), {
    ok: false,
    reason: 'not_approved',
  });
});

test('canChange refuses an approval without a non-empty proposal id, or one that is not a plain object', () => {
  const base = { approvedBy: { kind: 'user' }, artefact: 'coach_prompts' };
  const bad = [{ ...base }, { ...base, proposalId: '' }, { ...base, proposalId: 7 }, 'approved'];
  for (const approval of bad) {
    assert.deepEqual(canChange({ actor: { kind: 'role' }, artefact: 'coach_prompts', approval }), {
      ok: false,
      reason: 'not_approved',
    });
  }
});

test('canChange refuses an unknown artefact', () => {
  assert.deepEqual(canChange({ actor: { kind: 'user' }, artefact: 'readme' }), { ok: false, reason: 'unknown_artefact' });
  assert.deepEqual(canChange({ actor: { kind: 'role' }, artefact: 'readme' }), { ok: false, reason: 'unknown_artefact' });
  assert.deepEqual(canChange({ actor: null, artefact: 'readme' }), { ok: false, reason: 'unknown_artefact' });
});

test('canChange refuses a missing or malformed actor', () => {
  const malformedActors = [undefined, null, 'user', 3, [], { kind: 'admin' }, { role: 'propose' }, { kind: undefined }];
  class Actor {
    constructor() {
      this.kind = 'user';
    }
  }
  malformedActors.push(new Actor());
  for (const actor of malformedActors) {
    assert.deepEqual(canChange({ actor, artefact: 'ontology' }), { ok: false, reason: 'malformed_actor' });
  }
});

test('canChange never throws, and refuses input it cannot read', () => {
  assert.deepEqual(canChange(), { ok: false, reason: 'unknown_artefact' });
  assert.deepEqual(canChange(null), { ok: false, reason: 'unknown_artefact' });
  const hostile = {
    get kind() {
      throw new Error('unreadable');
    },
  };
  const result = canChange({ actor: hostile, artefact: 'ontology' });
  assert.equal(result.ok, false);
});

test('canChange does not mutate its input', () => {
  const input = {
    actor: { kind: 'role', role: 'propose' },
    artefact: 'policy_rules',
    approval: { proposalId: 'proposal-1', approvedBy: { kind: 'user' }, artefact: 'policy_rules' },
  };
  const before = structuredClone(input);
  assert.deepEqual(canChange(input), { ok: true });
  assert.deepEqual(input, before);
});
