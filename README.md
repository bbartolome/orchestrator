# orchestrator

Orchestrator is a case engine for software development with AI.

A user speaks to a coding agent. The agent sends each request to Orchestrator. Orchestrator keeps the work as cases. It uses rules to find the next legal step. It gives each model call one small, exact job.

The design is in [spec.md](spec.md).

## What this repository contains

This repository contains a library and a loopback-only HTTP server over it (see Server).

The library is in `src/`. The entry point is `src/index.js`. It exports the engine and its helpers. Your code imports them as ES modules.

The tests are in `test/`. They show how each part works.

## Terms

| Term | Meaning |
|---|---|
| Case | A record of one piece of work. It has a state, a case file and an event history. |
| Change case | A case for a change that a user requests. |
| Task case | A case for one task inside a change case. |
| Event | One fact that happened to a case. Events are never changed or deleted. |
| Event record | The file that stores all events. |
| Session | One conversation between the user, the agent and Orchestrator. A session attaches to at most one change case at a time. |
| Profile | A named set of model roles. The profiles are `cloud` (the default), `local-two`, `local-three` and `mixed`. |
| Egress setting | A user setting for each repository. It says which content may go to a cloud model. |

## Requirements

- Node.js 26.x. The version is pinned in `package.json` and in the CI workflow.
- npm.

## Install and check

| Task | Command |
|---|---|
| Install dependencies | `npm ci` |
| Check the syntax of `src/` and `test/` | `npm run build` |
| Run the tests | `npm test` |

## Store the events

The engine writes events to one file: `events.jsonl`. You choose the folder that holds the file. The engine does not choose it for you.

The file uses one line for each event. If the file is not valid, the engine refuses to open it. The engine does not repair it.

## Cloud calls need an egress setting

A cloud model call needs a user setting for the repository. Without the setting, the engine refuses every cloud call. The refusal reason is `no_egress_context`.

A local model call does not need the setting.

## Server

`node src/serve.js --store <dir> --repository-id <id> [--port <n>]` serves the engine and the case viewer on `127.0.0.1` only. It has no authentication.

| Flag | Meaning |
|---|---|
| `--store <dir>` | The folder of the event record. It must already exist. The server does not create it. Required. |
| `--repository-id <id>` | The repository served. Not empty, no colon, no whitespace. Required. |
| `--port <n>` | Default 8080. `0` picks a free port and prints it. |

The server prints `listening on <port>`. It has no model or tool ports. After a cloud egress setting is posted, a call that needs a port answers 503. A request must have no `Origin` header and a `Host` of `127.0.0.1` or `localhost`. A `POST` body must be `application/json` of at most 1048576 bytes.

| Method | Path | Body | Engine call | 200 body |
|---|---|---|---|---|
| GET | `/health` | none | none | `{ok:true}` |
| GET | `/cases` | none | `viewerModel(engine.caseViews())` | the model |
| GET | `/cases.txt` | none | `renderText(viewerModel(engine.caseViews()))` | text |
| POST | `/submit` | command object | `engine.submit(body)` | engine result |
| POST | `/submit-text` | `{actor, caseId, text}` | `engine.submitText(body)` | engine result |
| POST | `/resume` | `{caseId}` | `engine.resume(body.caseId)` | engine result |
| POST | `/settings/repository` | command object | `engine.setRepositorySetting(body)` | engine result |
| POST | `/sessions/attach` | `{actor, caseId, sessionId}` | `engine.attachSession(body)` | engine result |
| POST | `/sessions/detach` | `{actor, caseId, sessionId}` | `engine.detachSession(body)` | engine result |
| POST | `/sessions/case` | `{sessionId}` | `engine.sessionCase(body.sessionId)` | `{ok:true, caseId}` |
| POST | `/cases/block-justification` | `{caseId}` | `engine.blockJustification(body.caseId)` | `{ok:true, justification}` |

| Status | Cause |
|---|---|
| 200 | Success, or an engine result that is not `{ok:false}` |
| 400 | Body is not valid JSON; a POST body is not a plain object; a string-id field (`caseId`, `sessionId`) is missing or not a string; a thrown `TypeError` that is not a missing port |
| 403 | Guard: an `Origin` header, or a `Host` that is not `127.0.0.1` or `localhost` with the server port |
| 404 | Unknown path |
| 405 | Known path, wrong method |
| 409 | Engine returned `{ok:false, reason}` |
| 413 | Body over 1048576 bytes |
| 415 | Guard: a POST body that is not `application/json` |
| 422 | Engine threw `SettingsCaseError` or `SessionCaseError` |
| 500 | Any other thrown error |
| 503 | Engine threw `TypeError` "port ... is missing". Needs an egress setting first |

## Design and limits

- [spec.md section 1](spec.md) explains the purpose.
- [spec.md section 3](spec.md) lists the terms.
- [spec.md section 10](spec.md) lists the requirements.
