import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { legalSteps as eventTypesFor } from '../src/case-state.js';
import { STEP_ACTIONS, legalSteps, selectStep } from '../src/legal-steps.js';

// Spec 6 and 10.2. Every fact value is fake: no model, file, clock or network is used.
const U = undefined;
const CHANGE_STATES = ['None', 'Intake', 'Define', 'Plan', 'Execute', 'Verify', 'Closed'];
const TASK_STATES = ['None', 'Understand', 'Implement', 'SelfCheck', 'Integrate', 'Closed'];
const MERGE_KEYS = ['merged', 'mandatoryChecksPass', 'objectivesTested', 'inScope', 'policyTasksDone', 'handoffSent'];

const caseIn = (kind, state) => ({
  kind,
  caseId: 'c1',
  state,
  parent: kind === 'task' ? 'p1' : null,
  link: null,
  closure: null,
});
const change = (state) => caseIn('change', state);
const task = (state) => caseIn('task', state);
// Steps of a state with these facts and the last event (null when none is given).
const at = (state, facts, lastEvent = null) => legalSteps(state, lastEvent, facts);

// Every combination of the values for each key. An undefined value leaves the key out.
function profiles(spec) {
  let out = [{}];
  for (const [key, values] of Object.entries(spec)) {
    out = out.flatMap((p) => values.map((v) => (v === U ? p : { ...p, [key]: v })));
  }
  return out;
}

const CHANGE_SPEC = {
  openChildren: [0, 1, U],
  acceptanceEvidence: [true, false, U],
  blockerOpen: [true, false, U],
  slotFilled: [true, false, U],
  childEscalated: [true, false, U],
  childReplan: [true, false, U],
  pendingWorkItem: [true, false, U],
};
const TASK_SPEC = {
  selfCheckPassed: [true, false, null, U],
  retriesLeft: [true, false, U],
  outOfScope: [true, false, U],
  ...Object.fromEntries(MERGE_KEYS.map((k) => [k, [true, false, U]])),
};

// Checks that each step has a known action, and that each target is a legal next event of its
// state (or, for a release step, of a new task case). A null target is allowed only for code_work and fill_slot.
function assertEveryStepIsLegal(state, facts) {
  const where = `${state.kind}/${state.state} ${JSON.stringify(facts)}`;
  for (const step of at(state, facts)) {
    assert.ok(STEP_ACTIONS.includes(step.action), `${where}: unknown action ${step.action}`);
    // A null target is allowed only for code_work and fill_slot (see the header of src/legal-steps.js).
    if (step.target === null) {
      assert.ok(['code_work', 'fill_slot'].includes(step.action), `${where}: ${step.action} may not have a null target`);
      continue;
    }
    const legal = step.opens === 'task' ? eventTypesFor(task('None'), facts) : eventTypesFor(state, facts);
    for (const target of step.targets ?? [step.target]) {
      assert.ok(legal.includes(target), `${where}: ${target} is not a legal next event`);
    }
  }
}

describe('10.2 bullet 5 (a step is done only when it is legal) and bullet 1 (steps come from the state and facts)', () => {
  it('every step of every change state and fact combination is legal and has a known action', () => {
    for (const s of CHANGE_STATES) {
      for (const f of profiles(CHANGE_SPEC)) assertEveryStepIsLegal(change(s), f);
    }
  });

  it('every step of every task state and fact combination is legal and has a known action', () => {
    for (const s of TASK_STATES) {
      for (const f of profiles(TASK_SPEC)) assertEveryStepIsLegal(task(s), f);
    }
  });

  it('None and Closed states have no steps, with any facts', () => {
    for (const f of profiles(CHANGE_SPEC)) {
      assert.deepEqual(at(change('None'), f), []);
      assert.deepEqual(at(change('Closed'), f), []);
    }
    for (const f of profiles(TASK_SPEC)) {
      assert.deepEqual(at(task('None'), f), []);
      assert.deepEqual(at(task('Closed'), f), []);
    }
  });

  it('an unknown kind has no steps, and a non-object state is refused', () => {
    assert.deepEqual(at({ kind: 'other', state: 'Intake' }, {}), []);
    assert.throws(() => at(null, {}), TypeError);
    assert.throws(() => at('Intake', {}), TypeError);
  });
});

describe('5.1 change case steps (spec 6, 7.3, 7.4, 10.4)', () => {
  it('Intake: accept is a step with no fact; reject and duplicate need no open child', () => {
    assert.deepEqual(at(change('Intake'), {}), [{ action: 'ask_user', target: 'change.accepted' }]);
    assert.deepEqual(at(change('Intake'), { openChildren: 0 }), [
      { action: 'ask_user', target: 'change.accepted', targets: ['change.accepted', 'change.rejected', 'change.duplicate'] },
    ]);
  });

  it('Define: an unfilled slot gives fill_slot with no target; a filled slot gives the approval, never the approved event directly', () => {
    assert.deepEqual(at(change('Define'), { slotFilled: false }), [
      { action: 'fill_slot', slot: 'requirements', target: null },
    ]);
    assert.deepEqual(at(change('Define'), { slotFilled: true }), [
      { action: 'ask_approval', target: 'change.requirements_approved', options: ['Approve', 'Amend', 'Reject'] },
    ]);
    assert.deepEqual(at(change('Define'), {}), []);
  });

  it('Plan: the same two steps for the plan (spec 858 each new plan)', () => {
    assert.deepEqual(at(change('Plan'), { slotFilled: false }), [
      { action: 'fill_slot', slot: 'plan', target: null },
    ]);
    assert.deepEqual(at(change('Plan'), { slotFilled: true }), [
      { action: 'ask_approval', target: 'change.plan_approved', options: ['Approve', 'Amend', 'Reject'] },
    ]);
    assert.deepEqual(at(change('Plan'), {}), []);
  });

  it('Execute: an open child blocks the change case, so it has no step (spec 5.1 line 141)', () => {
    assert.deepEqual(at(change('Execute'), { openChildren: 2, childEscalated: false, pendingWorkItem: true }), []);
    assert.deepEqual(at(change('Execute'), { openChildren: U, childEscalated: false, pendingWorkItem: false }), []);
  });

  it('Execute: a child escalation gives record change.task_escalated, and it wins over a pending release', () => {
    assert.deepEqual(
      at(change('Execute'), { openChildren: 0, childEscalated: true, pendingWorkItem: true }),
      [{ action: 'record', target: 'change.task_escalated' }],
    );
  });

  it('Execute: a child closed as Split or Abandoned gives record change.task_replan, and it wins over a pending release (spec 5.1 line 133)', () => {
    assert.deepEqual(
      at(change('Execute'), { openChildren: 0, childEscalated: false, childReplan: true, pendingWorkItem: true }),
      [{ action: 'record', target: 'change.task_replan' }],
    );
    assert.deepEqual(
      at(change('Execute'), { openChildren: 0, childEscalated: false, childReplan: true, pendingWorkItem: false }),
      [{ action: 'record', target: 'change.task_replan' }],
    );
  });

  it('Execute: an escalation wins over a replan, and a replan waits while a child is open', () => {
    assert.deepEqual(
      at(change('Execute'), { openChildren: 0, childEscalated: true, childReplan: true, pendingWorkItem: false }),
      [{ action: 'record', target: 'change.task_escalated' }],
    );
    assert.deepEqual(at(change('Execute'), { openChildren: 1, childEscalated: false, childReplan: true }), []);
  });

  it('Execute: a pending work item is released as a task case (spec 7.4 line 289)', () => {
    assert.deepEqual(
      at(change('Execute'), { openChildren: 0, childEscalated: false, childReplan: false, pendingWorkItem: true }),
      [{ action: 'record', target: 'task.created', opens: 'task' }],
    );
  });

  it('Execute: nothing pending and no escalation gives record change.tasks_resolved', () => {
    assert.deepEqual(
      at(change('Execute'), { openChildren: 0, childEscalated: false, childReplan: false, pendingWorkItem: false }),
      [{ action: 'record', target: 'change.tasks_resolved' }],
    );
  });

  it('Execute: a missing flag fails closed', () => {
    assert.deepEqual(at(change('Execute'), { openChildren: 0, pendingWorkItem: false }), []);
    assert.deepEqual(at(change('Execute'), { openChildren: 0, childEscalated: false, pendingWorkItem: false }), []);
    assert.deepEqual(at(change('Execute'), { openChildren: 0, childEscalated: false, childReplan: false }), []);
    assert.deepEqual(at(change('Execute'), { childEscalated: false, childReplan: false, pendingWorkItem: false }), []);
  });

  it('Verify: no evidence records a criterion that is unmet; evidence with no open block asks for approval', () => {
    assert.deepEqual(at(change('Verify'), { acceptanceEvidence: false }), [
      { action: 'record', target: 'change.criterion_unmet' },
    ]);
    assert.deepEqual(at(change('Verify'), { acceptanceEvidence: true, blockerOpen: false, openChildren: 0 }), [
      { action: 'ask_approval', target: 'change.outcome_accepted', options: ['Approve', 'Amend', 'Reject'] },
    ]);
    assert.deepEqual(at(change('Verify'), { acceptanceEvidence: true, blockerOpen: true, openChildren: 0 }), []);
    assert.deepEqual(at(change('Verify'), { acceptanceEvidence: U, blockerOpen: false, openChildren: 0 }), [
      { action: 'code_work', target: null },
    ]);
  });
});

describe('5.2 task case steps (spec 5.2, 7.4, 10.1 bullets 7 and 8, 11)', () => {
  it('Understand: the objective and scope are recorded, or the case escalates', () => {
    assert.deepEqual(at(task('Understand'), {}), [
      {
        action: 'fill_slot',
        slot: 'objective and scope',
        target: 'task.scope_recorded',
        targets: ['task.scope_recorded', 'task.escalated'],
      },
    ]);
  });

  it('Implement: an out-of-scope change gives a scope violation close; in scope gives code_work', () => {
    assert.deepEqual(at(task('Implement'), { outOfScope: true }), [
      { action: 'close', target: 'task.scope_violation' },
    ]);
    assert.deepEqual(at(task('Implement'), { outOfScope: false }), [
      { action: 'code_work', target: 'task.change_complete' },
    ]);
    assert.deepEqual(at(task('Implement'), {}), []);
  });

  it('SelfCheck with no result yet gives code_work with a null target (the code role runs the tests)', () => {
    assert.deepEqual(at(task('SelfCheck'), {}), [{ action: 'code_work', target: null }]);
  });

  it('SelfCheck: each edge of spec 5.2 lines 150-154 is offered by its own facts', () => {
    assert.deepEqual(at(task('SelfCheck'), { selfCheckPassed: true }), [
      { action: 'record', target: 'task.checks_passed' },
    ]);
    assert.deepEqual(at(task('SelfCheck'), { selfCheckPassed: false, retriesLeft: true }), [
      { action: 'record', target: 'task.check_failed' },
    ]);
    assert.deepEqual(at(task('SelfCheck'), { selfCheckPassed: false, retriesLeft: false }), [
      { action: 'close', target: 'task.retries_exhausted' },
    ]);
  });

  it('SelfCheck: a failed check with unknown retries, or a malformed result, gives no step', () => {
    assert.deepEqual(at(task('SelfCheck'), { selfCheckPassed: false }), []);
    assert.deepEqual(at(task('SelfCheck'), { selfCheckPassed: null, retriesLeft: true }), []);
    assert.deepEqual(at(task('SelfCheck'), { selfCheckPassed: 'yes', retriesLeft: true }), []);
  });

  it('Integrate: all six merge facts exactly true give the merged close (spec 5.2 line 154)', () => {
    const all = Object.fromEntries(MERGE_KEYS.map((k) => [k, true]));
    assert.deepEqual(at(task('Integrate'), all), [{ action: 'close', target: 'task.merged' }]);
  });

  it('Integrate: any merge fact that is false or absent gives the integration work as code_work with a null target (spec 7.4 lines 311-314)', () => {
    const all = Object.fromEntries(MERGE_KEYS.map((k) => [k, true]));
    const codeWork = [{ action: 'code_work', target: null }];
    for (const k of MERGE_KEYS) {
      assert.deepEqual(at(task('Integrate'), { ...all, [k]: false }), codeWork, `${k} false`);
      assert.deepEqual(at(task('Integrate'), { ...all, [k]: U }), codeWork, `${k} absent`);
    }
  });

  it('Integrate: a failed mandatory check is not closed; the code role does the work again (spec 7.4 lines 311-314)', () => {
    const all = Object.fromEntries(MERGE_KEYS.map((k) => [k, true]));
    assert.deepEqual(at(task('Integrate'), { ...all, mandatoryChecksPass: false }), [{ action: 'code_work', target: null }]);
    assert.deepEqual(at(task('Integrate'), { ...all, mandatoryChecksPass: false, handoffSent: false }), [
      { action: 'code_work', target: null },
    ]);
  });
});

describe('10.2 bullet 2 (the same state and facts give the same steps)', () => {
  it('repeated calls give equal steps, and neither the state nor the facts change', () => {
    const state = change('Define');
    const facts = { slotFilled: false };
    const before = structuredClone([state, facts]);
    assert.deepEqual(at(state, facts), at(state, facts));
    assert.deepEqual([state, facts], before);
  });

  it('a facts argument that is not a plain object gives no steps, in every state (fail closed)', () => {
    for (const bad of [null, 'x', [], 3, new Map()]) {
      for (const s of CHANGE_STATES) assert.deepEqual(at(change(s), bad), []);
      for (const s of TASK_STATES) assert.deepEqual(at(task(s), bad), []);
    }
  });

  it('an empty plain object is valid: it gives the steps that need no fact', () => {
    assert.deepEqual(at(change('Intake'), {}), [{ action: 'ask_user', target: 'change.accepted' }]);
    assert.deepEqual(at(task('Understand'), {}), [
      {
        action: 'fill_slot',
        slot: 'objective and scope',
        target: 'task.scope_recorded',
        targets: ['task.scope_recorded', 'task.escalated'],
      },
    ]);
    assert.deepEqual(at(task('SelfCheck'), {}), [{ action: 'code_work', target: null }]);
  });

});

describe('entry values the other blocks do not check (spec 12 decision 10)', () => {
  it('Integrate, entered with no merge facts yet, gives the integration work as code_work with a null target (spec 7.4 lines 311-314)', () => {
    assert.deepEqual(at(task('Integrate'), {}), [{ action: 'code_work', target: null }]);
  });

  it('Verify: a non-boolean acceptanceEvidence gives no step (fail closed)', () => {
    assert.deepEqual(at(change('Verify'), { acceptanceEvidence: null, blockerOpen: false, openChildren: 0 }), []);
  });
});

describe('malformed fact values give no step (spec 10.2 bullet 5: fail closed)', () => {
  it('a malformed count, flag or result gives no step where that fact decides the step', () => {
    assert.deepEqual(at(change('Execute'), { openChildren: -1, childEscalated: false, pendingWorkItem: true }), []);
    assert.deepEqual(at(change('Execute'), { openChildren: 1.5, childEscalated: false, pendingWorkItem: false }), []);
    assert.deepEqual(at(change('Execute'), { openChildren: '0', childEscalated: false, pendingWorkItem: false }), []);
    assert.deepEqual(at(change('Execute'), { openChildren: 0, childEscalated: 'yes', pendingWorkItem: true }), []);
    assert.deepEqual(at(change('Execute'), { openChildren: 0, childEscalated: false, pendingWorkItem: 'yes' }), []);
    assert.deepEqual(at(change('Execute'), { openChildren: 0, childEscalated: false, childReplan: 'yes', pendingWorkItem: true }), []);
    // A malformed childReplan does not hide a real escalation: the escalation fact decides that step (fail closed only where it is needed).
    assert.deepEqual(at(change('Execute'), { openChildren: 0, childEscalated: true, childReplan: 'yes' }), [
      { action: 'record', target: 'change.task_escalated' },
    ]);
    assert.deepEqual(at(change('Define'), { slotFilled: 'yes' }), []);
    assert.deepEqual(at(change('Plan'), { slotFilled: 'yes' }), []);
    assert.deepEqual(at(change('Verify'), { acceptanceEvidence: 'yes', blockerOpen: false, openChildren: 0 }), []);
    assert.deepEqual(at(task('Implement'), { outOfScope: 'yes' }), []);
    assert.deepEqual(at(task('SelfCheck'), { selfCheckPassed: false, retriesLeft: 'yes' }), []);
    assert.deepEqual(at(task('Integrate'), { merged: 'yes' }), []);
    assert.deepEqual(at(task('Integrate'), { ...Object.fromEntries(MERGE_KEYS.map((k) => [k, true])), handoffSent: 'yes' }), []);
  });
});

describe('lastEvent and the cycle of the facts (spec 10.2 line 820, 12 decision 10)', () => {
  it('SelfCheck with lastEvent task.change_complete and selfCheckPassed true gives checks_passed', () => {
    assert.deepEqual(at(task('SelfCheck'), { selfCheckPassed: true }, { type: 'task.change_complete' }), [
      { action: 'record', target: 'task.checks_passed' },
    ]);
  });

  it('Plan with lastEvent change.task_escalated and slotFilled true gives the approval of the new plan (spec 10.4 line 858)', () => {
    assert.deepEqual(at(change('Plan'), { slotFilled: true }, { type: 'change.task_escalated' }), [
      { action: 'ask_approval', target: 'change.plan_approved', options: ['Approve', 'Amend', 'Reject'] },
    ]);
  });

  it('the choice does not depend on lastEvent: null, undefined and a real event give the same steps', () => {
    const f = { selfCheckPassed: false, retriesLeft: true };
    const expected = [{ action: 'record', target: 'task.check_failed' }];
    assert.deepEqual(legalSteps(task('SelfCheck'), null, f), expected);
    assert.deepEqual(legalSteps(task('SelfCheck'), undefined, f), expected);
    assert.deepEqual(legalSteps(task('SelfCheck'), { type: 'task.change_complete' }, f), expected);
  });

  it('a lastEvent that is neither null nor an event with a string type is refused', () => {
    assert.throws(() => legalSteps(task('SelfCheck'), 'task.change_complete', {}), TypeError);
    assert.throws(() => legalSteps(task('SelfCheck'), { type: 3 }, {}), TypeError);
    assert.throws(() => legalSteps(task('SelfCheck'), [], {}), TypeError);
  });
});

describe('10.2 bullets 3 and 4 (one step needs no model call; a fixed priority selects; a tie is the only case for triage)', () => {
  it('one legal step is selected as a step, with no tie, in every change and task state', () => {
    for (const s of CHANGE_STATES) {
      for (const f of profiles(CHANGE_SPEC)) {
        const steps = at(change(s), f);
        if (steps.length === 1) assert.equal(selectStep(steps).outcome, 'step');
      }
    }
    for (const s of TASK_STATES) {
      for (const f of profiles(TASK_SPEC)) {
        const steps = at(task(s), f);
        if (steps.length === 1) assert.equal(selectStep(steps).outcome, 'step');
      }
    }
  });

  it('the rules offer at most one step in every state and fact combination, so they never create a tie (spec 10.2 bullet 4)', () => {
    for (const s of CHANGE_STATES) {
      for (const f of profiles(CHANGE_SPEC)) assert.ok(at(change(s), f).length <= 1, `change/${s} ${JSON.stringify(f)}`);
    }
    for (const s of TASK_STATES) {
      for (const f of profiles(TASK_SPEC)) assert.ok(at(task(s), f).length <= 1, `task/${s} ${JSON.stringify(f)}`);
    }
  });

  it('the rules never offer change.withdrawn, change.not_feasible, task.split or task.abandoned (the user or a role starts them)', () => {
    const excluded = ['change.withdrawn', 'change.not_feasible', 'task.split', 'task.abandoned'];
    const offered = [
      ...CHANGE_STATES.flatMap((s) => profiles(CHANGE_SPEC).flatMap((f) => at(change(s), f))),
      ...TASK_STATES.flatMap((s) => profiles(TASK_SPEC).flatMap((f) => at(task(s), f))),
    ].flatMap((step) => step.targets ?? [step.target]);
    for (const event of excluded) assert.ok(!offered.includes(event), `${event} must not be offered`);
  });

  it('no steps gives none', () => {
    assert.deepEqual(selectStep([]), { outcome: 'none' });
  });

  it('the higher rank wins: close beats fill_slot', () => {
    const close = { action: 'close', target: 'task.merged' };
    const fill = { action: 'fill_slot', slot: 'plan', target: null };
    assert.deepEqual(selectStep([fill, close]), { outcome: 'step', step: close });
  });

  it('two steps with the same top rank tie, and both are named; lower ranks are left out', () => {
    const a = { action: 'record', target: 'x.a' };
    const b = { action: 'record', target: 'x.b' };
    const c = { action: 'fill_slot', slot: 'plan', target: null };
    assert.deepEqual(selectStep([a, c, b]), { outcome: 'tie', steps: [a, b] });
  });

  it('selection is stable across calls', () => {
    const steps = [{ action: 'ask_user', target: 'change.accepted' }, { action: 'code_work', target: null }];
    assert.deepEqual(selectStep(steps), selectStep(steps));
    assert.deepEqual(selectStep(steps), { outcome: 'step', step: { action: 'ask_user', target: 'change.accepted' } });
  });

  it('an unknown action and a non-array are refused', () => {
    assert.throws(() => selectStep([{ action: 'write', target: 'x' }]), TypeError);
    assert.throws(() => selectStep('record'), TypeError);
  });
});

describe('12 decision 3 (purity): the module imports only case-state.js and has no clock, randomness, I/O or model call', () => {
  it('the source has one import, from ./case-state.js, and no forbidden call', () => {
    const source = readFileSync(new URL('../src/legal-steps.js', import.meta.url), 'utf8');
    // Strip a line comment only where it starts a line or follows whitespace, so that a
    // string such as 'http://...' is not cut short. The header prose is removed this way.
    const code = source.split('\n').map((line) => line.replace(/(^|\s)\/\/.*$/, '$1')).join('\n');
    // Any quote style, a bare import with no from clause, and several imports on one line (each one
    // starts at a line start or after a semicolon), so no import form gets past the check.
    const imports = [...code.matchAll(/(^|;)\s*import\b[^;]*?['"]([^'"]+)['"]/gm)].map((m) => m[2]);
    assert.deepEqual(imports, ['./case-state.js']);
    assert.ok(!/\bexport\b[^;]*\bfrom\b/.test(code), 'the rules must not re-export another module');
    const forbidden = [
      'Date', 'Math.random', 'fetch(', 'process.', 'globalThis', 'performance', 'crypto',
      'eval(', 'new Function', 'require(', 'setTimeout', 'import(', 'node:', 'readFile', 'writeFile',
      'console', 'import.meta',
    ];
    for (const word of forbidden) {
      assert.ok(!code.includes(word), `${word} must not appear in the rules`);
    }
    assert.ok(!/\bmodel\b/i.test(code), 'the rules must not name a model');
  });
});

// U10 (spec 6 lines 180-184, spec 10.4 line 858). The approval is guarded by slotFilled === true in case-state.js, so fill_slot is
// offered whenever the slot is empty, and ask_approval is offered only when the slot is filled and the guarded approval is legal.
describe('U10 slot steps: fill_slot is offered while the slot is empty; ask_approval only when filled (spec 6, 10.4 line 858)', () => {
  it('Define and Plan with an empty slot give fill_slot, with no approval legal yet', () => {
    assert.deepEqual(at(change('Define'), { slotFilled: false }), [{ action: 'fill_slot', slot: 'requirements', target: null }]);
    assert.deepEqual(at(change('Plan'), { slotFilled: false }), [{ action: 'fill_slot', slot: 'plan', target: null }]);
  });

  it('after a re-entry into Plan (change.task_escalated) with the slot empty, the plan is filled again first (spec 7.5; U10 plan guard)', () => {
    assert.deepEqual(
      at(change('Plan'), { slotFilled: false }, { type: 'change.task_escalated' }),
      [{ action: 'fill_slot', slot: 'plan', target: null }],
    );
  });

  it('a filled Define slot gives the requirements approval, with the three options (spec 10.4 bullet 4)', () => {
    assert.deepEqual(at(change('Define'), { slotFilled: true }), [
      { action: 'ask_approval', target: 'change.requirements_approved', options: ['Approve', 'Amend', 'Reject'] },
    ]);
  });

  it('an absent slotFilled gives no step in Define or Plan (fail closed)', () => {
    assert.deepEqual(at(change('Define'), {}), []);
    assert.deepEqual(at(change('Plan'), {}), []);
  });
});
