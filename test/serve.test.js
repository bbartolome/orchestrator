import { after, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { BODY_LIMIT, createHttpServer, createRouter, parseArgs } from '../src/serve.js';
import {
  SESSION_PREFIX,
  SessionCaseError,
  SettingsCaseError,
  createEngine,
  openEventRecord,
  renderText,
  settingsCaseId,
  viewerModel,
} from '../src/index.js';

// U27: the HTTP server (u27-http-spec.md, sections 3, 4, 7). Every test binds 127.0.0.1 on port 0. A failed bind fails the test.
// No test calls a model, a network service or a clock. The record is real and lives in a temp directory.

const here = path.dirname(fileURLToPath(import.meta.url));
const SERVE = path.join(here, '..', 'src', 'serve.js');
const USER = { kind: 'user' };
const REPO = 'r';
const dirs = [];

function tempDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'orch-serve-'));
  dirs.push(dir);
  return dir;
}

after(() => {
  for (const dir of dirs) fs.rmSync(dir, { recursive: true, force: true });
});

// A real engine on a new record, with no ports, as the server runs it.
function realEngine() {
  return createEngine({ record: openEventRecord(tempDir()), ports: {}, repositoryId: REPO });
}

// A fake engine. Each method records its call in calls and returns its answer. A test may replace a method.
function fakeEngine(overrides = {}) {
  const calls = [];
  const method = (name, answer) => (...args) => {
    calls.push({ name, args });
    return answer;
  };
  return {
    calls,
    caseViews: method('caseViews', []),
    submit: method('submit', { status: 'sent' }),
    submitText: method('submitText', { status: 'sent' }),
    resume: method('resume', { status: 'resumed' }),
    setRepositorySetting: method('setRepositorySetting', { ok: true, events: [] }),
    attachSession: method('attachSession', { ok: true, events: [] }),
    detachSession: method('detachSession', { ok: true, events: [] }),
    sessionCase: method('sessionCase', 'case-1'),
    blockJustification: method('blockJustification', null),
    ...overrides,
  };
}

// Starts the server on a free loopback port. A failed bind rejects.
async function start(engine) {
  const server = createHttpServer(createRouter(engine));
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  return {
    port: server.address().port,
    close: () =>
      new Promise((resolve) => {
        server.closeAllConnections();
        server.close(resolve);
      }),
  };
}

async function withServer(engine, fn) {
  const s = await start(engine);
  try {
    return await fn(s.port);
  } finally {
    await s.close();
  }
}

// Sends one request. A body that is not a string is sent as JSON. A string is sent as it is. A header whose value is null is not sent.
function call(port, method, urlPath, { body, headers = {} } = {}) {
  const data = body === undefined ? undefined : Buffer.from(typeof body === 'string' ? body : JSON.stringify(body));
  const sent = data === undefined ? {} : { 'content-type': 'application/json', 'content-length': data.length };
  const merged = { ...sent, ...headers };
  for (const name of Object.keys(merged)) if (merged[name] === null) delete merged[name];
  return new Promise((resolve, reject) => {
    const req = http.request(
      { host: '127.0.0.1', port, method, path: urlPath, headers: merged },
      (res) => {
        const chunks = [];
        res.on('data', (chunk) => chunks.push(chunk));
        res.on('end', () =>
          resolve({ status: res.statusCode, headers: res.headers, text: Buffer.concat(chunks).toString('utf8') }),
        );
      },
    );
    req.on('error', reject);
    req.end(data);
  });
}

const parsed = (res) => JSON.parse(res.text);

// Sends a head by hand on a raw socket and resolves with the whole answer. The head is written as given, so it can omit the Host header.
function rawRequest(port, head) {
  return new Promise((resolve, reject) => {
    const socket = net.connect(port, '127.0.0.1');
    let data = '';
    socket.on('data', (chunk) => {
      data += chunk;
    });
    socket.on('end', () => resolve(data));
    socket.on('error', reject);
    socket.write(head);
  });
}

// An engine with one change case, so that the viewer has a case to show.
function engineWithCase() {
  const engine = realEngine();
  const answer = engine.submit({ type: 'change.created', caseId: 'c1', actor: USER, payload: {} });
  assert.equal(answer.ok, true);
  return engine;
}

// A JSON object of exactly size bytes, with one long string field.
function paddedBody(size) {
  const head = '{"caseId":"c1","pad":"';
  const tail = '"}';
  return head + 'a'.repeat(size - head.length - tail.length) + tail;
}

describe('U27 routes (spec section 3)', () => {
  it('GET /health answers 200 with {ok:true}', async () => {
    await withServer(fakeEngine(), async (port) => {
      const res = await call(port, 'GET', '/health');
      assert.equal(res.status, 200);
      assert.deepEqual(parsed(res), { ok: true });
      assert.match(res.headers['content-type'], /^application\/json/);
    });
  });

  it('GET /cases answers 200 with viewerModel(engine.caseViews()), on a record that holds a case', async () => {
    const engine = engineWithCase();
    await withServer(engine, async (port) => {
      const res = await call(port, 'GET', '/cases');
      assert.equal(res.status, 200);
      assert.match(res.text, /"c1"/);
      assert.deepEqual(parsed(res), JSON.parse(JSON.stringify(viewerModel(engine.caseViews()))));
    });
  });

  it('GET /cases.txt answers 200 text/plain with renderText(viewerModel(engine.caseViews())), on a record that holds a case', async () => {
    const engine = engineWithCase();
    await withServer(engine, async (port) => {
      const res = await call(port, 'GET', '/cases.txt');
      assert.equal(res.status, 200);
      assert.match(res.headers['content-type'], /^text\/plain/);
      assert.match(res.text, /c1/);
      assert.equal(res.text, renderText(viewerModel(engine.caseViews())));
    });
  });

  it('POST /submit passes the command object to engine.submit and returns its result', async () => {
    const engine = fakeEngine({ submit: (command) => ({ status: 'got', type: command.type }) });
    await withServer(engine, async (port) => {
      const res = await call(port, 'POST', '/submit', { body: { type: 'change.created', caseId: 'c1', actor: USER } });
      assert.equal(res.status, 200);
      assert.deepEqual(parsed(res), { status: 'got', type: 'change.created' });
    });
  });

  it('POST /submit-text passes the whole body to engine.submitText', async () => {
    const engine = fakeEngine();
    const body = { actor: USER, caseId: 'c1', text: 'hello' };
    await withServer(engine, async (port) => {
      const res = await call(port, 'POST', '/submit-text', { body });
      assert.equal(res.status, 200);
      assert.deepEqual(parsed(res), { status: 'sent' });
    });
    assert.deepEqual(engine.calls, [{ name: 'submitText', args: [body] }]);
  });

  it('POST /resume passes body.caseId to engine.resume', async () => {
    const engine = fakeEngine();
    await withServer(engine, async (port) => {
      const res = await call(port, 'POST', '/resume', { body: { caseId: 'c1' } });
      assert.equal(res.status, 200);
      assert.deepEqual(parsed(res), { status: 'resumed' });
    });
    assert.deepEqual(engine.calls, [{ name: 'resume', args: ['c1'] }]);
  });

  it('POST /settings/repository passes the command object to engine.setRepositorySetting', async () => {
    const engine = fakeEngine();
    const body = { actor: USER, repositoryId: 'r', profile: 'cloud', setting: { cloud: [] } };
    await withServer(engine, async (port) => {
      const res = await call(port, 'POST', '/settings/repository', { body });
      assert.equal(res.status, 200);
      assert.deepEqual(parsed(res), { ok: true, events: [] });
    });
    assert.deepEqual(engine.calls, [{ name: 'setRepositorySetting', args: [body] }]);
  });

  it('POST /sessions/attach passes the whole body to engine.attachSession', async () => {
    const engine = fakeEngine();
    const body = { actor: USER, caseId: 'c1', sessionId: 's1' };
    await withServer(engine, async (port) => {
      const res = await call(port, 'POST', '/sessions/attach', { body });
      assert.equal(res.status, 200);
      assert.deepEqual(parsed(res), { ok: true, events: [] });
    });
    assert.deepEqual(engine.calls, [{ name: 'attachSession', args: [body] }]);
  });

  it('POST /sessions/detach passes the whole body to engine.detachSession', async () => {
    const engine = fakeEngine();
    const body = { actor: USER, caseId: 'c1', sessionId: 's1' };
    await withServer(engine, async (port) => {
      const res = await call(port, 'POST', '/sessions/detach', { body });
      assert.equal(res.status, 200);
      assert.deepEqual(parsed(res), { ok: true, events: [] });
    });
    assert.deepEqual(engine.calls, [{ name: 'detachSession', args: [body] }]);
  });

  it('POST /sessions/case answers {ok:true, caseId} from engine.sessionCase(body.sessionId)', async () => {
    const engine = fakeEngine();
    await withServer(engine, async (port) => {
      const res = await call(port, 'POST', '/sessions/case', { body: { sessionId: 's1' } });
      assert.equal(res.status, 200);
      assert.deepEqual(parsed(res), { ok: true, caseId: 'case-1' });
    });
    assert.deepEqual(engine.calls, [{ name: 'sessionCase', args: ['s1'] }]);
  });

  it('POST /cases/block-justification answers {ok:true, justification} from engine.blockJustification(body.caseId)', async () => {
    const engine = fakeEngine({ blockJustification: (...args) => {
      engine.calls.push({ name: 'blockJustification', args });
      return ['open child case: c2', 'last statement'];
    } });
    await withServer(engine, async (port) => {
      const res = await call(port, 'POST', '/cases/block-justification', { body: { caseId: 'c1' } });
      assert.equal(res.status, 200);
      assert.deepEqual(parsed(res), { ok: true, justification: ['open child case: c2', 'last statement'] });
    });
    assert.deepEqual(engine.calls, [{ name: 'blockJustification', args: ['c1'] }]);
  });

  it('a wrong method on a known path answers 405 with an allow header', async () => {
    await withServer(fakeEngine(), async (port) => {
      const get = await call(port, 'GET', '/submit');
      assert.equal(get.status, 405);
      assert.equal(get.headers.allow, 'POST');
      assert.deepEqual(parsed(get), { ok: false, error: 'MethodNotAllowed', message: 'this path takes POST' });

      const post = await call(port, 'POST', '/health', { body: {} });
      assert.equal(post.status, 405);
      assert.equal(post.headers.allow, 'GET');
      assert.deepEqual(parsed(post), { ok: false, error: 'MethodNotAllowed', message: 'this path takes GET' });

      const postText = await call(port, 'POST', '/cases.txt', { body: {} });
      assert.equal(postText.status, 405);
      assert.equal(postText.headers.allow, 'GET');
      assert.deepEqual(parsed(postText), { ok: false, error: 'MethodNotAllowed', message: 'this path takes GET' });
    });
  });

  it('an unknown path answers 404', async () => {
    const engine = fakeEngine();
    await withServer(engine, async (port) => {
      const get = await call(port, 'GET', '/nope');
      assert.equal(get.status, 404);
      assert.deepEqual(parsed(get), { ok: false, error: 'NotFound', message: 'no route has this path' });
      const post = await call(port, 'POST', '/nope', { body: { a: 1 } });
      assert.equal(post.status, 404);
    });
    assert.equal(engine.calls.length, 0);
  });

  it('a query string does not change the route', async () => {
    await withServer(fakeEngine(), async (port) => {
      const res = await call(port, 'GET', '/health?x=1');
      assert.equal(res.status, 200);
    });
  });
});

describe('U27 status table (spec section 4)', () => {
  it('400 BadJson: a POST body that is not JSON. The engine is not called', async () => {
    const engine = fakeEngine();
    await withServer(engine, async (port) => {
      const res = await call(port, 'POST', '/submit', { body: 'not json' });
      assert.equal(res.status, 400);
      assert.equal(parsed(res).error, 'BadJson');
      assert.equal(parsed(res).ok, false);
    });
    assert.equal(engine.calls.length, 0);
  });

  it('400 BadRequest: a POST body that is not a plain object. The engine is not called', async () => {
    const engine = fakeEngine();
    await withServer(engine, async (port) => {
      for (const body of ['[]', '"text"', '42', 'null']) {
        const res = await call(port, 'POST', '/submit', { body });
        assert.equal(res.status, 400, body);
        assert.equal(parsed(res).error, 'BadRequest', body);
      }
    });
    assert.equal(engine.calls.length, 0);
  });

  it('400 BadRequest: a missing or non-string id field. The engine is not called', async () => {
    const engine = fakeEngine();
    await withServer(engine, async (port) => {
      const cases = [
        ['/resume', {}],
        ['/resume', { caseId: 5 }],
        ['/submit-text', { actor: USER, text: 'x' }],
        ['/sessions/attach', { actor: USER, caseId: 'c1', sessionId: null }],
        ['/sessions/detach', { actor: USER, sessionId: 's1' }],
        ['/sessions/case', {}],
        ['/cases/block-justification', { caseId: ['c1'] }],
      ];
      for (const [urlPath, body] of cases) {
        const res = await call(port, 'POST', urlPath, { body });
        assert.equal(res.status, 400, urlPath);
        assert.equal(parsed(res).error, 'BadRequest', urlPath);
        assert.match(parsed(res).message, /must be a string/, urlPath);
      }
    });
    assert.equal(engine.calls.length, 0);
  });

  it('400 TypeError: a thrown TypeError that is not a missing port (D-4)', async () => {
    const engine = fakeEngine({
      submit: () => {
        throw new TypeError('bad');
      },
    });
    await withServer(engine, async (port) => {
      const res = await call(port, 'POST', '/submit', { body: {} });
      assert.equal(res.status, 400);
      assert.deepEqual(parsed(res), { ok: false, error: 'TypeError', message: 'bad' });
    });
  });

  it('409: an engine result {ok:false, reason} answers the same reason (D-3)', async () => {
    const engine = fakeEngine({ submit: () => ({ ok: false, reason: 'nope' }) });
    await withServer(engine, async (port) => {
      const res = await call(port, 'POST', '/submit', { body: { type: 'x' } });
      assert.equal(res.status, 409);
      assert.deepEqual(parsed(res), { ok: false, reason: 'nope' });
    });
  });

  it('409 on a real engine: a command with no caseId is passed on and refused by the engine (D-8)', async () => {
    await withServer(realEngine(), async (port) => {
      const res = await call(port, 'POST', '/submit', { body: {} });
      assert.equal(res.status, 409);
      assert.equal(parsed(res).ok, false);
      assert.equal(typeof parsed(res).reason, 'string');
    });
  });

  it('409 on a real engine: a settings command for another repository is refused (D-8)', async () => {
    await withServer(realEngine(), async (port) => {
      const res = await call(port, 'POST', '/settings/repository', { body: { actor: USER, repositoryId: 'other' } });
      assert.equal(res.status, 409);
      assert.equal(parsed(res).reason, "repositoryId is not this engine's repository");
    });
  });

  it('409 on a real engine: a settings command with no repositoryId is passed on and refused (D-8)', async () => {
    await withServer(realEngine(), async (port) => {
      const res = await call(port, 'POST', '/settings/repository', {
        body: { actor: USER, profile: 'cloud', setting: { cloud: [] } },
      });
      assert.equal(res.status, 409);
      assert.equal(parsed(res).reason, "repositoryId is not this engine's repository");
    });
  });

  it('422 SettingsCaseError: a settings case id on a read route, from the real engine', async () => {
    await withServer(realEngine(), async (port) => {
      const res = await call(port, 'POST', '/cases/block-justification', { body: { caseId: settingsCaseId(REPO) } });
      assert.equal(res.status, 422);
      assert.equal(parsed(res).error, 'SettingsCaseError');
      assert.equal(typeof parsed(res).message, 'string');
    });
  });

  it('422 SessionCaseError: a session stream id on resume, from the real engine', async () => {
    await withServer(realEngine(), async (port) => {
      const res = await call(port, 'POST', '/resume', { body: { caseId: `${SESSION_PREFIX}s1` } });
      assert.equal(res.status, 422);
      assert.equal(parsed(res).error, 'SessionCaseError');
    });
  });

  it('422 maps both error classes thrown by the engine', async () => {
    const engine = fakeEngine({
      resume: () => {
        throw new SettingsCaseError('settings:r');
      },
      blockJustification: () => {
        throw new SessionCaseError('session:s');
      },
    });
    await withServer(engine, async (port) => {
      const a = await call(port, 'POST', '/resume', { body: { caseId: 'c1' } });
      assert.equal(a.status, 422);
      assert.equal(parsed(a).error, 'SettingsCaseError');
      const b = await call(port, 'POST', '/cases/block-justification', { body: { caseId: 'c1' } });
      assert.equal(b.status, 422);
      assert.equal(parsed(b).error, 'SessionCaseError');
    });
  });

  it('500 Internal: a fake engine throws Error. The body has no message', async () => {
    const engine = fakeEngine({
      submit: () => {
        throw new Error('x');
      },
    });
    await withServer(engine, async (port) => {
      const res = await call(port, 'POST', '/submit', { body: {} });
      assert.equal(res.status, 500);
      assert.deepEqual(parsed(res), { ok: false, error: 'Internal' });
    });
  });

  it('503 PortMissing: a fake engine throws TypeError "port propose.fill is missing" (D-4)', async () => {
    const engine = fakeEngine({
      submit: () => {
        throw new TypeError('port propose.fill is missing');
      },
    });
    await withServer(engine, async (port) => {
      const res = await call(port, 'POST', '/submit', { body: {} });
      assert.equal(res.status, 503);
      assert.equal(parsed(res).error, 'PortMissing');
      assert.match(parsed(res).message, /events may already be recorded/);
    });
  });
});

describe('U27 request guard (D-5, spec section 7 check 6)', () => {
  it('an Origin header gives 403, even with a bad body. The engine is not called', async () => {
    const engine = fakeEngine();
    await withServer(engine, async (port) => {
      const res = await call(port, 'POST', '/submit', { body: 'not json', headers: { origin: 'http://x.example' } });
      assert.equal(res.status, 403);
      assert.equal(parsed(res).error, 'Forbidden');
      assert.equal(res.headers.connection, 'close');
    });
    assert.equal(engine.calls.length, 0);
  });

  it('an Origin header gives 403 on GET too', async () => {
    await withServer(fakeEngine(), async (port) => {
      const res = await call(port, 'GET', '/health', { headers: { origin: 'null' } });
      assert.equal(res.status, 403);
    });
  });

  it('a Host of evil.example gives 403', async () => {
    await withServer(fakeEngine(), async (port) => {
      const res = await call(port, 'GET', '/health', { headers: { host: 'evil.example' } });
      assert.equal(res.status, 403);
      assert.equal(res.headers.connection, 'close');
    });
  });

  it('a Host of localhost with the port passes', async () => {
    await withServer(fakeEngine(), async (port) => {
      const res = await call(port, 'GET', '/health', { headers: { host: `localhost:${port}` } });
      assert.equal(res.status, 200);
    });
  });

  it('a Host of 127.0.0.1 with the wrong port gives 403', async () => {
    await withServer(fakeEngine(), async (port) => {
      const res = await call(port, 'GET', '/health', { headers: { host: `127.0.0.1:${port + 1}` } });
      assert.equal(res.status, 403);
    });
  });

  it('a request with no Host header gives 403, sent by hand on a raw socket', async () => {
    const engine = fakeEngine();
    await withServer(engine, async (port) => {
      const text = await rawRequest(port, 'GET /health HTTP/1.1\r\nConnection: close\r\n\r\n');
      assert.match(text, /^HTTP\/1\.1 403 /);
      assert.match(text, /connection: close/i);
    });
    assert.equal(engine.calls.length, 0);
  });

  it('a text/plain POST gives 415, even with an oversized body. The engine is not called', async () => {
    const engine = fakeEngine();
    await withServer(engine, async (port) => {
      const res = await call(port, 'POST', '/submit', {
        body: 'x'.repeat(BODY_LIMIT + 1),
        headers: { 'content-type': 'text/plain' },
      });
      assert.equal(res.status, 415);
      assert.equal(parsed(res).error, 'UnsupportedMediaType');
      assert.equal(res.headers.connection, 'close');
    });
    assert.equal(engine.calls.length, 0);
  });

  it('a POST with no content-type header at all gives 415. The engine is not called', async () => {
    const engine = fakeEngine();
    await withServer(engine, async (port) => {
      const res = await call(port, 'POST', '/submit', { body: { type: 'x' }, headers: { 'content-type': null } });
      assert.equal(res.status, 415);
      assert.equal(parsed(res).error, 'UnsupportedMediaType');
    });
    assert.equal(engine.calls.length, 0);
  });

  it('a POST with an empty content-type header gives 415', async () => {
    await withServer(fakeEngine(), async (port) => {
      const res = await call(port, 'POST', '/submit', { body: { type: 'x' }, headers: { 'content-type': '' } });
      assert.equal(res.status, 415);
    });
  });

  it('application/json with a charset passes the media type check', async () => {
    await withServer(fakeEngine(), async (port) => {
      const res = await call(port, 'POST', '/submit', {
        body: { type: 'x' },
        headers: { 'content-type': 'Application/JSON; charset=utf-8' },
      });
      assert.equal(res.status, 200);
    });
  });
});

describe('U27 body limit (D-2, spec section 7 check 7)', () => {
  it('a body of exactly 1048576 bytes reaches the engine path', async () => {
    const text = paddedBody(BODY_LIMIT);
    assert.equal(Buffer.byteLength(text), BODY_LIMIT);
    const engine = fakeEngine();
    await withServer(engine, async (port) => {
      const res = await call(port, 'POST', '/submit', { body: text });
      assert.equal(res.status, 200);
    });
    assert.equal(engine.calls.length, 1);
    assert.equal(engine.calls[0].args[0].caseId, 'c1');
  });

  it('a body of 1048577 bytes gives 413 with connection close. The engine is not called', async () => {
    const text = paddedBody(BODY_LIMIT + 1);
    assert.equal(Buffer.byteLength(text), BODY_LIMIT + 1);
    const engine = fakeEngine();
    await withServer(engine, async (port) => {
      const res = await call(port, 'POST', '/submit', { body: text });
      assert.equal(res.status, 413);
      assert.equal(parsed(res).error, 'TooLarge');
      assert.equal(res.headers.connection, 'close');
    });
    assert.equal(engine.calls.length, 0);
  });
});

describe('U27 503 path on a real engine (spec section 7 check 9, P4)', () => {
  it('the setting, change.created and change.accepted answer 200, 200, 503 PortMissing', async () => {
    const engine = realEngine();
    await withServer(engine, async (port) => {
      const setting = await call(port, 'POST', '/settings/repository', {
        body: { actor: USER, repositoryId: REPO, profile: 'cloud', setting: { cloud: ['repository', 'case', 'user'] } },
      });
      const created = await call(port, 'POST', '/submit', {
        body: { type: 'change.created', caseId: 'c1', actor: USER, payload: {} },
      });
      const accepted = await call(port, 'POST', '/submit', {
        body: { type: 'change.accepted', caseId: 'c1', actor: USER, payload: {} },
      });
      const statuses = [setting.status, created.status, accepted.status];
      const bodies = [setting.text, created.text, accepted.text];
      assert.deepEqual(statuses, [200, 200, 503], `responses: ${bodies.join(' | ')}`);
      assert.equal(parsed(accepted).error, 'PortMissing');
    });
  });
});

describe('U27 flags (spec section 6)', () => {
  it('reads the three flags and defaults the port to 8080', () => {
    assert.deepEqual(parseArgs(['--store', 'dir', '--repository-id', 'r']), {
      store: 'dir',
      repositoryId: 'r',
      port: 8080,
    });
    assert.equal(parseArgs(['--repository-id', 'r', '--store', 'dir', '--port', '0']).port, 0);
  });

  it('refuses a bad flag, a missing value, a repeat, a missing required flag, a bad port and a bad repository id', () => {
    const bad = [
      ['--store', 'dir', '--repository-id', 'r', '--host', '0.0.0.0'],
      ['--store', 'dir', '--repository-id'],
      ['--store', '', '--repository-id', 'r'],
      ['--store', 'dir', '--store', 'dir2', '--repository-id', 'r'],
      ['--repository-id', 'r'],
      ['--store', 'dir'],
      ['--store', 'dir', '--repository-id', 'r', '--port', 'x'],
      ['--store', 'dir', '--repository-id', 'r', '--port', '65536'],
      ['--store', 'dir', '--repository-id', ''],
      ['--store', 'dir', '--repository-id', ' r'],
      ['--store', 'dir', '--repository-id', 'a:b'],
    ];
    for (const argv of bad) assert.throws(() => parseArgs(argv), { name: 'UsageError' }, argv.join(' '));
  });
});

describe('U27 spawned process (spec section 7 check 8)', () => {
  // Runs the server file with the arguments and waits for it to exit.
  function runServe(args) {
    return new Promise((resolve, reject) => {
      const child = spawn(process.execPath, [SERVE, ...args], { stdio: ['ignore', 'pipe', 'pipe'] });
      let stdout = '';
      let stderr = '';
      child.stdout.on('data', (chunk) => {
        stdout += chunk;
      });
      child.stderr.on('data', (chunk) => {
        stderr += chunk;
      });
      child.on('error', reject);
      child.on('close', (code) => resolve({ code, stdout, stderr }));
    });
  }

  // Starts the server and resolves once it prints its listening line.
  function startServe(args) {
    const child = spawn(process.execPath, [SERVE, ...args], { stdio: ['ignore', 'pipe', 'pipe'] });
    let stderr = '';
    let stdout = '';
    child.stderr.on('data', (chunk) => {
      stderr += chunk;
    });
    const exited = new Promise((resolve) => child.once('close', (code) => resolve(code)));
    return new Promise((resolve, reject) => {
      child.stdout.on('data', (chunk) => {
        stdout += chunk;
        const match = /^listening on (\d+)\n/.exec(stdout);
        if (match !== null) resolve({ child, port: Number(match[1]), exited, stderr: () => stderr });
      });
      child.once('close', (code) => reject(new Error(`exited ${code} before listening: ${stderr}`)));
    });
  }

  it('prints listening on <n>, answers /health and /cases, names the no-ports state, and exits 0 on SIGTERM', async () => {
    const store = tempDir();
    const running = await startServe(['--store', store, '--repository-id', REPO, '--port', '0']);
    try {
      assert.ok(running.port > 0);
      const health = await call(running.port, 'GET', '/health');
      assert.equal(health.status, 200);
      assert.deepEqual(parsed(health), { ok: true });
      const cases = await call(running.port, 'GET', '/cases');
      assert.equal(cases.status, 200);
      assert.deepEqual(parsed(cases), JSON.parse(JSON.stringify(viewerModel(realEngine().caseViews()))));
      // The Host header is sent by hand: a request with the right Host passes, one with no Host gets 403 from the guard.
      const withHost = await rawRequest(
        running.port,
        `GET /health HTTP/1.1\r\nHost: 127.0.0.1:${running.port}\r\nConnection: close\r\n\r\n`,
      );
      assert.match(withHost, /^HTTP\/1\.1 200 /);
      const noHost = await rawRequest(running.port, 'GET /health HTTP/1.1\r\nConnection: close\r\n\r\n');
      assert.match(noHost, /^HTTP\/1\.1 403 /);
      running.child.kill('SIGTERM');
      assert.equal(await running.exited, 0);
      assert.match(running.stderr(), /no ports are configured/);
    } finally {
      if (running.child.exitCode === null) running.child.kill('SIGKILL');
    }
  });

  it('exits 0 on SIGINT as well as SIGTERM', async () => {
    const running = await startServe(['--store', tempDir(), '--repository-id', REPO, '--port', '0']);
    try {
      running.child.kill('SIGINT');
      assert.equal(await running.exited, 0);
    } finally {
      if (running.child.exitCode === null) running.child.kill('SIGKILL');
    }
  });

  it('exits 2 for a missing store, and never creates it (D-9)', async () => {
    const missing = path.join(tempDir(), 'not-made-yet');
    const result = await runServe(['--store', missing, '--repository-id', REPO, '--port', '0']);
    assert.equal(result.code, 2);
    assert.match(result.stderr, /does not exist/);
    assert.match(result.stderr, /mkdir -p/);
    assert.equal(fs.existsSync(missing), false);
  });

  it('exits 2 for a file as the store (D-9)', async () => {
    const file = path.join(tempDir(), 'a-file');
    fs.writeFileSync(file, 'x');
    const result = await runServe(['--store', file, '--repository-id', REPO, '--port', '0']);
    assert.equal(result.code, 2);
    assert.match(result.stderr, /is not a directory/);
  });

  it('exits 2 for an empty, padded or colon-containing repository id', async () => {
    const store = tempDir();
    for (const id of ['', ' r', 'r ', 'a:b']) {
      const result = await runServe(['--store', store, '--repository-id', id, '--port', '0']);
      assert.equal(result.code, 2, JSON.stringify(id));
    }
  });

  it('exits 2 for a bad flag or a missing value', async () => {
    const store = tempDir();
    assert.equal((await runServe(['--store', store, '--repository-id', REPO, '--bogus'])).code, 2);
    assert.equal((await runServe(['--store', store, '--repository-id', REPO, '--port'])).code, 2);
    assert.equal((await runServe(['--store', store, '--repository-id', REPO, '--port', 'abc'])).code, 2);
  });

  it('exits 1 for a taken port, with one line on stderr', async () => {
    const blocker = net.createServer();
    await new Promise((resolve, reject) => {
      blocker.once('error', reject);
      blocker.listen(0, '127.0.0.1', resolve);
    });
    try {
      const { port } = blocker.address();
      const result = await runServe(['--store', tempDir(), '--repository-id', REPO, '--port', String(port)]);
      assert.equal(result.code, 1);
      assert.match(result.stderr, /cannot listen/);
      assert.equal(result.stderr.trim().split('\n').length, 1);
    } finally {
      await new Promise((resolve) => blocker.close(resolve));
    }
  });
});
