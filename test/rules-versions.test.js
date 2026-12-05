import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createEngine, evidenceProblem } from '../src/engine.js';
import { TEST_REPO } from './egress-helper.js';
import { openEventRecord } from '../src/event-record.js';
import { ONTOLOGY_VERSION } from '../src/ontology.js';

// U14, spec 10.6 bullet 2. The evidence event evidence.rules_versions {ontology, policy} records the rule versions that one inference
// used (Navigator decision Q1, session 56f3f04cc1964b9ebaa8e16ae0c305f5). This file tests the vocabulary entry only. The engine call
// that writes the event at each inference use needs the ontology port in the engine, a later unit. Until a case records it, spec 10.6
// bullet 2 is NOT MET.
const USER = { kind: 'user' };
const SYSTEM = { kind: 'system' };
const VERSIONS = { ontology: ONTOLOGY_VERSION, policy: 'policy-rules-1' };

function tmpDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'orch-rules-versions-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

describe('evidence.rules_versions: the vocabulary entry (spec 10.6 bullet 2; U14)', () => {
  it('accepts a payload of exactly the keys ontology and policy, each a non-empty string, in any key order', () => {
    assert.equal(evidenceProblem('evidence.rules_versions', VERSIONS), null);
    assert.equal(evidenceProblem('evidence.rules_versions', { policy: VERSIONS.policy, ontology: VERSIONS.ontology }), null);
  });

  it('refuses a missing key, an extra key, an empty string, a value that is not a string, and an empty payload, each with a message', () => {
    const payloads = [
      { ontology: VERSIONS.ontology },
      { ...VERSIONS, graph: 'x' },
      { ontology: '', policy: VERSIONS.policy },
      { ontology: VERSIONS.ontology, policy: 7 },
      {},
    ];
    for (const payload of payloads) {
      const problem = evidenceProblem('evidence.rules_versions', payload);
      assert.equal(typeof problem, 'string', JSON.stringify(payload));
      assert.match(problem, /ontology and policy/);
    }
  });

  it('a submitted evidence.rules_versions command is refused before any rule is read: only the engine writes evidence (spec 12 decision 2)', (t) => {
    const record = openEventRecord(tmpDir(t));
    const engine = createEngine({ repositoryId: TEST_REPO, record, ports: {} });
    const result = engine.submit({ type: 'evidence.rules_versions', caseId: 'c1', actor: SYSTEM, payload: VERSIONS });
    assert.deepEqual(result, { ok: false, reason: 'evidence events are written by the engine only' });
    assert.equal(record.all().length, 0);
  });

  it('an old store still folds: a case with evidence.rules_versions has the same state and facts as the same case without it (spec 10.1; spec 12 decision 10)', (t) => {
    const plain = openEventRecord(tmpDir(t));
    const versioned = openEventRecord(tmpDir(t));
    plain.append({ caseId: 'c1', actor: USER, type: 'change.created', payload: {} });
    versioned.append({ caseId: 'c1', actor: USER, type: 'change.created', payload: {} });
    versioned.append({ caseId: 'c1', actor: SYSTEM, type: 'evidence.rules_versions', payload: VERSIONS });
    assert.equal(versioned.byCase('c1').at(-1).type, 'evidence.rules_versions');
    const before = createEngine({ repositoryId: TEST_REPO, record: plain, ports: {} });
    const after = createEngine({ repositoryId: TEST_REPO, record: versioned, ports: {} });
    assert.deepEqual(after.state('c1'), before.state('c1'));
    assert.deepEqual(after.facts('c1'), before.facts('c1'));
  });
});
