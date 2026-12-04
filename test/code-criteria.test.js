import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { SLOT_DEFINITIONS } from '../src/slot-contracts.js';
import {
  COACH_LIST_CAP,
  COACH_VALUE_CAP,
  checkPlanCriteriaCovered,
  checkPlanFilesInGraph,
  checkPlanNoCycles,
  fillCoachText,
} from '../src/code-criteria.js';

// Spec 9.3 (the plan code criteria) and 10.3 (code before the gauge; fixed coach prompts). Pure: no clock, no I/O.
const item = (id, over = {}) => ({ id, objective: `do ${id}`, files: [], dependsOn: [], covers: [], ...over });
// The coach prompt of a plan criterion, as written in the slot definitions.
const coachOf = (criterionId) => SLOT_DEFINITIONS.slots.plan.criteria.find((c) => c.id === criterionId).coach_prompt;
const FILES_COACH = coachOf('plan_files_in_graph');
const COVERED_COACH = coachOf('plan_criteria_covered');
const CYCLES_COACH = coachOf('plan_no_cycles');
const VERIFIABLE_COACH = coachOf('plan_verifiable');
const inGraph = (...paths) => (path) => paths.includes(path);

describe('plan_files_in_graph (spec 9.3): each file the answer names is in the code graph', () => {
  it('lists the missing paths in plan order', () => {
    const items = [item('w1', { files: ['b.js', 'a.js'] }), item('w2', { files: ['c.js', 'a.js'] })];
    assert.deepEqual(checkPlanFilesInGraph(items, inGraph('a.js')), { values: { list: ['b.js', 'c.js'] } });
  });

  it('reports a path that several items name once', () => {
    const items = [item('w1', { files: ['x.js', 'x.js'] }), item('w2', { files: ['x.js'] })];
    assert.deepEqual(checkPlanFilesInGraph(items, inGraph()), { values: { list: ['x.js'] } });
  });

  it('gives null when every named file is in the graph, and when no item names a file', () => {
    const items = [item('w1', { files: ['a.js'] }), item('w2', { files: ['b.js'] })];
    assert.equal(checkPlanFilesInGraph(items, inGraph('a.js', 'b.js')), null);
    assert.equal(checkPlanFilesInGraph([item('w1')], inGraph()), null);
  });

  it('calls hasFile once per distinct path, in order, and its false result is the only failure', () => {
    const calls = [];
    const hasFile = (path) => {
      calls.push(path);
      return true;
    };
    const items = [item('w1', { files: ['a.js', 'b.js'] }), item('w2', { files: ['a.js', 'c.js'] })];
    assert.equal(checkPlanFilesInGraph(items, hasFile), null);
    assert.deepEqual(calls, ['a.js', 'b.js', 'c.js']);
  });

  it('the coach text of the 9.3 criterion names the missing files', () => {
    const r = checkPlanFilesInGraph([item('w1', { files: ['a.js', 'b.js'] })], inGraph());
    assert.equal(fillCoachText(FILES_COACH, r.values), 'These files do not exist: a.js, b.js. Use only files from the context pack.');
  });
});

describe('plan_criteria_covered (spec 9.3): each acceptance criterion has at least one work item', () => {
  it('lists the uncovered requirement ids in requirement order, not in covers order', () => {
    const items = [item('w1', { covers: ['r4'] }), item('w2', { covers: ['r1'] })];
    assert.deepEqual(checkPlanCriteriaCovered(items, ['r1', 'r2', 'r3', 'r4']), { values: { list: ['r2', 'r3'] } });
  });

  it('ignores a covers id that is not a requirement: it counts for nothing and is not a failure', () => {
    const items = [item('w1', { covers: ['r1', 'ghost'] })];
    assert.equal(checkPlanCriteriaCovered(items, ['r1']), null);
    assert.deepEqual(checkPlanCriteriaCovered([item('w1', { covers: ['ghost'] })], ['r1']), { values: { list: ['r1'] } });
  });

  it('with no covers at all, every requirement is uncovered', () => {
    const items = [item('w1'), item('w2')];
    assert.deepEqual(checkPlanCriteriaCovered(items, ['r1', 'r2']), { values: { list: ['r1', 'r2'] } });
  });

  it('gives null when every requirement is covered by some item', () => {
    const items = [item('w1', { covers: ['r1'] }), item('w2', { covers: ['r2', 'r3'] })];
    assert.equal(checkPlanCriteriaCovered(items, ['r1', 'r2', 'r3']), null);
  });

  it('lists a requirement id given twice once', () => {
    assert.deepEqual(checkPlanCriteriaCovered([item('w1')], ['r1', 'r1']), { values: { list: ['r1'] } });
  });

  it('the coach text of the 9.3 criterion names the uncovered requirements', () => {
    const r = checkPlanCriteriaCovered([item('w1', { covers: ['r1'] })], ['r1', 'r2', 'r3']);
    assert.equal(fillCoachText(COVERED_COACH, r.values), 'No work item covers: r2, r3. Add a work item or tell why not.');
  });
});

describe('plan_no_cycles (spec 9.3): the dependencies have no cycles', () => {
  it('a two-node cycle is written as a -> b -> a', () => {
    const items = [item('a', { dependsOn: ['b'] }), item('b', { dependsOn: ['a'] })];
    assert.deepEqual(checkPlanNoCycles(items), { values: { list: ['a -> b -> a'] } });
  });

  it('a three-node cycle is written as a -> b -> c -> a', () => {
    const items = [item('a', { dependsOn: ['b'] }), item('b', { dependsOn: ['c'] }), item('c', { dependsOn: ['a'] })];
    assert.deepEqual(checkPlanNoCycles(items), { values: { list: ['a -> b -> c -> a'] } });
  });

  it('a cycle that does not pass through the first item starts at the id that closes it', () => {
    const items = [item('a', { dependsOn: ['b'] }), item('b', { dependsOn: ['c'] }), item('c', { dependsOn: ['b'] })];
    assert.deepEqual(checkPlanNoCycles(items), { values: { list: ['b -> c -> b'] } });
  });

  it('a self-dependency is a cycle written as a -> a', () => {
    assert.deepEqual(checkPlanNoCycles([item('a', { dependsOn: ['a'] })]), { values: { list: ['a -> a'] } });
  });

  it('a dependsOn id that is no work item is ignored and gives null', () => {
    assert.equal(checkPlanNoCycles([item('a', { dependsOn: ['ghost'] })]), null);
  });

  it('an acyclic chain and a diamond give null', () => {
    assert.equal(checkPlanNoCycles([item('a', { dependsOn: ['b'] }), item('b', { dependsOn: ['c'] }), item('c')]), null);
    const diamond = [
      item('a', { dependsOn: ['b', 'c'] }), item('b', { dependsOn: ['d'] }), item('c', { dependsOn: ['d'] }), item('d'),
    ];
    assert.equal(checkPlanNoCycles(diamond), null);
  });

  it('each cycle string is listed once, even when two edges close the same cycle', () => {
    const items = [item('a', { dependsOn: ['b'] }), item('b', { dependsOn: ['a', 'a'] })];
    assert.deepEqual(checkPlanNoCycles(items), { values: { list: ['a -> b -> a'] } });
  });

  it('two separate cycles are listed in discovery order', () => {
    const items = [
      item('a', { dependsOn: ['b'] }), item('b', { dependsOn: ['a'] }),
      item('c', { dependsOn: ['d'] }), item('d', { dependsOn: ['c'] }),
    ];
    assert.deepEqual(checkPlanNoCycles(items), { values: { list: ['a -> b -> a', 'c -> d -> c'] } });
  });

  it('the coach text of the 9.3 criterion names the cycle', () => {
    const r = checkPlanNoCycles([item('a', { dependsOn: ['b'] }), item('b', { dependsOn: ['a'] })]);
    assert.equal(fillCoachText(CYCLES_COACH, r.values), 'This cycle exists: a -> b -> a. Remove one dependency.');
  });
});

describe('fillCoachText (spec 10.3): the fixed coach text is filled from the verdict values', () => {
  const LIST = { text: 'Use {list}.', placeholders: ['list'] };

  it('a list joins its items with ", "', () => {
    assert.equal(fillCoachText(LIST, { list: ['a', 'b', 'c'] }), 'Use a, b, c.');
  });

  it('an empty list renders as an empty string', () => {
    assert.equal(fillCoachText(LIST, { list: [] }), 'Use .');
  });

  it('a list of exactly the cap shows every item with no suffix', () => {
    const list = Array.from({ length: COACH_LIST_CAP }, (_, i) => `f${i + 1}`);
    assert.equal(fillCoachText(LIST, { list }), `Use ${list.join(', ')}.`);
  });

  it('a list over the cap shows the first 10 items, then ", ... and N more"', () => {
    const list = Array.from({ length: 12 }, (_, i) => `f${i + 1}`);
    const first = list.slice(0, 10).join(', ');
    assert.equal(fillCoachText(LIST, { list }), `Use ${first}, ... and 2 more.`);
  });

  it('a value over 200 characters is cut to 197 characters plus "..."', () => {
    const long = 'x'.repeat(250);
    const out = fillCoachText(LIST, { list: long });
    assert.equal(out, `Use ${'x'.repeat(197)}....`);
    assert.equal(out.length - 'Use .'.length, COACH_VALUE_CAP);
  });

  it('a value of exactly 200 characters is not cut', () => {
    const exact = 'y'.repeat(COACH_VALUE_CAP);
    assert.equal(fillCoachText(LIST, { list: exact }), `Use ${exact}.`);
  });

  it('an item of a list is capped the same way', () => {
    const out = fillCoachText(LIST, { list: ['z'.repeat(300), 'short'] });
    assert.equal(out, `Use ${'z'.repeat(197)}..., short.`);
  });

  it('a cut never splits a surrogate pair: the cap counts characters, not UTF-16 units', () => {
    const emoji = '\u{1F600}'.repeat(201);
    assert.equal(fillCoachText(LIST, { list: emoji }), `Use ${'\u{1F600}'.repeat(197)}....`);
  });

  it('a declared placeholder with no value throws an Error', () => {
    assert.throws(() => fillCoachText(LIST, {}), { name: 'Error', message: 'coach placeholder list has no value' });
    assert.throws(() => fillCoachText(LIST, { list: undefined }), { name: 'Error', message: 'coach placeholder list has no value' });
  });

  it('a value that is neither a string nor an array of strings throws a TypeError', () => {
    const message = 'coach placeholder list must be a string or an array of strings';
    assert.throws(() => fillCoachText(LIST, { list: 3 }), { name: 'TypeError', message });
    assert.throws(() => fillCoachText(LIST, { list: null }), { name: 'TypeError', message });
    assert.throws(() => fillCoachText(LIST, { list: ['a', 3] }), { name: 'TypeError', message });
  });

  it('a value for a name that is not declared is ignored', () => {
    const coach = { text: 'Fix {id}.', placeholders: ['id'] };
    assert.equal(fillCoachText(coach, { id: 'w1', list: ['a'] }), 'Fix w1.');
  });

  it('a token whose name is not declared is left exactly as written', () => {
    const coach = { text: 'Fix {id} and {reason}.', placeholders: ['id'] };
    assert.equal(fillCoachText(coach, { id: 'w1', reason: 'x' }), 'Fix w1 and {reason}.');
  });

  it('a value that contains {list} is inserted literally and not expanded', () => {
    assert.equal(fillCoachText(LIST, { list: ['{list}', 'b'] }), 'Use {list}, b.');
    assert.equal(fillCoachText(LIST, { list: '{list}' }), 'Use {list}.');
  });

  it('text with no tokens is returned unchanged', () => {
    assert.equal(fillCoachText({ text: 'No tokens here.', placeholders: [] }, {}), 'No tokens here.');
  });

  it('the real 9.3 coach text renders the list (the files criterion)', () => {
    const out = fillCoachText(FILES_COACH, { list: ['src/a.js'] });
    assert.equal(out, 'These files do not exist: src/a.js. Use only files from the context pack.');
  });

  it('the verifiable gauge text renders the verdict reason and quote (U7 version 2; a verdict has no item id)', () => {
    assert.equal(
      fillCoachText(VERIFIABLE_COACH, { reason: 'no test named', quote: 'Add the helper' }),
      'A work item has no verification: no test named. Quoted: Add the helper. Name a test or a check.',
    );
  });
});
