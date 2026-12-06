# orchestrator

Orchestrator is a case engine for software development with AI.

A user speaks to a coding agent. The agent sends each request to Orchestrator. Orchestrator keeps the work as cases. It uses rules to find the next legal step. It gives each model call one small, exact job.

The design is in [spec.md](spec.md).

## What this repository contains

This repository contains a library. It has no command-line program and no server.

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

## Design and limits

- [spec.md section 1](spec.md) explains the purpose.
- [spec.md section 3](spec.md) lists the terms.
- [spec.md section 10](spec.md) lists the requirements.
