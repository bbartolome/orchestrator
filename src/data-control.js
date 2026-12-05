// Data control (U17). Implements spec.md 10.7 bullets 5 to 8: the data egress setting (bullet 5), the secret references in the
// event record (bullet 6), the approval for guarded artefacts (bullet 7) and the reasoning text that stays out of the case file
// (bullet 8).
// Pure: no I/O, no clock, no model call, no randomness. Each function reads its input and returns a new value or a verdict. It
// writes no record. The caller decides what to store.
//
// U17 decision P1 (reasoning text, bullet 8): stripReasoning drops the reasoning keys before a reply can enter the case file.
// U17 decision P2 (egress, bullet 5): checkEgress lets cloud content go only for the classes that the repository setting lists. A
//     local model is not examined. A cloud call with no setting is refused as having no egress context.
// U17 decision P3 (secret references, bullet 6): checkNoSecrets refuses a secret value anywhere in a payload. A secret-named key
//     must hold null or a reference, and every string value is scanned for a known secret shape.
// U17 decision P4 (guarded artefacts, bullet 7): canChange lets only the user change a guarded artefact. Any other actor needs an
//     approval that the user gave for that same artefact.
//
// Normalisation: stripReasoning and checkNoSecrets walk a JSON-normalised copy of the input (toPlainData), never the input itself. So a
// class instance, a Date or a Map is seen as the event record writes it: its enumerable fields, a Date as its ISO string, a Map as {}.
// A value that cannot be normalised is refused by checkNoSecrets, and stripReasoning throws a TypeError for it. A cycle, a BigInt, a
// getter or toJSON that throws, and a container nested deeper than 64 levels are such values.
//
// LIMITS:
// (1) The walks see only what JSON writes. A function, a symbol or an undefined value is not written, so it is not seen.
// (2) The value scan tests a fixed list of secret shapes. A secret in any other shape is not found.
// (3) The path of a problem echoes the key names on the way to it. A key whose name contains a secret shape, even one glued to letters
//     or digits, is shown as a redacted key.

const isPlainObject = (v) => {
  if (v === null || typeof v !== 'object') return false;
  const proto = Object.getPrototypeOf(v);
  return proto === Object.prototype || proto === null;
};

// The model roles that the engine calls. Frozen.
export const MODEL_ROLES = Object.freeze(['triage', 'gauge', 'propose', 'code']);

// The content classes that an egress setting can allow. Frozen.
export const CONTENT_CLASSES = Object.freeze(['repository', 'user', 'case']);

// The key names that carry reasoning text (U17 decision P1). Matched on the lowercased key name. Frozen.
export const REASONING_KEYS = Object.freeze([
  'reasoning',
  'reasoning_text',
  'reasoning_content',
  'chain_of_thought',
  'cot',
  'thinking',
  'thoughts',
  'scratchpad',
]);

// The artefacts that only the user, or an approved proposal, can change (spec 10.7 bullet 7). Frozen.
export const GUARDED_ARTEFACTS = Object.freeze(['ontology', 'policy_rules', 'slot_criteria', 'coach_prompts']);

const MAX_DEPTH = 64;

// The value as plain data, read the way the event record writes it (U17 decisions P1 and P3). null, undefined, a string, a number, a
// boolean, a function and a symbol are returned as they are. Any other value is serialised with JSON and parsed again, so a class
// instance, a Date or a Map gives the plain data of its JSON form. A value that cannot be serialised (a cycle, a BigInt, a getter or
// toJSON that throws, or a toJSON that gives nothing) throws a TypeError. A container nested deeper than MAX_DEPTH levels also throws
// a TypeError. The messages do not include the value.
export function toPlainData(value) {
  if (value === null || value === undefined) return value;
  const kind = typeof value;
  if (kind === 'string' || kind === 'number' || kind === 'boolean' || kind === 'function' || kind === 'symbol') return value;
  if (kind === 'bigint') throw normalisationError();
  let text;
  try {
    text = JSON.stringify(value);
  } catch {
    throw normalisationError();
  }
  if (text === undefined) throw normalisationError();
  const plain = JSON.parse(text);
  assertDepth(plain, 0);
  return plain;
}

function normalisationError() {
  return new TypeError('value cannot be normalised as plain data');
}

function depthError() {
  return new TypeError('value is nested too deeply to be read as plain data');
}

// Throws when a container sits deeper than MAX_DEPTH. The top-level value has depth 0, and a container inside another is one deeper.
function assertDepth(value, depth) {
  if (value === null || typeof value !== 'object') return;
  if (depth > MAX_DEPTH) throw depthError();
  for (const child of Object.values(value)) assertDepth(child, depth + 1);
}

// A copy of the value with every reasoning key removed (U17 decision P1). The value is first normalised by toPlainData, so a value that
// cannot be normalised, or that is nested too deeply, throws a TypeError. The walk copies plain objects and arrays, and returns other
// values as they are. The input is never changed.
export function stripReasoning(value) {
  return stripAt(toPlainData(value));
}

function stripAt(value) {
  if (Array.isArray(value)) return value.map((item) => stripAt(item));
  if (isPlainObject(value)) {
    const out = Object.create(Object.getPrototypeOf(value));
    for (const key of Object.keys(value)) {
      if (REASONING_KEYS.includes(key.toLowerCase())) continue;
      // defineProperty, not assignment, so that a key named __proto__ stays an own property and does not set the prototype.
      Object.defineProperty(out, key, {
        value: stripAt(value[key]),
        enumerable: true,
        writable: true,
        configurable: true,
      });
    }
    return out;
  }
  return value;
}

// Decides whether a call may send content to a model (U17 decision P2). Returns { ok: true } or { ok: false, reason }, where reason is
// 'no_egress_context' or 'egress_denied'. A role that is not known throws a TypeError. A local model passes for any content.
export function checkEgress(input) {
  const { role, modelKind, classes, setting } = input ?? {};
  if (!MODEL_ROLES.includes(role)) throw new TypeError('unknown model role');
  if (modelKind === 'local') return { ok: true };

  // A copy, so that a hole in a sparse array becomes undefined and is refused below.
  let needed;
  if (classes === undefined || classes === null || (Array.isArray(classes) && classes.length === 0)) {
    needed = [...CONTENT_CLASSES];
  } else if (!Array.isArray(classes)) {
    return { ok: false, reason: 'egress_denied' };
  } else {
    needed = Array.from(classes);
    if (!needed.every((c) => CONTENT_CLASSES.includes(c))) return { ok: false, reason: 'egress_denied' };
  }

  if (setting === undefined) return { ok: false, reason: 'no_egress_context' };
  if (!isPlainObject(setting) || !Array.isArray(setting.cloud)) return { ok: false, reason: 'egress_denied' };
  const listed = Array.from(setting.cloud);
  if (!listed.every((n) => typeof n === 'string')) return { ok: false, reason: 'egress_denied' };

  // An unknown name in the list is kept in the set but matches no class, so it allows nothing.
  const allowed = new Set(listed);
  return needed.every((c) => allowed.has(c)) ? { ok: true } : { ok: false, reason: 'egress_denied' };
}

// The key names that mark a secret (U17 decision P3). Compared after '_' and '-' are removed and the name is lowercased.
const SECRET_NAMES = ['token', 'password', 'passwd', 'secret', 'apikey', 'authorization', 'privatekey', 'credential'];

// The secret shapes that the value scan looks for (U17 decision P3), each with the name that a result reports. The first shape in this
// order that a string matches gives the name. The lookbehind keeps a shape from starting inside a longer run of letters, digits,
// underscores or hyphens. The two fixed-length shapes also stop at a boundary.
const SECRET_SHAPES = [
  { name: 'private_key', re: /-----BEGIN [A-Z ]*PRIVATE KEY-----/ },
  { name: 'aws_access_key', re: /(?<![A-Za-z0-9_-])AKIA[0-9A-Z]{16}(?![A-Za-z0-9])/ },
  { name: 'github_token', re: /(?<![A-Za-z0-9_-])ghp_[A-Za-z0-9]{36}(?![A-Za-z0-9])/ },
  { name: 'github_pat', re: /(?<![A-Za-z0-9_-])github_pat_[A-Za-z0-9_]{22,}/ },
  { name: 'api_key_sk', re: /(?<![A-Za-z0-9_-])sk-[A-Za-z0-9_-]{20,}/ },
  { name: 'slack_token', re: /(?<![A-Za-z0-9_-])xox[bp]-[A-Za-z0-9-]{10,}/ },
  { name: 'jwt', re: /(?<![A-Za-z0-9_-])eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/ },
];

const isSecretName = (key) => SECRET_NAMES.includes(key.replace(/[_-]/g, '').toLowerCase());

// The name of the first secret shape that the text matches, or null.
const secretShapeName = (text) => {
  const shape = SECRET_SHAPES.find((s) => s.re.test(text));
  return shape === undefined ? null : shape.name;
};

// The core of each secret shape, with no boundary check (U17 decision P3). A key whose name contains a core anywhere is redacted in the
// path, so a secret glued to letters or digits is not echoed. The PEM core needs its '-----BEGIN' header, so a key without that header
// is judged by the other cores only.
const KEY_SHAPE_CORES = [
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
  /AKIA[0-9A-Z]{16}/,
  /ghp_[A-Za-z0-9]{36}/,
  /github_pat_[A-Za-z0-9_]{22,}/,
  /sk-[A-Za-z0-9_-]{20,}/,
  /xox[bp]-[A-Za-z0-9-]{10,}/,
  /eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/,
];

const isKeyShape = (key) => KEY_SHAPE_CORES.some((re) => re.test(key));

// A reference is a plain object with exactly one key, 'ref', whose value is a non-empty string.
const isReference = (v) => {
  if (!isPlainObject(v)) return false;
  const keys = Object.keys(v);
  return keys.length === 1 && keys[0] === 'ref' && typeof v.ref === 'string' && v.ref.length > 0;
};

// The path segment for one key. A key whose name contains a secret shape is redacted, so that the path never echoes it.
function keySegment(key) {
  if (isKeyShape(key)) return `[${JSON.stringify('[redacted key]')}]`;
  if (/^[A-Za-z_$][A-Za-z0-9_$]*$/.test(key)) return `.${key}`;
  return `[${JSON.stringify(key)}]`;
}

// Returns { path, pattern } for the first problem under a value, or null. Only the path and the pattern name are returned, never the
// matched text. The value is plain data (toPlainData), so it is a tree: it has no cycle and no shared container.
function findSecretAt(value, path) {
  if (typeof value === 'string') {
    const pattern = secretShapeName(value);
    return pattern === null ? null : { path, pattern };
  }
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) {
      const found = findSecretAt(value[i], `${path}[${i}]`);
      if (found !== null) return found;
    }
    return null;
  }
  if (!isPlainObject(value)) return null;
  for (const key of Object.keys(value)) {
    const childPath = `${path}${keySegment(key)}`;
    const child = value[key];
    if (isSecretName(key) && !(child === null || child === undefined || isReference(child))) {
      return { path: childPath, pattern: typeof child === 'string' ? 'secret_named_key' : 'not_a_reference' };
    }
    const found = findSecretAt(child, childPath);
    if (found !== null) return found;
  }
  return null;
}

// Checks a payload for secret values (U17 decision P3). The payload is normalised first. A payload that cannot be normalised, or that is
// nested too deeply, is refused with the path '$' and the pattern 'unreadable', and its value is not read further. Otherwise returns null
// when it is clean, or { reason: 'secret_in_payload', path, pattern } for the first problem in key order. The pattern is the name of the
// secret shape that matched, or 'secret_named_key' for a secret-named key that holds a string, or 'not_a_reference' for a secret-named key
// that holds any other value that is not null or a reference. The path starts at 'payload'. The result never contains the matched text.
export function checkNoSecrets(payload) {
  let plain;
  try {
    plain = toPlainData(payload);
  } catch {
    return { reason: 'secret_in_payload', path: '$', pattern: 'unreadable' };
  }
  const found = findSecretAt(plain, 'payload');
  return found === null ? null : { reason: 'secret_in_payload', path: found.path, pattern: found.pattern };
}

const APPROVAL_ACTOR_KINDS = ['role', 'system'];

// An approval counts only when it is a plain object, names a non-empty proposal, is given by the user, and names this artefact.
const isApprovalFor = (approval, artefact) =>
  isPlainObject(approval) &&
  typeof approval.proposalId === 'string' &&
  approval.proposalId.length > 0 &&
  isPlainObject(approval.approvedBy) &&
  approval.approvedBy.kind === 'user' &&
  approval.artefact === artefact;

// Decides whether an actor may change a guarded artefact (U17 decision P4). Returns { ok: true } or { ok: false, reason }. It never
// throws: a value that cannot be read is refused as a malformed actor.
export function canChange(input) {
  try {
    const { actor, artefact, approval } = input ?? {};
    if (!GUARDED_ARTEFACTS.includes(artefact)) return { ok: false, reason: 'unknown_artefact' };
    if (!isPlainObject(actor) || (actor.kind !== 'user' && !APPROVAL_ACTOR_KINDS.includes(actor.kind))) {
      return { ok: false, reason: 'malformed_actor' };
    }
    if (actor.kind === 'user') return { ok: true };
    return isApprovalFor(approval, artefact) ? { ok: true } : { ok: false, reason: 'not_approved' };
  } catch {
    return { ok: false, reason: 'malformed_actor' };
  }
}
