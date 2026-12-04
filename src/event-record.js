// Event record: the append-only store that is the source of truth for cases.
// Implements spec.md section 10.1 (append-only, survives a restart, stable ids,
// an actor on every event), 12.1 (the event record is the source of truth) and
// 12.2 (commands in, events out: append is the only write path). It follows
// section 2, principle 6 (line 22: events are the source of truth).
//
// Layout: one file, storeDir/events.jsonl, one canonical JSON line per event.
//
// Invalid files are refused, never repaired. open reads and checks the whole file
// (it must be valid UTF-8) and throws on the first problem. load() never writes;
// nothing rewrites an existing file except the rollback of a failed append below.
//
// Two handles on one directory: before each append the file size is compared with
// the size this handle last saw. If it differs, the whole file is reloaded and
// checked, so seq stays unique per case. Use one writer per store.
//
// Failed append: if the write, the fsync of the file, or the fsync of the directory
// fails, the file is truncated back to its size before the append, and the original
// error is rethrown. The directory fsync runs after the file fsync, so a line that
// fails at the directory step may already be on disk, but it was never acknowledged.
// The truncation only removes bytes that this append wrote and never acknowledged;
// it never removes committed events. The truncation is then fsynced. If the
// truncation or that fsync fails, the handle is marked broken and every later append
// throws until the store is reopened.
//
// Known limitations, in plain words:
// a. Two writers that write at the exact same instant are not serialized (there is
//    no lock). Truncation after a failed append can also remove bytes that another
//    writer wrote in that same instant window.
// b. If the rollback cannot be made durable (the truncate or the fsync after it
//    fails), the handle is broken. The file may then hold either a complete,
//    unacknowledged line, which a reopen accepts as a committed event (a retry after
//    that error can duplicate it), or a torn line, which a reopen refuses ("no
//    newline" or invalid JSON) until someone repairs the file by hand.
// c. If closing the file descriptor fails after a successful write and fsync, append
//    throws although the event is on disk. Do not retry an append that threw after
//    its fsync: a retry can duplicate the event, and event ids are random, so the
//    duplicate cannot be detected.
// d. Symlinks: writes follow a symlinked events.jsonl.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

const FILE_NAME = 'events.jsonl';
const KEYS = ['actor', 'caseId', 'id', 'payload', 'seq', 'ts', 'type']; // sorted
const TS_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
const TS_MSG = 'ts must be ISO-8601 UTC with milliseconds';

// True only for objects made by a literal, Object.create(null) or JSON.parse.
// Arrays, Dates, Maps and class instances are rejected.
const isPlainObject = (v) => {
  if (v === null || typeof v !== 'object') return false;
  const proto = Object.getPrototypeOf(v);
  return proto === Object.prototype || proto === null;
};
const isNonEmptyString = (v) => typeof v === 'string' && v.length > 0;

// Returns a reason when the actor is invalid, or null when it is valid.
function actorProblem(actor) {
  if (!isPlainObject(actor)) return 'actor must be an object';
  const keys = Object.keys(actor).sort().join(',');
  if (actor.kind === 'user' || actor.kind === 'system') {
    return keys === 'kind' ? null : `actor of kind '${actor.kind}' must have no other keys`;
  }
  if (actor.kind === 'role') {
    if (keys !== 'kind,role') return "actor of kind 'role' must have exactly kind and role";
    return isNonEmptyString(actor.role) ? null : "actor of kind 'role' must have a non-empty string role";
  }
  return 'actor kind must be user, role or system';
}

// Returns a reason when an event is invalid, or null when it is valid.
// Used on load and on the event that append is about to write.
function eventProblem(ev) {
  if (!isPlainObject(ev)) return 'event must be a JSON object';
  if (!isNonEmptyString(ev.id)) return 'id must be a non-empty string';
  if (!isNonEmptyString(ev.caseId)) return 'caseId must be a non-empty string';
  if (!Number.isSafeInteger(ev.seq) || ev.seq < 1) return 'seq must be a positive integer';
  const actorWhy = actorProblem(ev.actor);
  if (actorWhy) return actorWhy;
  if (!isNonEmptyString(ev.type)) return 'type must be a non-empty string';
  if (!isPlainObject(ev.payload)) return 'payload must be a plain object';
  // The regex fixes the shape. The round trip rejects dates that Date.parse rolls over (2026-02-30).
  if (typeof ev.ts !== 'string' || !TS_RE.test(ev.ts) || Number.isNaN(Date.parse(ev.ts)) ||
      new Date(ev.ts).toISOString() !== ev.ts) {
    return TS_MSG;
  }
  return null;
}

function checkCaseId(caseId, where) {
  if (!isNonEmptyString(caseId)) throw new TypeError(`${where}: caseId must be a non-empty string`);
}

function deepFreeze(value) {
  if (value !== null && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const v of Object.values(value)) deepFreeze(v);
  }
  return value;
}

// Size in bytes of the store file, or null when the file does not exist.
function fileSize(file) {
  try {
    return fs.statSync(file).size;
  } catch (err) {
    if (err.code === 'ENOENT') return null;
    throw err;
  }
}

// Reads and checks the whole file before anything is used. Any problem throws.
// Never modifies the file. Returns the events, the last seq per case, the file
// size in bytes (0 when the file does not exist) and whether the file existed.
function load(file) {
  const events = [];
  const lastSeq = new Map();
  const ids = new Set();
  let bytes;
  try {
    bytes = fs.readFileSync(file);
  } catch (err) {
    if (err.code !== 'ENOENT') throw err;
    return { events, lastSeq, size: 0, existed: false };
  }

  let text;
  try {
    text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    throw new Error(`event record ${file}: not valid UTF-8; file not modified`);
  }
  const fail = (n, why) => {
    throw new Error(`event record ${file}: line ${n}: ${why}`);
  };
  if (text !== '' && !text.endsWith('\n')) {
    fail(text.split('\n').length, 'last line has no newline (torn write)');
  }
  const lines = text.split('\n');
  lines.pop(); // the empty piece after the final newline, or the only piece of an empty file

  lines.forEach((line, i) => {
    const n = i + 1;
    if (line === '') fail(n, 'empty line');
    let parsed;
    try {
      parsed = JSON.parse(line);
    } catch (err) {
      fail(n, `not valid JSON (${err.message})`);
    }
    if (line !== JSON.stringify(parsed)) fail(n, 'line is not in canonical form');
    if (!isPlainObject(parsed)) fail(n, 'line is not a JSON object');
    if (JSON.stringify(Object.keys(parsed).sort()) !== JSON.stringify(KEYS)) {
      fail(n, 'unexpected or missing keys');
    }
    if (ids.has(parsed.id)) fail(n, 'duplicate id');
    const why = eventProblem(parsed);
    if (why) fail(n, why);
    const expected = (lastSeq.get(parsed.caseId) ?? 0) + 1;
    if (parsed.seq !== expected) fail(n, `seq ${parsed.seq} for case '${parsed.caseId}', expected ${expected}`);
    ids.add(parsed.id);
    lastSeq.set(parsed.caseId, parsed.seq);
    events.push(deepFreeze(parsed));
  });
  return { events, lastSeq, size: bytes.length, existed: true };
}

// Writes every byte of buf, looping over short writes so a line is never left half written.
function writeAll(fd, buf) {
  let off = 0;
  while (off < buf.length) {
    const n = fs.writeSync(fd, buf, off, buf.length - off);
    if (n <= 0) throw new Error('write made no progress');
    off += n;
  }
}

// Makes the directory entry of a newly created file durable. A close error never replaces
// the fsync error. The fd is closed on every path after openSync succeeds.
function fsyncDir(dir) {
  const dfd = fs.openSync(dir, 'r');
  let fsyncFailed = false;
  let fsyncError;
  try {
    fs.fsyncSync(dfd);
  } catch (err) {
    fsyncFailed = true;
    fsyncError = err;
  }
  let closeFailed = false;
  let closeError;
  try {
    fs.closeSync(dfd);
  } catch (err) {
    closeFailed = true;
    closeError = err;
  }
  if (fsyncFailed) throw fsyncError;
  if (closeFailed) throw closeError;
}

export function openEventRecord(storeDir) {
  fs.mkdirSync(storeDir, { recursive: true });
  const file = path.join(storeDir, FILE_NAME);

  // In-memory state. It is replaced only by a successful load() or append().
  const opened = load(file);
  let events = opened.events;
  let lastSeq = opened.lastSeq;
  let knownSize = opened.size; // file size as of the last load or the last successful append
  let broken = false; // set when a failed append could not be rolled back
  // True until the store directory is fsynced after the file was created. An empty file counts too:
  // a failed first append leaves a 0-byte file whose directory entry was never made durable.
  let needDirSync = !opened.existed || opened.size === 0;

  function append(input) {
    if (broken) throw new Error('event record handle is broken: reopen the store');
    if (!isPlainObject(input)) throw new TypeError('append: input must be a non-null object');
    checkCaseId(input.caseId, 'append');
    const actorWhy = actorProblem(input.actor);
    if (actorWhy) throw new TypeError(`append: ${actorWhy}`);
    if (!isNonEmptyString(input.type)) throw new TypeError('append: type must be a non-empty string');
    if (!isPlainObject(input.payload)) throw new TypeError('append: payload must be a plain object');

    // Another handle may have appended since our last load or append. If the size
    // changed, reload and check the whole file before seq is computed.
    const size = fileSize(file);
    if (size === null) needDirSync = true; // this append creates the file
    if ((size ?? 0) !== knownSize) {
      const fresh = load(file);
      events = fresh.events;
      lastSeq = fresh.lastSeq;
      knownSize = fresh.size;
    }

    // The JSON round trip copies the input and drops undefined fields. Values JSON cannot
    // hold (BigInt, cycles) make JSON.stringify throw. The parsed copy is what load() reads
    // back, so that copy is what is validated, and only then written.
    const built = {
      id: crypto.randomUUID(),
      caseId: input.caseId,
      seq: (lastSeq.get(input.caseId) ?? 0) + 1,
      actor: input.actor,
      type: input.type,
      payload: input.payload,
      ts: new Date().toISOString(),
    };
    const event = JSON.parse(JSON.stringify(built));
    const why = eventProblem(event);
    if (why) throw new TypeError(`append: ${why}`);
    const line = Buffer.from(JSON.stringify(event) + '\n', 'utf8');

    // Write the whole line and make it durable. If that fails, roll the file back to its
    // pre-append size and fsync the truncation, so the failed bytes do not come back after a crash.
    const preSize = knownSize;
    const fd = fs.openSync(file, 'a');
    let failed = false;
    let error;
    try {
      try {
        writeAll(fd, line);
        fs.fsyncSync(fd);
        if (needDirSync) {
          fsyncDir(storeDir);
          needDirSync = false;
        }
      } catch (err) {
        try {
          fs.ftruncateSync(fd, preSize);
          fs.fsyncSync(fd);
        } catch {
          broken = true; // the rollback is not durable, so the file may still hold the line
        }
        throw err; // the original error, not the truncate or fsync error
      }
    } catch (err) {
      failed = true;
      error = err;
    }
    // A close error never replaces an earlier error. It is thrown only when nothing else failed.
    try {
      fs.closeSync(fd);
    } catch (err) {
      if (!failed) {
        failed = true;
        error = err;
      }
    }
    if (failed) throw error;

    knownSize = preSize + line.length;
    const stored = deepFreeze(event);
    events.push(stored);
    lastSeq.set(stored.caseId, stored.seq);
    return stored;
  }

  function all() {
    return events.slice();
  }

  function byCase(caseId) {
    checkCaseId(caseId, 'byCase');
    return events.filter((ev) => ev.caseId === caseId);
  }

  return Object.freeze({ append, all, byCase });
}
