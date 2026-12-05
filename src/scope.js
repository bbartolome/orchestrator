// Scope and work area (U16). Implements spec.md 7.4 (the engine examines a code tool call against the scope before the call is done),
// 10.7 bullet 3 (each tool call of the code role is examined) and bullet 4 (the work area is isolated, with no network by default).
// Pure: no I/O, no clock, no model call, no randomness. It examines one call and one descriptor and writes no record. The engine
// writes the result as evidence.scope (src/engine.js codeWork).
// Decisions: Navigator session 771faa89ba2347cd9bcc5e2c44ac3484. Q1: the scope is the files of the released work item. Q4: the work
// area is a frozen descriptor that fails closed, and network is enabled only by an explicit opt-in. Q6: a call names its file in
// arguments.path, the match is exact on the normalized path, and the tool name is not used in the decision.
//
// LIMITS:
// (1) The OS sandbox is outside this repository. This module checks the descriptor. It isolates nothing (spec 10.7 bullet 4 is only
//     partly met: the descriptor is checked, and the isolation itself is the host's job).
// (2) Only arguments.path is checked, and it must be a file path (Navigator Q6). Every other argument of a call, including a second path
//     argument such as a move's destination, is not checked (engine.js header (u1)). A work item has files and no commands (src/engine.js
//     174-178), so command scope is not covered.
// (3) A call with no path is refused. A test run is a code tool call at spec 7.4 line 309, and it carries no path, so it is refused in
//     Implement. The per-call loop runs only in Implement (Navigator Q7), so test runs in SelfCheck are not examined per call.

const isPlainObject = (v) => {
  if (v === null || typeof v !== 'object') return false;
  const proto = Object.getPrototypeOf(v);
  return proto === Object.prototype || proto === null;
};

// The default work area: no network access (spec 10.7 bullet 4). Frozen, so no caller can change it in place.
export const WORK_AREA = Object.freeze({ network: false });

// A repo-relative path with its '.' and empty segments removed, or null. Refused: a non-string, an empty string, a backslash,
// an absolute path, a drive letter, a '..' segment, and a path that is empty after normalization.
export function normalizePath(p) {
  if (typeof p !== 'string' || p.length === 0 || p.includes('\\')) return null;
  if (p.startsWith('/') || /^[A-Za-z]:/.test(p)) return null;
  const parts = [];
  for (const seg of p.split('/')) {
    if (seg === '..') return null;
    if (seg === '' || seg === '.') continue;
    parts.push(seg);
  }
  return parts.length > 0 ? parts.join('/') : null;
}

// The scope set of one task case: the normalized paths of its work item's files. An entry that does not normalize is dropped, which
// narrows the scope (fail closed). A value that is not an array gives an empty set, so every call is out of scope.
export function scopeFiles(files) {
  if (!Array.isArray(files)) return new Set();
  return new Set(files.map((f) => normalizePath(f)).filter((p) => p !== null));
}

// Examines one proposed code tool call against a scope set from scopeFiles. Returns { allowed, path, reason }: path is the normalized
// path or null, and reason is null when the call is allowed. The tool name is only checked to be a non-empty string. The decision
// reads arguments.path alone (Navigator Q6).
export function checkToolCall(call, files) {
  if (!isPlainObject(call) || typeof call.tool !== 'string' || call.tool.length === 0) {
    return { allowed: false, path: null, reason: 'malformed call' };
  }
  const args = call.arguments;
  if (!isPlainObject(args) || args.path === undefined) return { allowed: false, path: null, reason: 'no path' };
  if (typeof args.path !== 'string') return { allowed: false, path: null, reason: 'path is not a string' };
  const path = normalizePath(args.path);
  if (path === null) return { allowed: false, path: null, reason: 'path is not a repo-relative path' };
  if (!files.has(path)) return { allowed: false, path, reason: 'path is outside the scope' };
  return { allowed: true, path, reason: null };
}

// The work area check (Navigator Q4). Returns null for a valid descriptor, or the reason it is refused. Valid: network is false, or
// network is true with networkOptIn true. The second form is for the test seam only: createEngine takes the descriptor as an option,
// and nothing in the engine sets networkOptIn. A missing or malformed descriptor is refused.
export function workAreaProblem(area) {
  if (!isPlainObject(area)) return 'the descriptor is missing or malformed';
  if (area.network === false) return null;
  if (area.network === true && area.networkOptIn === true) return null;
  return 'network access is off by default and needs an explicit opt-in';
}
