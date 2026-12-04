import { mock, test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { openEventRecord } from '../src/event-record.js';

const FILE = 'events.jsonl';
const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const user = { kind: 'user' };

function withDir(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'orch-event-'));
  try {
    return fn(dir);
  } finally {
    mock.restoreAll();
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

// File bytes as text; '' when the file does not exist.
function read(dir) {
  const file = path.join(dir, FILE);
  return fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
}

// Lines as stored. Every stored line must end in a newline.
function storedLines(dir) {
  const text = read(dir);
  assert.ok(text === '' || text.endsWith('\n'));
  return text.split('\n').slice(0, -1);
}

// A complete event line written by hand, to build files for the open checks.
function eventLine(overrides) {
  const ev = {
    id: crypto.randomUUID(),
    caseId: 'x',
    seq: 1,
    actor: user,
    type: 'note',
    payload: {},
    ts: new Date().toISOString(),
    ...overrides,
  };
  return JSON.stringify(ev) + '\n';
}

// A valid append input. Pass overrides to change a field.
const input = (caseId, extra) => ({ caseId, actor: user, type: 'note', payload: {}, ...extra });

const isLineError = (err) => err instanceof Error && /line 2:/.test(err.message);
const IS_ROOT = Boolean(process.getuid) && process.getuid() === 0; // root ignores file modes

// Writes one valid event line, then badLine, and checks that open refuses the store with an
// error on line 2 whose message matches reason, and that the file bytes do not change.
function assertOpenRefuses(dir, badLine, reason) {
  fs.writeFileSync(path.join(dir, FILE), eventLine({ caseId: 'a' }) + badLine);
  const before = read(dir);
  assert.throws(() => openEventRecord(dir), (err) => isLineError(err) && reason.test(err.message));
  assert.equal(read(dir), before);
}

test('append-only: earlier bytes never change after a later append', () => withDir((dir) => {
  const record = openEventRecord(dir);
  record.append(input('a'));
  record.append(input('a', { payload: { n: 1 } }));
  const before = read(dir);

  record.append(input('a', { payload: { n: 2 } }));
  const after = read(dir);

  assert.ok(after.startsWith(before));
  assert.equal(storedLines(dir).length, 3);
}));

test('survives a restart: all events and per-case seq come back', () => withDir((dir) => {
  const first = openEventRecord(dir);
  first.append(input('a'));
  first.append(input('b'));
  first.append(input('a'));
  const before = first.all();

  const second = openEventRecord(dir); // a new handle on the same directory
  assert.deepEqual(second.all(), before);

  const next = second.append(input('a'));
  assert.equal(next.seq, 3);
}));

test('each event has a stable identifier: unique id, same after restart', () => withDir((dir) => {
  const record = openEventRecord(dir);
  const ids = [1, 2, 3].map(() => record.append(input('a')).id);

  for (const id of ids) assert.match(id, UUID_V4);
  assert.equal(new Set(ids).size, 3);
  assert.deepEqual(openEventRecord(dir).all().map((e) => e.id), ids);
}));

test('each case has a stable identifier: caseId is recorded and required', () => withDir((dir) => {
  const record = openEventRecord(dir);

  assert.throws(() => record.append(input('')), TypeError);
  assert.throws(() => record.append(input(42)), TypeError);
  assert.equal(read(dir), '');

  const ev = record.append(input('CASE-42/ü'));
  assert.equal(ev.caseId, 'CASE-42/ü');
  assert.equal(openEventRecord(dir).all()[0].caseId, 'CASE-42/ü');
}));

test('each event records its actor: user, role or system', () => withDir((dir) => {
  const record = openEventRecord(dir);
  const actors = [user, { kind: 'role', role: 'builder' }, { kind: 'system' }];

  for (const actor of actors) {
    assert.deepEqual(record.append(input('a', { actor })).actor, actor);
  }
  assert.deepEqual(openEventRecord(dir).all().map((e) => e.actor), actors);
}));

test('invalid actors are refused and nothing is written', () => withDir((dir) => {
  const record = openEventRecord(dir);
  const bad = [
    undefined,
    {},
    { kind: 'robot' },
    { kind: 'role' },
    { kind: 'role', role: '' },
    { kind: 'user', role: 'x' },
    { kind: 'system', extra: 1 },
  ];

  for (const actor of bad) {
    assert.throws(() => record.append(input('a', { actor })), TypeError);
  }
  assert.deepEqual(record.all(), []);
  assert.equal(read(dir), '');
}));

test('no other write path: the object exposes only append, all and byCase', () => withDir((dir) => {
  const record = openEventRecord(dir);
  assert.deepEqual(Object.keys(record).sort(), ['all', 'append', 'byCase']);
  assert.equal(typeof record.append, 'function');

  const ev = record.append(input('a'));
  assert.equal(Object.isFrozen(ev), true);
  assert.equal(Object.isFrozen(record.all()[0]), true);
}));

test('source of truth: a corrupt line makes the store refuse to open and leaves bytes unchanged', () => withDir((dir) => {
  const line = eventLine({ caseId: 'a' });
  fs.writeFileSync(path.join(dir, FILE), line + line.slice(0, 20)); // torn last line, no newline
  const before = read(dir);

  assert.throws(() => openEventRecord(dir), (err) => isLineError(err) && /no newline/.test(err.message));
  assert.equal(read(dir), before);
}));

test('source of truth: a line with out-of-order seq refuses to open', () => withDir((dir) => {
  const first = eventLine({ caseId: 'x', seq: 1 });
  const skipped = eventLine({ caseId: 'x', seq: 3 });
  fs.writeFileSync(path.join(dir, FILE), first + skipped);
  const before = read(dir);

  assert.throws(() => openEventRecord(dir), (err) => isLineError(err) && /seq 3 for case 'x', expected 2/.test(err.message));
  assert.equal(read(dir), before);
}));

test('per-case seq: starts at 1 per case and is independent across cases', () => withDir((dir) => {
  const record = openEventRecord(dir);
  for (const caseId of ['a', 'b', 'a', 'a', 'b']) record.append(input(caseId));

  assert.deepEqual(record.byCase('a').map((e) => e.seq), [1, 2, 3]);
  assert.deepEqual(record.byCase('b').map((e) => e.seq), [1, 2]);
}));

test('byCase returns only that case, in seq order', () => withDir((dir) => {
  const record = openEventRecord(dir);
  for (const caseId of ['x', 'y', 'x', 'y', 'x']) record.append(input(caseId));

  const xs = record.byCase('x');
  assert.ok(xs.every((e) => e.caseId === 'x'));
  assert.deepEqual(xs.map((e) => e.seq), [1, 2, 3]);
  assert.deepEqual(record.byCase('nope'), []);
}));

test('an append with an invalid argument leaves state unchanged', () => withDir((dir) => {
  const record = openEventRecord(dir);
  record.append(input('other'));
  const before = read(dir);

  assert.throws(() => record.append(input('fresh', { payload: null })), TypeError);
  assert.equal(record.all().length, 1);
  assert.equal(read(dir), before);

  assert.equal(record.append(input('fresh')).seq, 1);
}));

test('open refuses a complete line with a bad actor and leaves bytes unchanged', () => withDir((dir) => {
  assertOpenRefuses(dir, eventLine({ caseId: 'a', seq: 2, actor: { kind: 'robot' } }), /actor kind must be/);
}));

test('open refuses a line with an empty type', () => withDir((dir) => {
  assertOpenRefuses(dir, eventLine({ caseId: 'a', seq: 2, type: '' }), /type must be a non-empty string/);
}));

test('open refuses a line whose payload is an array', () => withDir((dir) => {
  assertOpenRefuses(dir, eventLine({ caseId: 'a', seq: 2, payload: [] }), /payload must be a plain object/);
}));

test('open refuses a line whose ts is not ISO-8601 UTC with milliseconds', () => withDir((dir) => {
  const reason = /ts must be ISO-8601 UTC with milliseconds/;
  assertOpenRefuses(dir, eventLine({ caseId: 'a', seq: 2, ts: '1' }), reason);
  assertOpenRefuses(dir, eventLine({ caseId: 'a', seq: 2, ts: '2026-12-04T00:00:00Z' }), reason);
}));

test('open refuses a ts that matches the pattern but is not a real date', () => withDir((dir) => {
  assertOpenRefuses(dir, eventLine({ caseId: 'a', seq: 2, ts: '2026-02-30T00:00:00.000Z' }), /ts must be ISO-8601 UTC with milliseconds/);
}));

test('open refuses a line with an extra top-level key', () => withDir((dir) => {
  assertOpenRefuses(dir, eventLine({ caseId: 'a', seq: 2, extra: 1 }), /unexpected or missing keys/);
}));

test('open refuses two lines with the same id', () => withDir((dir) => {
  const id = crypto.randomUUID();
  const text = eventLine({ caseId: 'a', id }) + eventLine({ caseId: 'a', id, seq: 2 });
  fs.writeFileSync(path.join(dir, FILE), text);
  assert.throws(() => openEventRecord(dir), (err) => isLineError(err) && /duplicate id/.test(err.message));
  assert.equal(read(dir), text);
}));

test('open refuses a line that is valid JSON but not canonical', () => withDir((dir) => {
  const line = eventLine({ caseId: 'a', seq: 2 }).replace('"id":', '"id": ');
  assertOpenRefuses(dir, line, /line is not in canonical form/);
}));

test('open refuses a line that is not valid JSON', () => withDir((dir) => {
  assertOpenRefuses(dir, '{"id": not json}\n', /not valid JSON/);
}));

test('open refuses an empty line in the middle', () => withDir((dir) => {
  assertOpenRefuses(dir, '\n' + eventLine({ caseId: 'a', seq: 2 }), /empty line/);
}));

test('an empty existing file opens with no events', () => withDir((dir) => {
  fs.writeFileSync(path.join(dir, FILE), '');
  const record = openEventRecord(dir);
  assert.deepEqual(record.all(), []);
  assert.equal(read(dir), '');
}));

test('two handles on one directory keep seq unique', () => withDir((dir) => {
  const a = openEventRecord(dir);
  const b = openEventRecord(dir);
  a.append(input('c'));
  const second = b.append(input('c'));
  assert.equal(second.seq, 2);

  const reopened = openEventRecord(dir).byCase('c');
  assert.deepEqual(reopened.map((e) => e.seq), [1, 2]);
}));

test('append refuses a payload that is a Date and leaves the file unchanged', () => withDir((dir) => {
  const record = openEventRecord(dir);
  record.append(input('a'));
  const before = read(dir);

  assert.throws(() => record.append(input('a', { payload: new Date() })), TypeError);
  assert.equal(record.all().length, 1);
  assert.equal(read(dir), before);
  assert.equal(openEventRecord(dir).all().length, 1);
}));

test('a read-only store file makes append fail before any write', { skip: IS_ROOT }, () => withDir((dir) => {
  const file = path.join(dir, FILE);
  const record = openEventRecord(dir);
  record.append(input('a')); // seq 1
  fs.chmodSync(file, 0o444);
  try {
    const before = read(dir);
    assert.throws(() => record.append(input('a')), { code: 'EACCES' });
    assert.equal(record.all().length, 1);
    assert.equal(read(dir), before);

    fs.chmodSync(file, 0o644);
    assert.equal(record.append(input('a')).seq, 2);
  } finally {
    fs.chmodSync(file, 0o644);
  }
}));

test('a store directory that does not exist yet is created, nested paths included', () => withDir((dir) => {
  const storeDir = path.join(dir, 'a', 'b');
  openEventRecord(storeDir).append(input('a'));
  assert.ok(fs.existsSync(path.join(storeDir, FILE)));
  assert.equal(openEventRecord(storeDir).all().length, 1);
}));

test('stored events and their nested actor and payload are frozen', () => withDir((dir) => {
  const record = openEventRecord(dir);
  record.append(input('a', { actor: { kind: 'role', role: 'builder' }, payload: { nested: { n: 1 } } }));

  assert.equal(Object.isFrozen(record), true);
  for (const ev of [record.all()[0], openEventRecord(dir).all()[0]]) {
    assert.equal(Object.isFrozen(ev), true);
    assert.equal(Object.isFrozen(ev.actor), true);
    assert.equal(Object.isFrozen(ev.payload), true);
    assert.equal(Object.isFrozen(ev.payload.nested), true);
  }
}));

test('caseId that looks like a number is kept as a string', () => withDir((dir) => {
  const record = openEventRecord(dir);
  const ev = record.append(input('42'));
  assert.equal(ev.caseId, '42');
  assert.deepEqual(record.byCase('42').map((e) => e.id), [ev.id]);
  assert.equal(openEventRecord(dir).byCase('42').length, 1);
  assert.throws(() => record.byCase(42), TypeError);
}));

test('a role actor with an extra key is refused and nothing is written', () => withDir((dir) => {
  const record = openEventRecord(dir);
  assert.throws(
    () => record.append(input('a', { actor: { kind: 'role', role: 'builder', extra: 1 } })),
    TypeError,
  );
  assert.equal(read(dir), '');
  assert.deepEqual(record.all(), []);
}));

test('payload with non-ASCII text and nested arrays survives a restart unchanged', () => withDir((dir) => {
  const payload = { text: 'héllo ✓', list: [1, [2, { x: null }]] };
  openEventRecord(dir).append(input('a', { payload }));
  assert.deepEqual(openEventRecord(dir).all()[0].payload, payload);
}));

test('every stored ts matches the ISO-8601 UTC millisecond form', () => withDir((dir) => {
  const record = openEventRecord(dir);
  for (let i = 0; i < 3; i++) record.append(input('a'));

  const tsRe = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
  for (const ev of record.all()) assert.match(ev.ts, tsRe);
  for (const line of storedLines(dir)) assert.match(JSON.parse(line).ts, tsRe);
}));

test('a store file that is not valid UTF-8 is refused and its bytes are unchanged', () => withDir((dir) => {
  const file = path.join(dir, FILE);
  const bytes = Buffer.from(eventLine({ caseId: 'a', payload: { text: 'QQQQ' } }));
  bytes[bytes.indexOf('QQQQ')] = 0xff; // 0xFF never occurs in UTF-8
  fs.writeFileSync(file, bytes);

  assert.throws(() => openEventRecord(dir), (err) => err instanceof Error && /UTF-8/.test(err.message));
  assert.deepEqual(fs.readFileSync(file), bytes);
}));

test('a partial write is rolled back: bytes and state unchanged, seq not consumed', () => withDir((dir) => {
  const file = path.join(dir, FILE);
  const record = openEventRecord(dir);
  record.append(input('a')); // seq 1
  const bytes = fs.readFileSync(file);
  const before = record.all();

  const realWriteSync = fs.writeSync;
  let writes = 0;
  mock.method(fs, 'writeSync', (fd, buf, off, len) => {
    writes += 1;
    if (writes === 1) return realWriteSync(fd, buf, off, 10); // short write: 10 bytes only
    throw Object.assign(new Error('simulated write failure'), { code: 'EIO' });
  });
  assert.throws(() => record.append(input('a')), { code: 'EIO' });

  mock.restoreAll();
  assert.deepEqual(fs.readFileSync(file), bytes);
  assert.deepEqual(record.all(), before);
  assert.equal(record.append(input('a')).seq, 2);
}));

test('an fsync failure is rolled back: bytes and state unchanged', () => withDir((dir) => {
  const file = path.join(dir, FILE);
  const record = openEventRecord(dir);
  record.append(input('a')); // seq 1
  const bytes = fs.readFileSync(file);
  const before = record.all();

  const realFsync = fs.fsyncSync;
  const targets = [];
  mock.method(fs, 'fsyncSync', (fd) => {
    targets.push(fs.fstatSync(fd).isDirectory() ? 'dir' : 'file');
    if (targets.length === 1) throw Object.assign(new Error('simulated fsync failure'), { code: 'EIO' });
    return realFsync(fd);
  });
  assert.throws(() => record.append(input('a')), { code: 'EIO' });

  mock.restoreAll();
  // The first fsync is the failed file fsync of the append, not the directory. The second is the
  // fsync that makes the rollback truncate durable. Neither is a directory fsync.
  assert.deepEqual(targets, ['file', 'file']);
  assert.deepEqual(fs.readFileSync(file), bytes);
  assert.deepEqual(record.all(), before);
  assert.equal(record.append(input('a')).seq, 2);
}));

test('a failed truncate after a failed fsync marks the handle broken', () => withDir((dir) => {
  const record = openEventRecord(dir);
  record.append(input('a'));

  mock.method(fs, 'fsyncSync', () => {
    throw Object.assign(new Error('simulated fsync failure'), { code: 'EIO' });
  });
  mock.method(fs, 'ftruncateSync', () => {
    throw Object.assign(new Error('simulated truncate failure'), { code: 'EIO' });
  });
  assert.throws(() => record.append(input('a')), /simulated fsync failure/);

  mock.restoreAll();
  assert.throws(() => record.append(input('a')), /broken/);
}));

test('a complete valid last line without a trailing newline is refused', () => withDir((dir) => {
  const file = path.join(dir, FILE);
  fs.writeFileSync(file, eventLine({ caseId: 'a' }).slice(0, -1)); // no '\n'
  const before = read(dir);

  assert.throws(() => openEventRecord(dir), /no newline/);
  assert.equal(read(dir), before);
}));

test('a line with a missing top-level key is refused', () => withDir((dir) => {
  const ev = { id: crypto.randomUUID(), caseId: 'a', seq: 2, actor: user, type: 'note', payload: {} }; // no ts
  assertOpenRefuses(dir, JSON.stringify(ev) + '\n', /unexpected or missing keys/);
}));

test('an invalid line written by another writer is refused on the next append, with the file unchanged', () => withDir((dir) => {
  const file = path.join(dir, FILE);
  const a = openEventRecord(dir);
  const b = openEventRecord(dir);
  b.append(input('a'));
  fs.appendFileSync(file, 'not json\n');
  const before = read(dir);

  assert.throws(() => a.append(input('a')), (err) => isLineError(err) && /not valid JSON/.test(err.message));
  assert.equal(read(dir), before);
}));

test('a close error does not replace the write error that caused the failure', () => withDir((dir) => {
  const record = openEventRecord(dir); // brand-new store
  const realFsync = fs.fsyncSync;
  const realClose = fs.closeSync;
  let fsyncs = 0;
  try {
    mock.method(fs, 'fsyncSync', (fd) => {
      fsyncs += 1;
      if (fsyncs === 1) throw Object.assign(new Error('simulated fsync failure'), { code: 'EIO' });
      return realFsync(fd);
    });
    const close = mock.method(fs, 'closeSync', (fd) => {
      realClose(fd); // really close, so the test does not leak the descriptor
      throw Object.assign(new Error('simulated close failure'), { code: 'EBADF' });
    });
    assert.throws(() => record.append(input('a')), { code: 'EIO' });
    assert.equal(close.mock.callCount(), 1);
  } finally {
    mock.restoreAll();
  }
  assert.equal(read(dir), ''); // the failed bytes were rolled back
  assert.equal(record.append(input('a')).seq, 1);
}));

// Counts fsyncs of the store directory. A directory fd is the one fs.openSync(dir, 'r') returns;
// it is forgotten at close, so a reused fd number is not counted. onFsync(n) runs before the
// n-th directory fsync and may throw to fail it. The caller calls mock.restoreAll().
function spyDirFsync(dir, onFsync) {
  const realOpen = fs.openSync;
  const realClose = fs.closeSync;
  const realFsync = fs.fsyncSync;
  const dirFds = new Set();
  const seen = { count: 0 };
  mock.method(fs, 'openSync', (p, ...rest) => {
    const fd = realOpen(p, ...rest);
    if (p === dir && rest[0] === 'r') dirFds.add(fd);
    return fd;
  });
  mock.method(fs, 'closeSync', (fd) => {
    dirFds.delete(fd);
    return realClose(fd);
  });
  mock.method(fs, 'fsyncSync', (fd) => {
    if (dirFds.has(fd)) {
      seen.count += 1;
      onFsync(seen.count);
    }
    return realFsync(fd);
  });
  return seen;
}

test('a brand-new store fsyncs its directory once, on the first append only', () => withDir((dir) => {
  const record = openEventRecord(dir); // no file yet
  const dirSyncs = spyDirFsync(dir, () => {});
  try {
    record.append(input('a'));
    assert.equal(dirSyncs.count, 1);
    record.append(input('a'));
    assert.equal(dirSyncs.count, 1);
  } finally {
    mock.restoreAll();
  }
}));

test('a failed directory fsync fails the append, rolls the file back, and the retry fsyncs the directory again', () => withDir((dir) => {
  const record = openEventRecord(dir); // brand-new store
  const dirSyncs = spyDirFsync(dir, (n) => {
    if (n === 1) throw Object.assign(new Error('simulated directory fsync failure'), { code: 'EIO' });
  });
  try {
    assert.throws(() => record.append(input('a')), { code: 'EIO' });
    assert.equal(dirSyncs.count, 1);
    assert.equal(read(dir), ''); // truncated back to 0 bytes
    assert.deepEqual(record.all(), []);

    const ev = record.append(input('a')); // retry on the same handle
    assert.equal(dirSyncs.count, 2);
    assert.equal(ev.seq, 1);
  } finally {
    mock.restoreAll();
  }
  assert.equal(storedLines(dir).length, 1);
  assert.equal(openEventRecord(dir).all().length, 1);
}));

test('a close error after a durable write: append throws EBADF, the event stays on disk, the next append reloads', () => withDir((dir) => {
  const record = openEventRecord(dir); // brand-new store
  const realClose = fs.closeSync;
  let threw = false;
  mock.method(fs, 'closeSync', (fd) => {
    // On a new store the directory is closed inside fsyncDir before the file, so skip directory fds.
    if (!threw && !fs.fstatSync(fd).isDirectory()) {
      threw = true;
      realClose(fd); // really close, so the test does not leak the descriptor
      throw Object.assign(new Error('simulated close failure'), { code: 'EBADF' });
    }
    return realClose(fd);
  });
  try {
    assert.throws(() => record.append(input('a')), { code: 'EBADF' });
  } finally {
    mock.restoreAll();
  }
  assert.equal(storedLines(dir).length, 1); // write and fsync succeeded, so the event is on disk

  const second = record.append(input('a')); // the handle reloads because the file size changed
  assert.equal(second.seq, 2);
  assert.equal(record.all().length, 2);
  assert.equal(storedLines(dir).length, 2);
}));

test('a directory fsync that fails with EIO, then a directory close that fails with EBADF: append throws EIO', () => withDir((dir) => {
  const record = openEventRecord(dir); // brand-new store
  const realFsync = fs.fsyncSync;
  const realClose = fs.closeSync;
  let dirFsyncs = 0;
  let dirCloses = 0;
  try {
    // The file fsync runs first and passes. The directory fsync is the second fsync call,
    // so the directory fd is picked by fstat, not by call order.
    mock.method(fs, 'fsyncSync', (fd) => {
      if (fs.fstatSync(fd).isDirectory()) {
        dirFsyncs += 1;
        throw Object.assign(new Error('simulated directory fsync failure'), { code: 'EIO' });
      }
      return realFsync(fd);
    });
    mock.method(fs, 'closeSync', (fd) => {
      if (!fs.fstatSync(fd).isDirectory()) return realClose(fd);
      dirCloses += 1;
      realClose(fd); // really close, so the test does not leak the descriptor
      throw Object.assign(new Error('simulated close failure'), { code: 'EBADF' });
    });
    assert.throws(() => record.append(input('a')), { code: 'EIO' });
    assert.equal(dirFsyncs, 1);
    assert.equal(dirCloses, 1);
  } finally {
    mock.restoreAll();
  }
  assert.equal(read(dir), ''); // the failed bytes were rolled back
  assert.deepEqual(record.all(), []);
}));

test('a store file left empty by a failed first append: the next append after a reopen fsyncs the directory', () => withDir((dir) => {
  const realWriteSync = fs.writeSync;
  let writes = 0;
  try {
    mock.method(fs, 'writeSync', (fd, buf, off, len) => {
      writes += 1;
      if (writes === 1) throw Object.assign(new Error('simulated write failure'), { code: 'EIO' }); // nothing written
      return realWriteSync(fd, buf, off, len);
    });
    assert.throws(() => openEventRecord(dir).append(input('a')), { code: 'EIO' });
  } finally {
    mock.restoreAll();
  }
  // Rolled back to 0 bytes. The file exists, but its directory entry was never fsynced.
  assert.ok(fs.existsSync(path.join(dir, FILE)));
  assert.equal(read(dir), '');

  // The file exists, so only its size shows that the directory entry is not durable yet.
  const record = openEventRecord(dir);
  const realFsync = fs.fsyncSync;
  let dirSyncs = 0;
  try {
    mock.method(fs, 'fsyncSync', (fd) => {
      if (fs.fstatSync(fd).isDirectory()) dirSyncs += 1;
      return realFsync(fd);
    });
    record.append(input('a'));
  } finally {
    mock.restoreAll();
  }
  assert.equal(dirSyncs, 1);
  assert.equal(storedLines(dir).length, 1);
}));

test('a rollback truncate is fsynced after it runs, and the original error is rethrown', () => withDir((dir) => {
  // The directory fsync runs only on a brand-new store (or one whose file has no bytes yet), so this
  // test uses a brand-new store. The append writes a complete line and fsyncs it, the directory
  // fsync fails, and the rollback must truncate and then fsync the file.
  const record = openEventRecord(dir);
  const before = read(dir);
  const realFsync = fs.fsyncSync;
  const realTruncate = fs.ftruncateSync;
  const calls = []; // in call order
  const isDir = (fd) => fs.fstatSync(fd).isDirectory();
  try {
    mock.method(fs, 'fsyncSync', (fd) => {
      if (isDir(fd)) {
        calls.push('fsync dir');
        throw Object.assign(new Error('simulated directory fsync failure'), { code: 'EIO' });
      }
      calls.push('fsync file');
      return realFsync(fd);
    });
    mock.method(fs, 'ftruncateSync', (fd, len) => {
      calls.push('truncate');
      return realTruncate(fd, len);
    });
    assert.throws(() => record.append(input('a')), { code: 'EIO' });
  } finally {
    mock.restoreAll();
  }
  assert.deepEqual(calls, ['fsync file', 'fsync dir', 'truncate', 'fsync file']);
  assert.equal(read(dir), before);
  assert.deepEqual(record.all(), []);
}));

test('a rollback whose fsync fails marks the handle broken, and the original error is still rethrown', () => withDir((dir) => {
  const record = openEventRecord(dir); // brand-new store
  const realFsync = fs.fsyncSync;
  let fileFsyncs = 0;
  try {
    mock.method(fs, 'fsyncSync', (fd) => {
      if (fs.fstatSync(fd).isDirectory()) {
        throw Object.assign(new Error('simulated directory fsync failure'), { code: 'EIO' });
      }
      fileFsyncs += 1;
      if (fileFsyncs === 2) throw Object.assign(new Error('simulated rollback fsync failure'), { code: 'EIO' });
      return realFsync(fd);
    });
    assert.throws(() => record.append(input('a')), /simulated directory fsync failure/);
  } finally {
    mock.restoreAll();
  }
  assert.equal(fileFsyncs, 2); // the append's file fsync, then the rollback fsync
  assert.throws(() => record.append(input('a')), /broken/);
}));
