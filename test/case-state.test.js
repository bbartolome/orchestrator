import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  CLOSURE_REASON,
  CaseStateError,
  applyEvent,
  blockReason,
  checkEvent,
  evidenceBlockJustification,
  foldCase,
  legalSteps,
} from '../src/case-state.js';

const USER = { kind: 'user' };
const SYS = { kind: 'system' };
const ROLE = { kind: 'role', role: 'builder' };

const NO_CHILDREN = { openChildren: 0 };
const ONE_CHILD = { openChildren: 1 };
const OUTCOME_PASSES = { acceptanceEvidence: true, blockerOpen: false, openChildren: 0 };
// The U10 approval guard: a slot must be filled in this entry before the user may approve.
const SLOT_FILLED = { slotFilled: true };
const MERGE_FACTS = [
  'merged',
  'mandatoryChecksPass',
  'objectivesTested',
  'inScope',
  'policyTasksDone',
  'handoffSent',
];
const MERGE_PASSES = Object.fromEntries(MERGE_FACTS.map((fact) => [fact, true]));
const OPEN_CHANGE = ['Intake', 'Define', 'Plan', 'Execute', 'Verify'];
const OPEN_TASK = ['Understand', 'Implement', 'SelfCheck', 'Integrate'];

// A fake event. Only type, payload and actor affect the state. id and ts are fixed here.
function ev(type, payload = {}, actor = USER, overrides = {}) {
  return {
    id: 'e1',
    caseId: 'c1',
    seq: 1,
    actor,
    type,
    payload,
    ts: '2026-01-01T00:00:00.000Z',
    ...overrides,
  };
}

const refused = (reason) => ({ ok: false, reason });

function throwsCaseState(fn, message) {
  assert.throws(fn, (err) => err instanceof CaseStateError && err.message === message);
}

// Happy paths as [event, facts] steps. The facts pass every guard on the way.
const CHANGE_HAPPY = [
  [ev('change.created'), {}],
  [ev('change.accepted'), {}],
  [ev('change.requirements_approved', {}, USER), SLOT_FILLED],
  [ev('change.plan_approved', {}, USER), SLOT_FILLED],
  [ev('change.tasks_resolved', {}, SYS), NO_CHILDREN],
  [ev('change.outcome_accepted', {}, USER), OUTCOME_PASSES],
];
const TASK_HAPPY = [
  [ev('task.created', { parentCaseId: 'p1' }), {}],
  [ev('task.scope_recorded'), {}],
  [ev('task.change_complete'), {}],
  [ev('task.checks_passed'), { selfCheckPassed: true }],
  [ev('task.merged', {}, SYS), MERGE_PASSES],
];
const HAPPY = { change: CHANGE_HAPPY, task: TASK_HAPPY };
const CHANGE_EVENTS = CHANGE_HAPPY.map(([event]) => event);
const TASK_EVENTS = TASK_HAPPY.map(([event]) => event);

// The state names in order. stateAt(kind, name) folds the happy-path events that lead to name.
const NAMES = {
  change: ['None', 'Intake', 'Define', 'Plan', 'Execute', 'Verify'],
  task: ['None', 'Understand', 'Implement', 'SelfCheck', 'Integrate'],
};
function stateAt(kind, name) {
  const n = NAMES[kind].indexOf(name);
  assert.notEqual(n, -1, `no state ${name} in ${kind}`);
  return foldCase(kind, HAPPY[kind].slice(0, n).map(([event]) => event));
}

// Runs a happy path. checkEvent must pass each step with its facts, then applyEvent applies it.
function walk(kind) {
  let state = foldCase(kind, []);
  const seen = [];
  for (const [event, facts] of HAPPY[kind]) {
    assert.deepEqual(checkEvent(state, event, facts), { ok: true });
    state = applyEvent(state, event);
    seen.push(state.state);
  }
  return { state, seen };
}

// Section 5.1 edges: [type, from, to, facts that pass the guard, actor].
const CHANGE_EDGES = [
  ['change.created', 'None', 'Intake', {}, USER],
  ['change.accepted', 'Intake', 'Define', {}, USER],
  ['change.requirements_approved', 'Define', 'Plan', SLOT_FILLED, USER],
  ['change.plan_approved', 'Plan', 'Execute', SLOT_FILLED, USER],
  ['change.task_escalated', 'Execute', 'Plan', {}, SYS],
  ['change.task_replan', 'Execute', 'Plan', NO_CHILDREN, SYS],
  ['change.tasks_resolved', 'Execute', 'Verify', NO_CHILDREN, SYS],
  ['change.criterion_unmet', 'Verify', 'Plan', { acceptanceEvidence: false }, SYS],
  ['change.outcome_accepted', 'Verify', 'Closed', OUTCOME_PASSES, USER],
  ['change.rejected', 'Intake', 'Closed', NO_CHILDREN, USER],
  ['change.duplicate', 'Intake', 'Closed', NO_CHILDREN, USER],
  ...OPEN_CHANGE.flatMap((from) => [
    ['change.withdrawn', from, 'Closed', NO_CHILDREN, USER],
    ['change.not_feasible', from, 'Closed', NO_CHILDREN, USER],
  ]),
];

// Section 5.2 edges: [type, from, to, facts that pass the guard, actor, payload].
const TASK_EDGES = [
  ['task.created', 'None', 'Understand', {}, USER, { parentCaseId: 'p1' }],
  ['task.scope_recorded', 'Understand', 'Implement', {}, USER],
  ['task.change_complete', 'Implement', 'SelfCheck', {}, USER],
  [
    'task.check_failed', 'SelfCheck', 'Implement',
    { selfCheckPassed: false, retriesLeft: true }, USER,
  ],
  ['task.checks_passed', 'SelfCheck', 'Integrate', { selfCheckPassed: true }, USER],
  [
    'task.retries_exhausted', 'SelfCheck', 'Closed',
    { selfCheckPassed: false, retriesLeft: false }, SYS,
  ],
  ['task.merged', 'Integrate', 'Closed', MERGE_PASSES, SYS],
  ['task.escalated', 'Understand', 'Closed', {}, ROLE],
  ['task.scope_violation', 'Implement', 'Closed', { outOfScope: true }, SYS],
  ...OPEN_TASK.flatMap((from) => [
    ['task.split', from, 'Closed', {}, ROLE],
    ['task.abandoned', from, 'Closed', {}, ROLE],
  ]),
];

// The edge is legal from its source state when its facts pass, and lands in its target state.
function assertEdge([type, from, to, facts, actor, payload = {}]) {
  const state = stateAt(type.split('.')[0], from);
  assert.equal(state.state, from);
  const event = ev(type, payload, actor);
  assert.deepEqual(checkEvent(state, event, facts), { ok: true });
  assert.equal(applyEvent(state, event).state, to);
}

describe('10.1 bullet 1 (state comes from events only)', () => {
  it('an empty event list gives the initial state of each kind', () => {
    assert.deepEqual(foldCase('change', []), {
      kind: 'change', caseId: null, state: 'None', parent: null, link: null, closure: null,
    });
    assert.deepEqual(foldCase('task', []), {
      kind: 'task', caseId: null, state: 'None', parent: null, link: null, closure: null,
    });
  });

  it('folding the same events twice gives deep-equal states', () => {
    assert.deepEqual(foldCase('change', CHANGE_EVENTS), foldCase('change', CHANGE_EVENTS));
    assert.deepEqual(foldCase('task', TASK_EVENTS), foldCase('task', TASK_EVENTS));
  });

  it('the state does not depend on event id or ts', () => {
    const changed = CHANGE_EVENTS.map((event) => ({
      ...event,
      id: `other-${event.type}`,
      ts: '2030-06-01T12:00:00.000Z',
    }));
    assert.deepEqual(foldCase('change', changed), foldCase('change', CHANGE_EVENTS));
  });

  it('applyEvent returns a new object and does not change its inputs', () => {
    const state = stateAt('change', 'Intake');
    const event = ev('change.accepted');
    const stateBefore = structuredClone(state);
    const eventBefore = structuredClone(event);
    const next = applyEvent(state, event);
    assert.notEqual(next, state);
    assert.deepEqual(state, stateBefore);
    assert.deepEqual(event, eventBefore);
  });

  it('foldCase refuses a kind other than change or task, and events that are not an array', () => {
    assert.throws(() => foldCase('epic', []), TypeError);
    assert.throws(() => foldCase('change', {}), TypeError);
  });
});

describe('5.1 change case happy path reaches Closed with reason Resolved', () => {
  it('each step passes checkEvent and the states run Intake to Closed', () => {
    const { state, seen } = walk('change');
    assert.deepEqual(seen, ['Intake', 'Define', 'Plan', 'Execute', 'Verify', 'Closed']);
    assert.deepEqual(state.closure, { reason: 'Resolved', decider: USER });
    assert.deepEqual(foldCase('change', CHANGE_EVENTS), state);
  });
});

describe('5.1 each change edge is legal from its source state when its facts pass', () => {
  for (const edge of CHANGE_EDGES) {
    const [type, from, to] = edge;
    it(`${type}: ${from} -> ${to}`, () => assertEdge(edge));
  }
});

describe('5.2 task case happy path reaches Closed with reason Resolved', () => {
  it('each step passes checkEvent and the states run Understand to Closed', () => {
    const { state, seen } = walk('task');
    assert.deepEqual(seen, ['Understand', 'Implement', 'SelfCheck', 'Integrate', 'Closed']);
    assert.equal(state.parent, 'p1');
    assert.deepEqual(state.closure, { reason: 'Resolved', decider: SYS });
    assert.deepEqual(foldCase('task', TASK_EVENTS), state);
  });
});

describe('5.2 each task edge is legal from its source state when its facts pass', () => {
  for (const edge of TASK_EDGES) {
    const [type, from, to] = edge;
    it(`${type}: ${from} -> ${to}`, () => assertEdge(edge));
  }
});

describe('5.2 task.check_failed returns to Implement only when retriesLeft is true', () => {
  const state = stateAt('task', 'SelfCheck');
  const event = ev('task.check_failed');
  const reason = 'guard failed for task.check_failed';

  it('passes with selfCheckPassed false and retriesLeft true, and lands in Implement', () => {
    assert.deepEqual(
      checkEvent(state, event, { selfCheckPassed: false, retriesLeft: true }),
      { ok: true },
    );
    assert.equal(applyEvent(state, event).state, 'Implement');
  });

  it('is refused when retriesLeft is false', () => {
    assert.deepEqual(
      checkEvent(state, event, { selfCheckPassed: false, retriesLeft: false }),
      refused(reason),
    );
  });

  it('is refused when retriesLeft is missing', () => {
    assert.deepEqual(checkEvent(state, event, { selfCheckPassed: false }), refused(reason));
  });

  it('is refused when selfCheckPassed is true', () => {
    assert.deepEqual(
      checkEvent(state, event, { selfCheckPassed: true, retriesLeft: true }),
      refused(reason),
    );
  });
});

describe('5.2 task.retries_exhausted closes Escalated only when retriesLeft is false', () => {
  const state = stateAt('task', 'SelfCheck');
  const event = ev('task.retries_exhausted', {}, SYS);

  it('is refused when retriesLeft is true', () => {
    assert.deepEqual(
      checkEvent(state, event, { selfCheckPassed: false, retriesLeft: true }),
      refused('guard failed for task.retries_exhausted'),
    );
  });

  it('passes when retriesLeft is false and closes Escalated', () => {
    const facts = { selfCheckPassed: false, retriesLeft: false };
    assert.deepEqual(checkEvent(state, event, facts), { ok: true });
    assert.deepEqual(applyEvent(state, event).closure, { reason: 'Escalated', decider: SYS });
  });
});

describe('5.2 task.scope_violation happens only when outOfScope is true', () => {
  const state = stateAt('task', 'Implement');
  const event = ev('task.scope_violation', {}, SYS);
  const reason = 'guard failed for task.scope_violation';

  it('is refused when outOfScope is false or missing', () => {
    assert.deepEqual(checkEvent(state, event, { outOfScope: false }), refused(reason));
    assert.deepEqual(checkEvent(state, event, {}), refused(reason));
  });

  it('passes when outOfScope is true', () => {
    assert.deepEqual(checkEvent(state, event, { outOfScope: true }), { ok: true });
  });
});

describe('11 guards: change.tasks_resolved is refused while a child is open', () => {
  it('is refused when openChildren is 1', () => {
    assert.deepEqual(
      checkEvent(stateAt('change', 'Execute'), ev('change.tasks_resolved', {}, SYS), ONE_CHILD),
      refused('guard failed for change.tasks_resolved'),
    );
  });
});

describe('11 guards: change.outcome_accepted needs evidence, no blocker and no open child', () => {
  const state = stateAt('change', 'Verify');
  const event = ev('change.outcome_accepted', {}, USER);
  const reason = 'guard failed for change.outcome_accepted';

  it('is refused when acceptanceEvidence is false', () => {
    assert.deepEqual(
      checkEvent(state, event, { ...OUTCOME_PASSES, acceptanceEvidence: false }),
      refused(reason),
    );
  });

  it('is refused when blockerOpen is true', () => {
    assert.deepEqual(
      checkEvent(state, event, { ...OUTCOME_PASSES, blockerOpen: true }),
      refused(reason),
    );
  });

  it('is refused when openChildren is 1', () => {
    assert.deepEqual(checkEvent(state, event, { ...OUTCOME_PASSES, openChildren: 1 }), refused(reason));
  });

  it('passes when all three facts pass', () => {
    assert.deepEqual(checkEvent(state, event, OUTCOME_PASSES), { ok: true });
  });
});

describe('11 guards: task.merged needs all six facts', () => {
  const state = stateAt('task', 'Integrate');
  const event = ev('task.merged', {}, SYS);
  const reason = 'guard failed for task.merged';

  it('passes when all six facts are true', () => {
    assert.deepEqual(checkEvent(state, event, MERGE_PASSES), { ok: true });
  });

  for (const fact of MERGE_FACTS) {
    it(`is refused when ${fact} is missing or false`, () => {
      const missing = { ...MERGE_PASSES };
      delete missing[fact];
      assert.deepEqual(checkEvent(state, event, missing), refused(reason));
      assert.deepEqual(checkEvent(state, event, { ...MERGE_PASSES, [fact]: false }), refused(reason));
    });
  }
});

describe('11 guards: facts that are not a plain object count as no facts', () => {
  it('a null or string facts argument fails the outcome guard', () => {
    const state = stateAt('change', 'Verify');
    const event = ev('change.outcome_accepted', {}, USER);
    const reason = 'guard failed for change.outcome_accepted';
    assert.deepEqual(checkEvent(state, event, null), refused(reason));
    assert.deepEqual(checkEvent(state, event, 'yes'), refused(reason));
  });
});

describe('10.1 bullet 5 (a closed case does not reopen)', () => {
  const AGAIN = 'case is closed and must not open again';

  it('foldCase throws CaseStateError when an event follows a change closure', () => {
    throwsCaseState(
      () => foldCase('change', [...CHANGE_EVENTS, ev('change.withdrawn', {}, USER)]),
      AGAIN,
    );
  });

  it('foldCase throws CaseStateError when an event follows a task closure', () => {
    throwsCaseState(() => foldCase('task', [...TASK_EVENTS, ev('task.scope_recorded')]), AGAIN);
  });

  it('checkEvent returns ok false with the same reason', () => {
    const closed = foldCase('change', CHANGE_EVENTS);
    assert.deepEqual(
      checkEvent(closed, ev('change.withdrawn', {}, USER), NO_CHILDREN),
      refused(AGAIN),
    );
  });
});

describe('10.1 bullet 5 (a new linked case records new work)', () => {
  it('a change.created with linkedCaseId and work folds and sets link', () => {
    const state = foldCase('change', [
      ev('change.created', { linkedCaseId: 'c0', work: 'Add export' }),
    ]);
    assert.deepEqual(state.link, { caseId: 'c0', work: 'Add export' });
  });

  it('linkedCaseId without work throws', () => {
    throwsCaseState(
      () => foldCase('change', [ev('change.created', { linkedCaseId: 'c0' })]),
      'a linked new case must record new work',
    );
  });

  it('linkedCaseId with an empty work string throws', () => {
    throwsCaseState(
      () => foldCase('change', [ev('change.created', { linkedCaseId: 'c0', work: '' })]),
      'a linked new case must record new work',
    );
  });

  it('linkedCaseId on a non-opening event throws', () => {
    throwsCaseState(
      () => applyEvent(
        stateAt('change', 'Intake'),
        ev('change.accepted', { linkedCaseId: 'c0', work: 'Add export' }),
      ),
      'a link must be on the opening event',
    );
  });

  it('a change case cannot link to itself', () => {
    const event = ev('change.created', { linkedCaseId: 'c1', work: 'Add export' });
    const reason = 'a case cannot link to itself';
    assert.deepEqual(checkEvent(foldCase('change', []), event), refused(reason));
    throwsCaseState(() => applyEvent(foldCase('change', []), event), reason);
  });
});

const CLOSURES = [
  ['change.outcome_accepted', 'Verify', 'Resolved', USER],
  ['change.rejected', 'Intake', 'Rejected', USER],
  ['change.duplicate', 'Intake', 'Duplicate', USER],
  ['change.withdrawn', 'Intake', 'Withdrawn', USER],
  ['change.not_feasible', 'Intake', 'Not feasible', USER],
  ['task.merged', 'Integrate', 'Resolved', SYS],
  ['task.retries_exhausted', 'SelfCheck', 'Escalated', SYS],
  ['task.scope_violation', 'Implement', 'Escalated', SYS],
  ['task.escalated', 'Understand', 'Escalated', ROLE],
  ['task.escalated', 'Understand', 'Escalated', SYS],
  ...OPEN_TASK.flatMap((from) => [
    ['task.split', from, 'Split', ROLE],
    ['task.abandoned', from, 'Abandoned', ROLE],
  ]),
];

describe('10.1 bullet 6 (closure reason and decider)', () => {
  for (const [type, from, reason, actor] of CLOSURES) {
    it(`${type} from ${from} sets reason '${reason}' and decider ${actor.kind}`, () => {
      const next = applyEvent(stateAt(type.split('.')[0], from), ev(type, {}, actor));
      assert.equal(next.state, 'Closed');
      assert.deepEqual(next.closure, { reason, decider: actor });
    });
  }

  it('the decider is a copy of the actor, not the actor object itself', () => {
    const next = applyEvent(stateAt('change', 'Verify'), ev('change.outcome_accepted', {}, USER));
    assert.notEqual(next.closure.decider, USER);
  });

  it('an event that does not close leaves closure null', () => {
    assert.equal(applyEvent(foldCase('change', []), ev('change.created')).closure, null);
  });
});

describe('10.4 actor rules (10.1 bullet 6)', () => {
  it('change.outcome_accepted by a role is refused even when its facts pass', () => {
    const state = stateAt('change', 'Verify');
    const event = ev('change.outcome_accepted', {}, ROLE);
    const reason = 'actor kind role may not write change.outcome_accepted';
    assert.deepEqual(checkEvent(state, event, OUTCOME_PASSES), refused(reason));
    throwsCaseState(() => applyEvent(state, event), reason);
  });

  it('change.outcome_accepted by the system is refused even when its facts pass', () => {
    const state = stateAt('change', 'Verify');
    const event = ev('change.outcome_accepted', {}, SYS);
    const reason = 'actor kind system may not write change.outcome_accepted';
    assert.deepEqual(checkEvent(state, event, OUTCOME_PASSES), refused(reason));
    throwsCaseState(() => applyEvent(state, event), reason);
  });

  it('change.outcome_accepted by a user is allowed', () => {
    const state = stateAt('change', 'Verify');
    const event = ev('change.outcome_accepted', {}, USER);
    assert.deepEqual(checkEvent(state, event, OUTCOME_PASSES), { ok: true });
    assert.equal(applyEvent(state, event).state, 'Closed');
  });

  it('task.merged by a role is refused even when its facts pass', () => {
    const state = stateAt('task', 'Integrate');
    const event = ev('task.merged', {}, ROLE);
    const reason = 'actor kind role may not write task.merged';
    assert.deepEqual(checkEvent(state, event, MERGE_PASSES), refused(reason));
    throwsCaseState(() => applyEvent(state, event), reason);
  });

  it('task.merged by the system is allowed', () => {
    const state = stateAt('task', 'Integrate');
    const event = ev('task.merged', {}, SYS);
    assert.deepEqual(checkEvent(state, event, MERGE_PASSES), { ok: true });
    assert.equal(applyEvent(state, event).state, 'Closed');
  });

  it('task.escalated by a role is allowed', () => {
    const event = ev('task.escalated', {}, ROLE);
    assert.deepEqual(checkEvent(stateAt('task', 'Understand'), event), { ok: true });
  });

  it('task.escalated by the system is allowed', () => {
    const event = ev('task.escalated', {}, SYS);
    assert.deepEqual(checkEvent(stateAt('task', 'Understand'), event), { ok: true });
  });

  it('an event with no actor object is refused with a reason, not a crash', () => {
    const state = stateAt('change', 'Verify');
    const event = { ...ev('change.outcome_accepted'), actor: undefined };
    const result = checkEvent(state, event, OUTCOME_PASSES);
    assert.equal(result.ok, false);
    assert.match(result.reason, /may not write change\.outcome_accepted$/);
  });
});

// Closure actor table. Each row: [type, state it is written from, allowed actor kinds, facts
// that pass its guard]. The allowed kinds are copied from the actors entry of each closure in
// src/case-state.js. Every other kind must be refused, so a removed or widened entry fails here.
const BY_KIND = { user: USER, system: SYS, role: ROLE };
const CLOSURE_ACTORS = [
  ['change.outcome_accepted', 'Verify', ['user'], OUTCOME_PASSES],
  ['change.rejected', 'Intake', ['user'], OUTCOME_PASSES],
  ['change.duplicate', 'Intake', ['user'], OUTCOME_PASSES],
  ['change.withdrawn', 'Intake', ['user'], OUTCOME_PASSES],
  ['change.not_feasible', 'Intake', ['user'], OUTCOME_PASSES],
  ['task.merged', 'Integrate', ['system'], MERGE_PASSES],
  [
    'task.retries_exhausted', 'SelfCheck', ['system'],
    { selfCheckPassed: false, retriesLeft: false },
  ],
  ['task.scope_violation', 'Implement', ['system'], { outOfScope: true }],
  ['task.escalated', 'Understand', ['role', 'system'], {}],
  ['task.split', 'Understand', ['role', 'system'], {}],
  ['task.abandoned', 'Understand', ['role', 'system'], {}],
];

describe('10.4 closure actor table: each closure allows only its listed actor kinds', () => {
  for (const [type, from, allowed, facts] of CLOSURE_ACTORS) {
    it(`${type} from ${from} allows ${allowed.join(' and ')} only`, () => {
      const state = stateAt(type.split('.')[0], from);
      assert.equal(state.state, from);
      for (const [kind, actor] of Object.entries(BY_KIND)) {
        const event = ev(type, {}, actor);
        if (allowed.includes(kind)) {
          assert.deepEqual(checkEvent(state, event, facts), { ok: true });
        } else {
          const reason = `actor kind ${kind} may not write ${type}`;
          assert.deepEqual(checkEvent(state, event, facts), refused(reason));
          throwsCaseState(() => applyEvent(state, event), reason);
        }
      }
    });
  }
});

describe('U10 approval actors and guards (spec 10.4 bullets 1 to 3; spec 10.1 bullet 6)', () => {
  // The two approvals, each with the state it is written from.
  const APPROVALS = [
    ['change.requirements_approved', 'Define'],
    ['change.plan_approved', 'Plan'],
  ];
  // The three system-only events, each with its state and facts that pass its guard.
  const SYSTEM_ONLY = [
    ['change.task_escalated', 'Execute', {}],
    ['change.task_replan', 'Execute', NO_CHILDREN],
    ['change.tasks_resolved', 'Execute', NO_CHILDREN],
    ['change.criterion_unmet', 'Verify', { acceptanceEvidence: false }],
  ];

  // spec 10.4 bullets 2 and 3: only the user approves the requirements and the plan.
  it('a role cannot write change.requirements_approved or change.plan_approved', () => {
    for (const [type, from] of APPROVALS) {
      const state = stateAt('change', from);
      const event = ev(type, {}, ROLE);
      const reason = `actor kind role may not write ${type}`;
      assert.deepEqual(checkEvent(state, event, SLOT_FILLED), refused(reason));
      throwsCaseState(() => applyEvent(state, event), reason);
    }
  });

  // spec 10.4 bullets 2 and 3: the system does not approve the requirements or the plan.
  it('a system actor cannot write change.requirements_approved or change.plan_approved', () => {
    for (const [type, from] of APPROVALS) {
      const state = stateAt('change', from);
      const event = ev(type, {}, SYS);
      const reason = `actor kind system may not write ${type}`;
      assert.deepEqual(checkEvent(state, event, SLOT_FILLED), refused(reason));
      throwsCaseState(() => applyEvent(state, event), reason);
    }
  });

  // spec 10.1 bullet 4 (each event records its actor) and spec 10.4 bullet 1 (a model changes a
  // case only through a proposal): the system alone writes these four events, so a user is refused.
  it('a user cannot write the four system-only change events', () => {
    for (const [type, from, facts] of SYSTEM_ONLY) {
      const state = stateAt('change', from);
      const event = ev(type, {}, USER);
      const reason = `actor kind user may not write ${type}`;
      assert.deepEqual(checkEvent(state, event, facts), refused(reason));
      throwsCaseState(() => applyEvent(state, event), reason);
    }
  });

  // The replan entry has the NO_OPEN guard (legal-steps.js executeSteps gives the step only with no open child).
  it('change.task_replan is refused while a child is open, and offered only with no open child (spec 5.1 line 133; engine.js limit (h))', () => {
    const state = stateAt('change', 'Execute');
    const event = ev('change.task_replan', {}, SYS);
    assert.deepEqual(checkEvent(state, event, { openChildren: 1 }), refused('guard failed for change.task_replan'));
    assert.deepEqual(checkEvent(state, event, NO_CHILDREN), { ok: true });
    assert.equal(legalSteps(state, { openChildren: 1 }).includes('change.task_replan'), false);
    assert.equal(legalSteps(state, NO_CHILDREN).includes('change.task_replan'), true);
  });

  // The closure reason codes are the spec 11 words, and the table uses them.
  it('CLOSURE_REASON holds the spec 11 closure reason codes', () => {
    assert.deepEqual(CLOSURE_REASON, {
      RESOLVED: 'Resolved',
      REJECTED: 'Rejected',
      DUPLICATE: 'Duplicate',
      WITHDRAWN: 'Withdrawn',
      NOT_FEASIBLE: 'Not feasible',
      ESCALATED: 'Escalated',
      SPLIT: 'Split',
      ABANDONED: 'Abandoned',
    });
    assert.equal(Object.isFrozen(CLOSURE_REASON), true);
  });

  // spec 5.1 diagram line 130 (Intake --> Define : accepted) and spec 10.4 bullet 1: the user
  // decides the intake, so a role is refused and a user is allowed.
  it('change.accepted by a role is refused, and by a user is allowed', () => {
    const state = stateAt('change', 'Intake');
    const reason = 'actor kind role may not write change.accepted';
    assert.deepEqual(checkEvent(state, ev('change.accepted', {}, ROLE)), refused(reason));
    throwsCaseState(() => applyEvent(state, ev('change.accepted', {}, ROLE)), reason);
    assert.deepEqual(checkEvent(state, ev('change.accepted', {}, USER)), { ok: true });
    assert.equal(applyEvent(state, ev('change.accepted', {}, USER)).state, 'Define');
  });

  // spec 5.1 diagram lines 131 and 132 and spec 10.4 bullets 2 and 3: a user approval needs
  // slotFilled true. With no facts, or slotFilled false, the guard fails.
  it('a user approval is refused unless slotFilled is true', () => {
    for (const [type, from] of APPROVALS) {
      const state = stateAt('change', from);
      const event = ev(type, {}, USER);
      const reason = `guard failed for ${type}`;
      assert.deepEqual(checkEvent(state, event, {}), refused(reason));
      assert.deepEqual(checkEvent(state, event, { slotFilled: false }), refused(reason));
      assert.deepEqual(checkEvent(state, event, SLOT_FILLED), { ok: true });
    }
  });

  // spec 10.2 bullet 1: the legal steps come from the case state and the facts. The slot fact
  // decides whether each approval is offered from Define or Plan.
  it('legalSteps offers each approval from its state only when slotFilled is true', () => {
    for (const [type, from] of APPROVALS) {
      const state = stateAt('change', from);
      assert.equal(legalSteps(state, { slotFilled: false }).includes(type), false);
      assert.equal(legalSteps(state, SLOT_FILLED).includes(type), true);
    }
  });
});

describe('10.1 bullet 7 (a task case has exactly one parent)', () => {
  it('task.created without parentCaseId throws', () => {
    throwsCaseState(
      () => applyEvent(foldCase('task', []), ev('task.created')),
      'a task case must name its parent in task.created',
    );
  });

  it('task.created with parentCaseId sets parent', () => {
    assert.equal(foldCase('task', [ev('task.created', { parentCaseId: 'p1' })]).parent, 'p1');
  });

  it('a later event with the same parentCaseId is accepted', () => {
    const next = applyEvent(
      stateAt('task', 'Understand'),
      ev('task.scope_recorded', { parentCaseId: 'p1' }),
    );
    assert.equal(next.state, 'Implement');
    assert.equal(next.parent, 'p1');
  });

  it('a later event with a different parentCaseId throws', () => {
    throwsCaseState(
      () => applyEvent(
        stateAt('task', 'Understand'),
        ev('task.scope_recorded', { parentCaseId: 'p2' }),
      ),
      'a task case has exactly one parent',
    );
  });

  it('parentCaseId on a change case throws', () => {
    throwsCaseState(
      () => foldCase('change', [ev('change.created', { parentCaseId: 'p1' })]),
      'a change case has no parent',
    );
  });

  it('a task case cannot name itself as its parent', () => {
    const event = ev('task.created', { parentCaseId: 'c1' });
    const reason = 'a case cannot be its own parent';
    assert.deepEqual(checkEvent(foldCase('task', []), event), refused(reason));
    throwsCaseState(() => applyEvent(foldCase('task', []), event), reason);
  });
});

describe('10.1 bullet 8 (a task case does not expand its scope)', () => {
  it('a second task.scope_recorded is refused', () => {
    const state = stateAt('task', 'Implement');
    const reason = 'event type task.scope_recorded is not legal from state Implement';
    assert.deepEqual(checkEvent(state, ev('task.scope_recorded')), refused(reason));
    throwsCaseState(() => applyEvent(state, ev('task.scope_recorded')), reason);
  });

  it('task.scope_violation is offered from Implement only when outOfScope is true', () => {
    const state = stateAt('task', 'Implement');
    assert.equal(legalSteps(state, { outOfScope: false }).includes('task.scope_violation'), false);
    assert.equal(legalSteps(state, { outOfScope: true }).includes('task.scope_violation'), true);
  });

  it('task.scope_violation closes Escalated', () => {
    const closed = applyEvent(stateAt('task', 'Implement'), ev('task.scope_violation', {}, SYS));
    assert.equal(closed.state, 'Closed');
    assert.deepEqual(closed.closure, { reason: 'Escalated', decider: SYS });
  });
});

describe('10.1 bullet 9 (a parent does not close while a child is open)', () => {
  it('change.outcome_accepted is refused at openChildren 1 and allowed at 0', () => {
    const state = stateAt('change', 'Verify');
    const event = ev('change.outcome_accepted', {}, USER);
    assert.deepEqual(
      checkEvent(state, event, { ...OUTCOME_PASSES, openChildren: 1 }),
      refused('guard failed for change.outcome_accepted'),
    );
    assert.deepEqual(checkEvent(state, event, OUTCOME_PASSES), { ok: true });
  });

  it('change.rejected is refused at openChildren 1 and allowed at 0', () => {
    const state = stateAt('change', 'Intake');
    const event = ev('change.rejected', {}, USER);
    assert.deepEqual(checkEvent(state, event, ONE_CHILD), refused('guard failed for change.rejected'));
    assert.deepEqual(checkEvent(state, event, NO_CHILDREN), { ok: true });
  });

  it('change.withdrawn is refused at openChildren 1 and allowed at 0', () => {
    const state = stateAt('change', 'Verify');
    const event = ev('change.withdrawn', {}, USER);
    assert.deepEqual(
      checkEvent(state, event, ONE_CHILD),
      refused('guard failed for change.withdrawn'),
    );
    assert.deepEqual(checkEvent(state, event, NO_CHILDREN), { ok: true });
  });

  it('legalSteps in Verify with openChildren 1 does not offer change.outcome_accepted', () => {
    const state = stateAt('change', 'Verify');
    assert.equal(
      legalSteps(state, { ...OUTCOME_PASSES, openChildren: 1 }).includes('change.outcome_accepted'),
      false,
    );
    assert.equal(legalSteps(state, OUTCOME_PASSES).includes('change.outcome_accepted'), true);
  });
});

describe('10.1 bullet 9 (blockReason)', () => {
  it('gives a reason while a child is open', () => {
    assert.equal(
      blockReason(stateAt('change', 'Verify'), ONE_CHILD),
      'open task case: 1 child case(s) open',
    );
  });

  it('gives no reason when no child is open', () => {
    assert.equal(blockReason(stateAt('change', 'Verify'), NO_CHILDREN), null);
  });

  it('gives the unknown-status reason when facts is {}', () => {
    assert.equal(blockReason(stateAt('change', 'Verify'), {}), 'child case status is not known');
  });

  it('treats a count that is not a non-negative integer as unknown', () => {
    for (const openChildren of [-1, 1.5, '1', null]) {
      assert.equal(
        blockReason(stateAt('change', 'Verify'), { openChildren }),
        'child case status is not known',
      );
    }
  });

  it('never blocks a task case or a closed change case', () => {
    assert.equal(blockReason(stateAt('task', 'Implement'), {}), null);
    assert.equal(blockReason(foldCase('change', CHANGE_EVENTS), {}), null);
  });
});

describe('10.2 bullet 2 (legalSteps is deterministic)', () => {
  it('the same state and facts give the same array twice', () => {
    const state = stateAt('change', 'Intake');
    assert.deepEqual(legalSteps(state, NO_CHILDREN), legalSteps(state, NO_CHILDREN));
  });

  it('lists the legal steps in table order', () => {
    assert.deepEqual(legalSteps(stateAt('change', 'Intake'), NO_CHILDREN), [
      'change.accepted',
      'change.rejected',
      'change.duplicate',
      'change.withdrawn',
      'change.not_feasible',
    ]);
  });

  it('drops a step whose guard fails on the facts given', () => {
    assert.deepEqual(legalSteps(stateAt('change', 'Intake'), {}), ['change.accepted']);
  });

  it('returns [] for a closed case', () => {
    assert.deepEqual(legalSteps(foldCase('change', CHANGE_EVENTS), NO_CHILDREN), []);
  });
});

describe('input checks: a malformed or foreign event is refused with a reason', () => {
  it('checkEvent returns a reason for a null event, a null payload or an empty type', () => {
    const state = foldCase('change', []);
    const reason = 'event must have a type and a payload object';
    assert.deepEqual(checkEvent(state, null), refused(reason));
    assert.deepEqual(checkEvent(state, { ...ev('change.created'), payload: null }), refused(reason));
    assert.deepEqual(checkEvent(state, { ...ev('change.created'), type: '' }), refused(reason));
  });

  it('a payload that is an array is refused with the event-shape reason', () => {
    const state = foldCase('change', []);
    const event = { ...ev('change.created'), payload: [] };
    const reason = 'event must have a type and a payload object';
    assert.deepEqual(checkEvent(state, event), refused(reason));
    throwsCaseState(() => applyEvent(state, event), reason);
  });

  it('refuses an unknown type, including a name from Object.prototype', () => {
    const state = foldCase('change', []);
    assert.deepEqual(
      checkEvent(state, ev('change.bogus')),
      refused('unknown event type change.bogus'),
    );
    assert.deepEqual(
      checkEvent(state, ev('change.constructor')),
      refused('unknown event type change.constructor'),
    );
  });

  it('refuses an event of the other kind', () => {
    assert.deepEqual(
      checkEvent(foldCase('change', []), ev('task.created', { parentCaseId: 'p1' })),
      refused('event type task.created does not belong to a change case'),
    );
  });

  it('refuses an event that belongs to another case', () => {
    throwsCaseState(
      () => applyEvent(stateAt('change', 'Intake'), ev('change.accepted', {}, USER, { caseId: 'c2' })),
      'event belongs to another case',
    );
  });
});

// Static import, dynamic import(, Date, Math.random, process, fetch or require, as words.
const IMPURE = /^\s*import\s|\bimport\s*\(|\bDate\b|\bMath\.random\b|\bprocess\b|\bfetch\b|\brequire\b/m;

describe('12 decision 3 (purity): the module has no import, clock, random, process or fetch', () => {
  it('src/case-state.js has no static or dynamic import, Date, Math.random, process, fetch or require', () => {
    const source = readFileSync(new URL('../src/case-state.js', import.meta.url), 'utf8');
    assert.doesNotMatch(source, IMPURE);
  });
});

describe('U23 evidenceBlockJustification: the object of the case\'s own last evidence.block (spec 10.8 bullet 3)', () => {
  const block = { type: 'evidence.block', payload: { kind: 'tool_block', reason: 'graph port not configured', refs: ['e1', 'e2'] } };

  it('returns exactly {kind, caseId, reason, refs}, with refs copied', () => {
    const justification = evidenceBlockJustification('c1', block);
    assert.deepEqual(justification, { kind: 'tool_block', caseId: 'c1', reason: 'graph port not configured', refs: ['e1', 'e2'] });
    assert.deepEqual(Object.keys(justification), ['kind', 'caseId', 'reason', 'refs']);
    assert.notEqual(justification.refs, block.payload.refs, 'refs is a copy');
  });

  it('is null when the last event is not a block, and when the case has no events', () => {
    assert.equal(evidenceBlockJustification('c1', { type: 'evidence.attempt', payload: {} }), null);
    assert.equal(evidenceBlockJustification('c1', undefined), null);
  });
});
