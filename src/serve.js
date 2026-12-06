// The HTTP server over the Orchestrator library (U27; u27-http-spec.md, revision 10). It serves the engine and the case viewer on
// 127.0.0.1 only. It imports the library only from ./index.js and changes no engine behavior. The guard, the routes and the server
// are in this one file. Run it: node src/serve.js --store <dir> --repository-id <id> [--port <n>].
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  SessionCaseError,
  SettingsCaseError,
  createEngine,
  openEventRecord,
  renderText,
  repositoryIdProblem,
  viewerModel,
} from './index.js';

// D-2: the body limit, in bytes. The check counts bytes, not characters.
export const BODY_LIMIT = 1048576;
// D-7: the only bind address. There is no --host flag.
const HOST = '127.0.0.1';
const DEFAULT_PORT = 8080;
// D-4: a TypeError with this message is a port that the engine was not given. It answers 503. Every other TypeError answers 400.
const PORT_MISSING = /^port .* is missing/;
const JSON_TYPE = 'application/json; charset=utf-8';
const TEXT_TYPE = 'text/plain; charset=utf-8';
const FLAGS = ['--store', '--repository-id', '--port'];
const CLOSE = { connection: 'close' };

const isPlainObject = (value) => typeof value === 'object' && value !== null && !Array.isArray(value);
const mediaType = (value) => (value ?? '').split(';')[0].trim().toLowerCase();

// Raised for a bad command line. run() turns it into exit code 2.
class UsageError extends Error {
  name = 'UsageError';
}

// An answer: a status, a media type, a body and extra headers.
function json(status, value, headers = {}) {
  return { status, type: JSON_TYPE, body: JSON.stringify(value) ?? 'null', headers };
}

// An error answer (section 4): {ok:false, error, message}. Internal has no message.
function fail(status, error, message, headers = {}) {
  return json(status, message === undefined ? { ok: false, error } : { ok: false, error, message }, headers);
}

// Maps a thrown error to an answer (D-4 and section 4).
function failure(err) {
  if (err instanceof TypeError && PORT_MISSING.test(err.message)) {
    return fail(503, 'PortMissing', `${err.message}; events may already be recorded`);
  }
  if (err instanceof TypeError) return fail(400, 'TypeError', err.message);
  if (err instanceof SettingsCaseError) return fail(422, 'SettingsCaseError', err.message);
  if (err instanceof SessionCaseError) return fail(422, 'SessionCaseError', err.message);
  return fail(500, 'Internal');
}

// The routes (section 3). Each path has one method. run calls the engine with the body. ids lists the string fields that the body
// must hold (400 when one is missing). wrap shapes a result that section 3 wraps. text marks a plain-text answer.
function routeTable(engine) {
  return {
    '/health': { method: 'GET', run: () => ({ ok: true }) },
    '/cases': { method: 'GET', run: () => viewerModel(engine.caseViews()) },
    '/cases.txt': { method: 'GET', run: () => renderText(viewerModel(engine.caseViews())), text: true },
    '/submit': { method: 'POST', run: (body) => engine.submit(body) },
    '/submit-text': { method: 'POST', ids: ['caseId'], run: (body) => engine.submitText(body) },
    '/resume': { method: 'POST', ids: ['caseId'], run: (body) => engine.resume(body.caseId) },
    '/settings/repository': { method: 'POST', run: (body) => engine.setRepositorySetting(body) },
    '/sessions/attach': { method: 'POST', ids: ['caseId', 'sessionId'], run: (body) => engine.attachSession(body) },
    '/sessions/detach': { method: 'POST', ids: ['caseId', 'sessionId'], run: (body) => engine.detachSession(body) },
    '/sessions/case': {
      method: 'POST',
      ids: ['sessionId'],
      run: (body) => engine.sessionCase(body.sessionId),
      wrap: (caseId) => ({ ok: true, caseId }),
    },
    '/cases/block-justification': {
      method: 'POST',
      ids: ['caseId'],
      run: (body) => engine.blockJustification(body.caseId),
      wrap: (justification) => ({ ok: true, justification }),
    },
  };
}

// Answers one request, after the guard and the size check. The order is parse (400), path (404, 405), field check (400), engine call.
function answer(table, method, pathname, raw) {
  let body;
  if (method === 'POST') {
    try {
      body = JSON.parse(raw);
    } catch {
      return fail(400, 'BadJson', 'the body is not valid JSON');
    }
    if (!isPlainObject(body)) return fail(400, 'BadRequest', 'the body must be a JSON object');
  }
  const route = Object.hasOwn(table, pathname) ? table[pathname] : undefined;
  if (route === undefined) return fail(404, 'NotFound', 'no route has this path');
  if (route.method !== method) return fail(405, 'MethodNotAllowed', `this path takes ${route.method}`, { allow: route.method });
  for (const id of route.ids ?? []) {
    if (typeof body[id] !== 'string') return fail(400, 'BadRequest', `${id} must be a string`);
  }
  let result;
  try {
    result = route.run(body);
  } catch (err) {
    return failure(err);
  }
  // D-3: an engine refusal is a 409 with the reason.
  if (route.method === 'POST' && isPlainObject(result) && result.ok === false) {
    return json(409, { ok: false, reason: result.reason ?? null });
  }
  if (route.text) return { status: 200, type: TEXT_TYPE, body: result, headers: {} };
  return json(200, route.wrap ? route.wrap(result) : result);
}

// The router (D-10). It takes a request that the server has read: { method, path, raw }, where raw is the body text. It returns an answer.
// It calls the engine and nothing else.
export function createRouter(engine) {
  const table = routeTable(engine);
  return function handle({ method, path: pathname, raw }) {
    try {
      return answer(table, method, pathname, raw);
    } catch (err) {
      return failure(err);
    }
  };
}

// The request guard (D-5). It runs before any body is read. It returns a refusal, or null when the request may go on.
function guard(req) {
  if (Object.hasOwn(req.headers, 'origin')) return fail(403, 'Forbidden', 'a request with an Origin header is refused', CLOSE);
  const port = req.socket.localPort;
  if (req.headers.host !== `127.0.0.1:${port}` && req.headers.host !== `localhost:${port}`) {
    return fail(403, 'Forbidden', 'the Host header must be 127.0.0.1 or localhost with the port of this server', CLOSE);
  }
  if (req.method === 'POST' && mediaType(req.headers['content-type']) !== 'application/json') {
    return fail(415, 'UnsupportedMediaType', 'a POST body must be application/json', CLOSE);
  }
  return null;
}

// Reads the body up to BODY_LIMIT. It resolves { raw }, or { tooLarge: true } past the limit, or { aborted: true } when the client leaves.
// Past the limit it keeps reading and discards, so the answer can be sent before the client finishes its write.
function readBody(req) {
  return new Promise((resolve) => {
    const chunks = [];
    let size = 0;
    let settled = false;
    const settle = (value) => {
      if (!settled) {
        settled = true;
        resolve(value);
      }
    };
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > BODY_LIMIT) {
        settle({ tooLarge: true });
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => settle({ raw: Buffer.concat(chunks).toString('utf8') }));
    req.on('error', () => settle({ aborted: true }));
    // A client that leaves before the end ends with 'close' and no 'end': settle, so the handler never waits forever.
    req.on('close', () => settle({ aborted: true }));
  });
}

function send(res, { status, type, body, headers }) {
  res.writeHead(status, { ...headers, 'content-type': type, 'content-length': Buffer.byteLength(body) });
  res.end(body);
}

// The HTTP server (D-1). It runs the guard, reads the body, and hands the request to handle. It binds nothing by itself: the caller
// calls listen. requireHostHeader is off so that Node does not answer a request with no Host by itself (400). The guard answers it
// with 403, as D-5 (b) says.
export function createHttpServer(handle) {
  return http.createServer({ requireHostHeader: false }, async (req, res) => {
    const refusal = guard(req);
    if (refusal !== null) {
      send(res, refusal);
      return;
    }
    const read = await readBody(req);
    if (read.aborted) return;
    if (read.tooLarge) {
      send(res, fail(413, 'TooLarge', `the body is over ${BODY_LIMIT} bytes`, CLOSE));
      return;
    }
    send(res, handle({ method: req.method, path: req.url.split('?')[0], raw: read.raw }));
  });
}

function parsePort(text) {
  if (!/^\d{1,5}$/.test(text) || Number(text) > 65535) throw new UsageError('--port must be a number from 0 to 65535');
  return Number(text);
}

// Parses the flags (section 6). It throws a UsageError for an unknown flag, a missing or empty value, a repeated flag, a missing
// required flag, a bad port, or a repository id that is empty or has a colon or whitespace.
export function parseArgs(argv) {
  const values = {};
  for (let i = 0; i < argv.length; i += 1) {
    const flag = argv[i];
    if (!FLAGS.includes(flag)) throw new UsageError(`unknown argument: ${flag}`);
    const value = argv[i + 1];
    if (value === undefined || value === '' || value.startsWith('--')) throw new UsageError(`${flag} needs a value`);
    if (Object.hasOwn(values, flag)) throw new UsageError(`${flag} is given twice`);
    values[flag] = value;
    i += 1;
  }
  if (values['--store'] === undefined) throw new UsageError('--store is required');
  if (values['--repository-id'] === undefined) throw new UsageError('--repository-id is required');
  const why = repositoryIdProblem(values['--repository-id']);
  if (why !== null) throw new UsageError(`--repository-id: ${why}`);
  return {
    store: values['--store'],
    repositoryId: values['--repository-id'],
    port: values['--port'] === undefined ? DEFAULT_PORT : parsePort(values['--port']),
  };
}

// D-9: the store must be an existing directory. It is never created here. Returns the reason, or null.
function storeProblem(store) {
  const resolved = path.resolve(store);
  try {
    return fs.statSync(store).isDirectory() ? null : `store ${resolved} is not a directory`;
  } catch (err) {
    if (err.code === 'ENOENT') return `store ${resolved} does not exist; create it first with: mkdir -p ${resolved}`;
    return `store ${resolved} cannot be checked: ${err.message}`;
  }
}

// Runs the server from a command line. It returns the exit code when the process must stop now, or null when the server runs.
function run(argv) {
  let options;
  try {
    options = parseArgs(argv);
  } catch (err) {
    if (!(err instanceof UsageError)) throw err;
    process.stderr.write(`serve: ${err.message}\nusage: node src/serve.js --store <dir> --repository-id <id> [--port <n>]\n`);
    return 2;
  }
  const problem = storeProblem(options.store);
  if (problem !== null) {
    process.stderr.write(`serve: ${problem}\n`);
    return 2;
  }
  let engine;
  try {
    const record = openEventRecord(options.store);
    engine = createEngine({ record, ports: {}, repositoryId: options.repositoryId });
  } catch (err) {
    process.stderr.write(`serve: the engine did not start: ${err.message}\n`);
    return 1;
  }
  const server = createHttpServer(createRouter(engine));
  server.on('error', (err) => {
    process.stderr.write(`serve: cannot listen on ${HOST}:${options.port}: ${err.message}\n`);
    process.exitCode = 1;
  });
  server.listen(options.port, HOST, () => {
    process.stdout.write(`listening on ${server.address().port}\n`);
    process.stderr.write('no ports are configured: the engine has no model or tool port, so a call that needs one cannot run\n');
  });
  const stop = () => {
    server.close();
    server.closeAllConnections();
  };
  process.once('SIGTERM', stop);
  process.once('SIGINT', stop);
  return null;
}

// D-10: the server runs only when this file is executed directly. The script path is resolved through symlinks, because the module URL is
// the real path.
function isMainScript() {
  try {
    return import.meta.url === pathToFileURL(fs.realpathSync(process.argv[1])).href;
  } catch {
    return false;
  }
}

if (isMainScript()) {
  const code = run(process.argv.slice(2));
  if (code !== null) process.exitCode = code;
}
