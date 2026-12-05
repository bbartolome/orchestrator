import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { renderText, viewerModel } from '../src/viewer.js';

// U21 viewer tests (spec.md section 4 table row "Read model and viewer"; spec 10.8 bullets 4 and 5). The viewer is pure: these tests build the
// case nodes by hand, in the shape that engine.caseViews() returns, and make no engine, record, file or model call.

const node = (over) => ({
  caseId: 'x', kind: 'task', state: 'Understand', parent: null, closure: null, orphan: false,
  attempts: [], requestVerdicts: [], unpairedGauge: [], history: [], children: [], ...over,
});

const gauge = (over) => ({
  recordIndex: 9, criterionId: 'g1', criterionVersion: 1, verdict: 'Yes', reason: 'fits', quote: 'A', result: { ok: true }, ...over,
});

describe('U21 viewer model (spec 4 table row; spec 10.8 bullet 4)', () => {
  it('drops the settings and session pseudo ids at the top level and under a parent', () => {
    const nodes = [
      node({ caseId: 'settings:test-repo', kind: 'change' }),
      node({ caseId: 'session:s1', kind: 'change' }),
      node({ caseId: 'c1', kind: 'change', children: [
        node({ caseId: 'session:s2' }),
        node({ caseId: 'child-1', parent: 'c1' }),
      ] }),
    ];
    const model = viewerModel(nodes);
    assert.deepEqual(model.map((n) => n.caseId), ['c1']);
    assert.deepEqual(model[0].children.map((n) => n.caseId), ['child-1']);
  });

  it('returns frozen data and does not change its input', () => {
    const input = [node({ caseId: 'c1', kind: 'change', children: [node({ caseId: 'child-1', parent: 'c1' })] })];
    const before = structuredClone(input);
    const model = viewerModel(input);
    assert.deepEqual(input, before);
    assert.equal(Object.isFrozen(model), true);
    assert.equal(Object.isFrozen(model[0].children), true);
    assert.throws(() => { model.push(node({ caseId: 'c2' })); }, TypeError);
  });

  it('rejects a value that is not a list of case nodes', () => {
    assert.throws(() => viewerModel({ caseId: 'c1' }), TypeError);
  });
});

describe('U21 render (spec 10.8 bullets 4 and 5)', () => {
  it('says so for an empty listing', () => {
    assert.equal(renderText([]), 'No cases.\n');
  });

  it('shows a gate 5 verdict under its slot, apart from the attempts, with the request it precedes or none', () => {
    const verdict = (over) => Object.freeze({
      recordIndex: 2, slot: 'obj', criterionId: 'necessity', verdict: 'Yes', reason: 'needed', quote: null,
      result: Object.freeze({ ok: true }), requestIndex: 3, ...over,
    });
    const nodes = [node({
      caseId: 'child-r', kind: 'task', state: 'Implement',
      requestVerdicts: [verdict(), verdict({ recordIndex: 5, verdict: 'No', result: Object.freeze({ ok: false, reason: 'refused' }), requestIndex: null })],
    })];
    assert.equal(renderText(viewerModel(nodes)), [
      'task child-r [Implement]',
      '  history (0):',
      '  slot obj:',
      '    request verdict #2 necessity Yes (ok) -> request #3',
      '    request verdict #5 necessity No (not ok: refused) -> no request record after it',
      '',
    ].join('\n'));
  });

  it('pins the text of a change case with a child, an orphan, two attempts for one slot and an unpaired gauge call', () => {
    const history = [
      Object.freeze({ recordIndex: 0, id: 'e0', seq: 1, caseId: 'c1', type: 'change.created', actor: { kind: 'user' }, payload: {}, ts: 't' }),
      Object.freeze({ recordIndex: 1, id: 'e1', seq: 2, caseId: 'c1', type: 'change.plan_approved', actor: { kind: 'user' }, payload: {}, ts: 't' }),
    ];
    const nodes = [
      node({
        caseId: 'c1', kind: 'change', state: 'Execute', history,
        children: [node({
          caseId: 'child-1', parent: 'c1', state: 'Implement',
          history: [Object.freeze({ recordIndex: 3, id: 'e3', seq: 1, caseId: 'child-1', type: 'task.created', actor: { kind: 'system' }, payload: {}, ts: 't' })],
          attempts: [
            { recordIndex: 4, slot: 'obj', outcome: 'passed', failed: [], coached: null, answer: 'A', verdicts: null, sinceEntry: false, gauge: [gauge({ recordIndex: 5 })] },
            { recordIndex: 7, slot: 'obj', outcome: 'failed', failed: ['g1'], coached: 'g1', answer: 'A', sinceEntry: true,
              verdicts: [{ criterion: 'k1', check: 'contains', passed: true, values: null }],
              gauge: [gauge({ recordIndex: 6, verdict: 'Not sure', quote: null, reason: 'unclear' })] },
          ],
          unpairedGauge: [gauge({ recordIndex: 8, verdict: null, reason: null, quote: null, result: { ok: false, reason: 'gauge reply refused: no verdict' } })],
        })],
      }),
      node({ caseId: 'orphan-1', kind: 'task', state: 'Understand', parent: 'missing', orphan: true }),
    ];
    assert.equal(renderText(viewerModel(nodes)), [
      'change c1 [Execute]',
      '  history (2):',
      '    #0 seq 1 change.created by user',
      '    #1 seq 2 change.plan_approved by user',
      '  children:',
      '    task child-1 [Implement] parent: c1',
      '      history (1):',
      '        #3 seq 1 task.created by system',
      '      slot obj:',
      '        attempt #4 passed (before state entry)',
      '          code: none recorded',
      '          gauge #5 g1 v1 Yes (ok)',
      '        attempt #7 failed coached g1 (since state entry)',
      '          code: k1:pass',
      '          gauge #6 g1 v1 Not sure (ok)',
      '      unpaired gauge calls:',
      '        #8 g1 v1 no verdict (not ok: gauge reply refused: no verdict)',
      'task orphan-1 [Understand] parent: missing ORPHAN: no listed change case claims this task case',
      '  history (0):',
    ].join('\n') + '\n');
  });
});
