# orchestrator

Orchestrator is a case engine for software development with AI. The design is in [spec.md](spec.md).

## Stack

- Language: Node.js, JavaScript with ES modules.
- Runtime: Node 26. The version is pinned in `package.json` (`engines`) and in the CI workflow.
- Package manager: npm.
- Test tool: the built-in `node:test` module, run with `node --test`.

Node 24 was rejected. It is in Maintenance LTS and reaches end of life on 2028-04-30.

## Commands

| Task | Command |
|---|---|
| Install dependencies | `npm ci` |
| Build (syntax check of `src/` and `test/`) | `npm run build` |
| Test | `npm test` |

Each unit uses these commands. A unit changes them only when its unit brief says so.
