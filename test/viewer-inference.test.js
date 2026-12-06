import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { renderText, viewerModel } from '../src/viewer.js';

// U25 Part C1 viewer tests (spec 10.8 bullet 4, line 913): the viewer shows the evidence.inference entries of a case. The viewer is pure: these
// tests build the case nodes by hand, in the shape that engine.caseViews() returns, and make no engine, record, file, clock or model call.

const node = (over) => ({
  caseId: 'x', kind: 'task', state: 'Understand', parent: null, closure: null, orphan: false,
  attempts: [], requestVerdicts: [], unpairedGauge: [], history: [], children: [], ...over,
});

const entry = (over = {}) => Object.freeze({
  recordIndex: 0, id: 'e0', seq: 1, caseId: 'c1', type: 'change.created', actor: { kind: 'user' }, payload: {}, ts: 't', ...over,
});

const versions = { ontology: 'ont-3', policy: 'pol-2' };

const fact = (over = {}) => ({ s: 'task-1', p: 'needs', o: 'x', trust: 'evidence', justification: 'stated in the plan', ...over });

const inference = (over = {}) => entry({
  recordIndex: 2, id: 'e2', seq: 3, type: 'evidence.inference', actor: { kind: 'system' }, payload: { facts: [fact()], versions }, ...over,
});

describe('U25 Part C1 viewer: no evidence.inference (spec 10.8 bullet 4)', () => {
  it('renders a case with no evidence.inference exactly as before the change', () => {
    const nodes = [node({
      caseId: 'c1', kind: 'change', state: 'Execute',
      history: [entry({ recordIndex: 0, seq: 1, type: 'change.created' }), entry({ recordIndex: 1, id: 'e1', seq: 2, type: 'change.plan_approved' })],
      children: [node({
        caseId: 'child-1', parent: 'c1', state: 'Implement',
        history: [entry({ recordIndex: 3, id: 'e3', seq: 1, caseId: 'child-1', type: 'task.created', actor: { kind: 'system' } })],
      })],
    })];
    assert.equal(renderText(viewerModel(nodes)), [
      'change c1 [Execute]',
      '  history (2):',
      '    #0 seq 1 change.created by user',
      '    #1 seq 2 change.plan_approved by user',
      '  children:',
      '    task child-1 [Implement] parent: c1',
      '      history (1):',
      '        #3 seq 1 task.created by system',
      '',
    ].join('\n'));
  });
});

describe('U25 Part C1 viewer: evidence.inference (spec 10.8 bullet 4, line 913)', () => {
  it('bullet 4: an evidence.inference entry renders its versions, its fact count and one line per fact', () => {
    const nodes = [node({ caseId: 'c1', kind: 'change', state: 'Execute', history: [inference()] })];
    assert.equal(renderText(viewerModel(nodes)), [
      'change c1 [Execute]',
      '  history (1):',
      '    #2 seq 3 evidence.inference by system',
      '  inference #2 ontology ont-3 policy pol-2: 1 fact(s)',
      '    task-1 needs x (trust evidence): stated in the plan',
      '',
    ].join('\n'));
  });

  it('bullet 4: two evidence.inference entries render two blocks in the record order', () => {
    const history = [
      entry({ recordIndex: 0, seq: 1, type: 'change.created' }),
      inference({ recordIndex: 2, id: 'e2', seq: 3 }),
      inference({
        recordIndex: 5, id: 'e5', seq: 6,
        payload: {
          facts: [
            fact({ s: 'task-2', p: 'needs', o: 'y', trust: 'evidence', justification: 'guessed' }),
            fact({ s: 'task-3', p: 'blocks', o: 'task-1', justification: 'a test fails' }),
          ],
          versions,
        },
      }),
    ];
    const nodes = [node({ caseId: 'c1', kind: 'change', state: 'Execute', history })];
    assert.equal(renderText(viewerModel(nodes)), [
      'change c1 [Execute]',
      '  history (3):',
      '    #0 seq 1 change.created by user',
      '    #2 seq 3 evidence.inference by system',
      '    #5 seq 6 evidence.inference by system',
      '  inference #2 ontology ont-3 policy pol-2: 1 fact(s)',
      '    task-1 needs x (trust evidence): stated in the plan',
      '  inference #5 ontology ont-3 policy pol-2: 2 fact(s)',
      '    task-2 needs y (trust evidence): guessed',
      '    task-3 blocks task-1 (trust evidence): a test fails',
      '',
    ].join('\n'));
  });

  it('bullet 4: a payload whose facts is not an array renders payload not readable and nothing else for that entry, without throwing', () => {
    const nodes = [node({ caseId: 'c1', kind: 'change', state: 'Execute', history: [inference({ payload: { facts: 'not a list', versions } })] })];
    let text;
    assert.doesNotThrow(() => { text = renderText(viewerModel(nodes)); });
    assert.equal(text, [
      'change c1 [Execute]',
      '  history (1):',
      '    #2 seq 3 evidence.inference by system',
      '  inference #2 payload not readable',
      '',
    ].join('\n'));
  });

  it('bullet 4: a payload that is not a plain object, or has no versions object, renders payload not readable', () => {
    const expected = [
      'change c1 [Execute]',
      '  history (1):',
      '    #2 seq 3 evidence.inference by system',
      '  inference #2 payload not readable',
      '',
    ].join('\n');
    for (const payload of [null, [], { facts: [], versions: 'ont-3' }, { facts: [], versions: { ontology: 3, policy: 'pol-2' } }]) {
      const nodes = [node({ caseId: 'c1', kind: 'change', state: 'Execute', history: [inference({ payload })] })];
      assert.equal(renderText(viewerModel(nodes)), expected);
    }
  });

  it('bullet 4: a fact that is not readable renders fact not readable and the other facts still render', () => {
    const facts = [
      fact({ s: 'task-1', p: 'needs', o: 'x', justification: 'stated in the plan' }),
      { s: 'task-2', p: 'needs', o: 'y', trust: 'evidence' },
      fact({ s: 'task-3', p: 'blocks', o: 'task-1', justification: 'a test fails' }),
    ];
    const nodes = [node({ caseId: 'c1', kind: 'change', state: 'Execute', history: [inference({ payload: { facts, versions } })] })];
    assert.equal(renderText(viewerModel(nodes)), [
      'change c1 [Execute]',
      '  history (1):',
      '    #2 seq 3 evidence.inference by system',
      '  inference #2 ontology ont-3 policy pol-2: 3 fact(s)',
      '    task-1 needs x (trust evidence): stated in the plan',
      '    fact not readable',
      '    task-3 blocks task-1 (trust evidence): a test fails',
      '',
    ].join('\n'));
  });

  it('bullet 4: the viewer model keeps the evidence.inference entry and its payload unchanged', () => {
    const payload = { facts: [fact()], versions };
    const history = [entry({ recordIndex: 0, seq: 1, type: 'change.created' }), inference({ payload })];
    const nodes = [node({ caseId: 'c1', kind: 'change', state: 'Execute', history })];
    const model = viewerModel(nodes);
    assert.deepEqual(model[0].history, history);
    const kept = model[0].history.find((ev) => ev.type === 'evidence.inference');
    assert.deepEqual(kept.payload, payload);
  });
});

describe('U25 Part C1 viewer: unreadable inference payloads and facts (spec 10.8 bullet 4, line 913)', () => {
  it('bullet 4: versions whose policy is not a string render payload not readable', () => {
    const expected = [
      'change c1 [Execute]',
      '  history (1):',
      '    #2 seq 3 evidence.inference by system',
      '  inference #2 payload not readable',
      '',
    ].join('\n');
    const nodes = [node({ caseId: 'c1', kind: 'change', state: 'Execute', history: [inference({ payload: { facts: [], versions: { ontology: 'ont-3', policy: 3 } } })] })];
    assert.equal(renderText(viewerModel(nodes)), expected);
  });

  it('bullet 4: each fact that is not a plain object renders fact not readable, and the count still counts it', () => {
    const expected = [
      'change c1 [Execute]',
      '  history (1):',
      '    #2 seq 3 evidence.inference by system',
      '  inference #2 ontology ont-3 policy pol-2: 3 fact(s)',
      '    fact not readable',
      '    fact not readable',
      '    fact not readable',
      '',
    ].join('\n');
    const nodes = [node({ caseId: 'c1', kind: 'change', state: 'Execute', history: [inference({ payload: { facts: [null, 'x', []], versions } })] })];
    assert.equal(renderText(viewerModel(nodes)), expected);
  });

  it('bullet 4: a fact whose s, p, o or trust is not a string renders fact not readable', () => {
    const expected = [
      'change c1 [Execute]',
      '  history (1):',
      '    #2 seq 3 evidence.inference by system',
      '  inference #2 ontology ont-3 policy pol-2: 2 fact(s)',
      '    fact not readable',
      '    fact not readable',
      '',
    ].join('\n');
    const badSubject = { s: 1, p: 'needs', o: 'x', trust: 'evidence', justification: 'j' };
    const nullTrust = { s: 'task-1', p: 'needs', o: 'x', trust: null, justification: 'j' };
    const nodes = [node({ caseId: 'c1', kind: 'change', state: 'Execute', history: [inference({ payload: { facts: [badSubject, nullTrust], versions } })] })];
    assert.equal(renderText(viewerModel(nodes)), expected);
  });
});
