import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  SESSION_ATTACHED,
  SESSION_DETACHED,
  bindingOf,
  changesSince,
  changesWithChildren,
  detachBoundary,
  isSessionCaseId,
  sessionCaseId,
  sessionEventProblem,
  sessionIdProblem,
  summaryOf,
} from '../src/sessions.js';
import { CHILD_CLOSING_STATEMENT, blockJustification, blockReason } from '../src/case-state.js';

// U20 pure tests (spec 7.6 and 10.8; Navigator rulings for U20). No engine, no clock, no model call. A token-shaped fixture is built at run
// time, so no secret-shaped literal sits in this file. It is not a real credential.
const FAKE_TOKEN = ['ghp', 'A'.repeat(36)].join('_');
const USER = { kind: 'user' };
const attached = (sessionId, caseId) => ({
  caseId: sessionCaseId(sessionId),
  type: SESSION_ATTACHED,
  actor: USER,
  payload: { sessionId, caseId },
});
const detached = (sessionId, caseId) => ({
  caseId: sessionCaseId(sessionId),
  type: SESSION_DETACHED,
  actor: USER,
  payload: { sessionId, caseId },
});

describe('U20 vocabulary (spec 10.8 bullet 1; Navigator S1 option A; actor user only)', () => {
  it('a well-formed session.attached and session.detached pass', () => {
    assert.equal(sessionEventProblem(attached('s1', 'change-1')), null);
    assert.equal(sessionEventProblem(detached('s1', 'change-1')), null);
  });

  it('the payload is exactly sessionId and caseId: an extra key or a missing key is refused', () => {
    const extra = { ...attached('s1', 'change-1'), payload: { sessionId: 's1', caseId: 'change-1', text: 'hello' } };
    assert.match(sessionEventProblem(extra), /exactly sessionId and caseId/);
    const missing = { ...attached('s1', 'change-1'), payload: { sessionId: 's1' } };
    assert.match(sessionEventProblem(missing), /exactly sessionId and caseId/);
  });

  it('the actor is the user only, with only a kind', () => {
    assert.match(sessionEventProblem({ ...attached('s1', 'c1'), actor: { kind: 'system' } }), /must be the user/);
    assert.match(sessionEventProblem({ ...attached('s1', 'c1'), actor: { kind: 'role', role: 'propose' } }), /must be the user/);
    assert.match(sessionEventProblem({ ...attached('s1', 'c1'), actor: { kind: 'user', role: 'x' } }), /must be the user/);
  });

  it('the caseId must name a change case, not a settings or session stream', () => {
    assert.match(sessionEventProblem(attached('s1', 'settings:repo-a')), /change case/);
    assert.match(sessionEventProblem(attached('s1', 'session:s2')), /change case/);
  });

  it('the event must sit on the session stream of its own sessionId', () => {
    const wrongStream = { ...attached('s1', 'c1'), caseId: 'session:other' };
    assert.match(sessionEventProblem(wrongStream), /session stream of the payload sessionId/);
  });

  it('a type that is not a session event is refused', () => {
    assert.match(sessionEventProblem({ ...attached('s1', 'c1'), type: 'session.opened' }), /event type must be/);
  });

  it('a secret in the payload refuses the event, and the reason names the shape, not the value', () => {
    // The token shape must stand alone (the scan's lookbehind excludes a letter, digit, underscore or hyphen before it), so it is the whole id.
    const why = sessionEventProblem(attached('s1', FAKE_TOKEN));
    assert.match(why, /secret check/);
    assert.equal(why.includes(FAKE_TOKEN), false);
  });

  it('a session id has no colon and no whitespace, and is not empty', () => {
    assert.match(sessionIdProblem(''), /non-empty/);
    assert.match(sessionIdProblem('a:b'), /no colon/);
    assert.match(sessionIdProblem('a b'), /no colon and no whitespace/);
    assert.equal(sessionIdProblem('ok-1'), null);
  });

  it('sessionCaseId is session:<id>, throws for an invalid id, and isSessionCaseId reads the prefix', () => {
    assert.equal(sessionCaseId('s1'), 'session:s1');
    assert.throws(() => sessionCaseId(''), TypeError);
    assert.equal(isSessionCaseId('session:s1'), true);
    assert.equal(isSessionCaseId('change-1'), false);
    assert.equal(isSessionCaseId(undefined), false);
  });
});

describe('U20 binding (Navigator binding option A: the last event of the session stream)', () => {
  it('no event is no binding; attached binds; detached ends it; the last attach wins', () => {
    assert.equal(bindingOf([]), null);
    assert.equal(bindingOf([attached('s1', 'c1')]), 'c1');
    assert.equal(bindingOf([attached('s1', 'c1'), detached('s1', 'c1')]), null);
    assert.equal(bindingOf([attached('s1', 'c1'), attached('s1', 'c2')]), 'c2');
  });
});

describe('U20 changes since the last session (spec 7.6; Navigator changes-since option B; parent condition 1)', () => {
  // Global record indexes: 0 a case event, 1 an attach, 2 a detach of c1, 3 a detach of c2, 4 a detach of c1 from another session,
  // 5 a detach-shaped event on a case stream (not a session stream, so it does not count).
  const entries = [
    { index: 0, event: { caseId: 'c1', type: 'change.created', seq: 1, actor: USER } },
    { index: 1, event: attached('s1', 'c1') },
    { index: 2, event: detached('s1', 'c1') },
    { index: 3, event: detached('s2', 'c2') },
    { index: 4, event: detached('s3', 'c1') },
    { index: 5, event: { caseId: 'c1', type: SESSION_DETACHED, actor: USER, payload: { sessionId: 'x', caseId: 'c1' } } },
  ];

  it('the boundary is the last session.detached that names the case, in any session stream', () => {
    assert.equal(detachBoundary(entries, 'c1'), 4);
    assert.equal(detachBoundary(entries, 'c2'), 3);
  });

  it('a case with no session.detached has no boundary, and that is not a guess', () => {
    assert.equal(detachBoundary(entries, 'c9'), null);
    const result = changesSince([entries[0]], null);
    assert.equal(result.bounded, false);
    assert.equal(result.since, null);
    assert.deepEqual(result.events, [{ recordIndex: 0, seq: 1, type: 'change.created', actor: { kind: 'user' } }]);
  });

  it('with a boundary, only the case events after it are listed, by record index', () => {
    const caseEntries = [
      { index: 0, event: { caseId: 'c1', type: 'change.created', seq: 1, actor: USER } },
      { index: 6, event: { caseId: 'c1', type: 'task.created', seq: 2, actor: { kind: 'system' } } },
    ];
    const result = changesSince(caseEntries, 4);
    assert.equal(result.bounded, true);
    assert.equal(result.since, 4);
    assert.deepEqual(result.events, [{ recordIndex: 6, seq: 2, type: 'task.created', actor: { kind: 'system' } }]);
  });

  it('the result is frozen, so a caller cannot change what was read', () => {
    const result = changesSince([], null);
    assert.equal(Object.isFrozen(result), true);
  });
});

describe('U24 changes with child task cases (spec 7.6; Navigator plan step S3, option B; parent conditions 1 and 3)', () => {
  // Entries are { index, event } of the record. The change case c1 has events at 0 and 3; child t1 at 1 and 4; child t2 at 2 and 5.
  const at = (index, caseId, seq, type) => ({ index, event: { caseId, type, seq, actor: USER } });
  const parts = [
    { caseId: 'c1', entries: [at(0, 'c1', 1, 'change.created'), at(3, 'c1', 2, 'change.plan_approved')] },
    { caseId: 't1', entries: [at(1, 't1', 1, 'task.created'), at(4, 't1', 2, 'evidence.block')] },
    { caseId: 't2', entries: [at(2, 't2', 1, 'task.created'), at(5, 't2', 2, 'evidence.block')] },
  ];
  const listed = (result) => result.events.map(({ caseId, recordIndex, type }) => [caseId, recordIndex, type]);

  it('merges the change case and its child task cases in global record order, each entry with its caseId', () => {
    const result = changesWithChildren(parts, null);
    assert.equal(result.bounded, false);
    assert.equal(result.since, null);
    assert.deepEqual(listed(result), [
      ['c1', 0, 'change.created'],
      ['t1', 1, 'task.created'],
      ['t2', 2, 'task.created'],
      ['c1', 3, 'change.plan_approved'],
      ['t1', 4, 'evidence.block'],
      ['t2', 5, 'evidence.block'],
    ]);
  });

  it('the cursor is the change case\'s: a child event at or before the boundary is not listed, one after it is', () => {
    const result = changesWithChildren(parts, 2);
    assert.equal(result.bounded, true);
    assert.equal(result.since, 2);
    assert.deepEqual(listed(result), [
      ['c1', 3, 'change.plan_approved'],
      ['t1', 4, 'evidence.block'],
      ['t2', 5, 'evidence.block'],
    ]);
  });

  it('a child task case whose events are all at or before the boundary adds nothing, and the result is still bounded', () => {
    const result = changesWithChildren(parts, 5);
    assert.equal(result.bounded, true);
    assert.deepEqual(listed(result), []);
  });

  it('for one case with no children, the events are those of changesSince, with the caseId added', () => {
    const one = [parts[0]];
    assert.deepEqual(
      changesWithChildren(one, 0).events,
      changesSince(one[0].entries, 0).events.map((e) => ({ ...e, caseId: 'c1' })),
    );
  });
});

describe('U20 summary (spec 10.8 bullet 2)', () => {
  it('an open change case: its state, the open child count and the child states', () => {
    const view = { caseId: 'c1', state: { kind: 'change', state: 'Execute' }, facts: { openChildren: 2 } };
    assert.deepEqual(summaryOf(view, [{ caseId: 't1', state: 'Implement' }]), {
      caseId: 'c1',
      kind: 'change',
      state: 'Execute',
      closure: null,
      openChildren: 2,
      children: [{ caseId: 't1', state: 'Implement' }],
    });
  });

  it('a closed case carries its closure reason; an absent count is null, not zero', () => {
    const view = { caseId: 'c1', state: { kind: 'change', state: 'Closed', closure: { reason: 'Resolved' } }, facts: {} };
    const summary = summaryOf(view, []);
    assert.equal(summary.closure, 'Resolved');
    assert.equal(summary.openChildren, null);
    assert.deepEqual(summary.children, []);
  });
});

describe('U20 block justification (spec 3 and 10.8 bullet 3; blockReason and its text unchanged)', () => {
  const PLAN = { kind: 'change', state: 'Plan' };

  it('blockReason keeps its text', () => {
    assert.equal(blockReason(PLAN, { openChildren: 1 }), 'open task case: 1 child case(s) open');
  });

  it('an open child block is the open child ids, sorted, then the closing statement', () => {
    assert.deepEqual(blockJustification(PLAN, { openChildren: 2 }, ['b', 'a']), [
      'open child case: a',
      'open child case: b',
      CHILD_CLOSING_STATEMENT,
    ]);
  });

  it('an unknown count is a block with its own statement, never an empty set', () => {
    assert.deepEqual(blockJustification(PLAN, {}), ['open-child count not known', CHILD_CLOSING_STATEMENT]);
    assert.equal(blockReason(PLAN, {}) !== null, true);
  });

  it('ids that do not match the count are a block with its own statement; the count alone never makes up ids', () => {
    assert.deepEqual(blockJustification(PLAN, { openChildren: 2 }, ['a']), [
      'open child case ids not known',
      CHILD_CLOSING_STATEMENT,
    ]);
  });

  it('null when the case is not a change case, is closed, or has no open child', () => {
    assert.equal(blockJustification({ kind: 'task', state: 'Implement' }, { openChildren: 1 }, ['t1']), null);
    assert.equal(blockJustification({ kind: 'change', state: 'Closed', closure: { reason: 'Resolved' } }, { openChildren: 1 }, ['t1']), null);
    assert.equal(blockJustification(PLAN, { openChildren: 0 }, []), null);
  });

  it('is null exactly when blockReason is null, over a grid of states and counts', () => {
    const states = [PLAN, { kind: 'change', state: 'Verify' }, { kind: 'task', state: 'Implement' }];
    for (const state of states) {
      for (const facts of [{}, { openChildren: 0 }, { openChildren: 1 }, { openChildren: 3 }]) {
        const ids = Array.from({ length: facts.openChildren ?? 0 }, (_, i) => `t${i}`);
        const justification = blockJustification(state, facts, ids);
        assert.equal(justification === null, blockReason(state, facts) === null, JSON.stringify({ state, facts }));
        if (justification !== null) assert.ok(justification.length > 0);
      }
    }
  });
});
