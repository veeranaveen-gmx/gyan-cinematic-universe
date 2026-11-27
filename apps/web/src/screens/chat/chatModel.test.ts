import type { ConversationView, StoryView, TurnView } from '@gcu/shared';
import { describe, expect, it } from 'vitest';
import { buildChat, editEffects, editReaction, editedParaIds, lastChangedParaIds, openQuestion } from './chatModel';

let seq = 0;
function turn(p: Partial<TurnView> & Pick<TurnView, 'kind'>): TurnView {
  seq++;
  return {
    id: p.id ?? `t${seq}`,
    seq,
    slotKey: null,
    topic: null,
    question: null,
    why: null,
    flag: null,
    chips: [],
    proposal: null,
    answer: null,
    text: null,
    instruction: null,
    skipReason: null,
    targets: { paraIds: [], sceneNos: [] },
    changedParaIds: [],
    causedBy: null,
    done: false,
    createdAt: '2026-11-27T10:00:00Z',
    ...p,
  };
}

const story: StoryView = {
  version: 3,
  parentVersion: 2,
  title: 'The Boy Who Cried Wolf',
  logline: 'x',
  source: 'turn',
  approvedAt: null,
  createdAt: '2026-11-27T10:00:00Z',
  latestVersion: 3,
  scenes: [
    { sceneNo: 1, title: 'The first cry', paragraphs: [{ paraId: 'p_aaaaaa', text: 'One.' }] },
    { sceneNo: 3, title: 'The real wolf', paragraphs: [{ paraId: 'p_cccccc', text: 'Three.' }] },
  ],
};

function conv(turns: TurnView[], openTurnId: string | null = null): ConversationView {
  return { flow: 'story', turns, openTurnId, questionsLeft: 2, done: false, storyVersion: 3 };
}

describe('buildChat', () => {
  it('notes whether an answer changed the story, naming the scene', () => {
    const q = turn({ kind: 'question', question: 'Name?', targets: { paraIds: ['p_aaaaaa'], sceneNos: [] } });
    const a = turn({ kind: 'answer', answer: { chipIndex: 0, text: 'Theo' }, changedParaIds: ['p_aaaaaa'] });
    const q2 = turn({ kind: 'question', question: 'Echo?', targets: { paraIds: ['p_cccccc'], sceneNos: [] } });
    const a2 = turn({ kind: 'answer', answer: { chipIndex: 1, text: 'No' } });
    const items = buildChat(conv([q, a, q2, a2]), 'story', story);
    expect(items.map((i) => i.type)).toEqual(['question', 'answer', 'story-note', 'question', 'answer', 'story-note']);
    expect(items[2]).toMatchObject({ changed: true, sceneNo: 1, paraId: 'p_aaaaaa' });
    expect(items[5]).toMatchObject({ changed: false, sceneNo: 3 });
  });

  it('folds skips caused by an edit into the edit reply and keeps free-standing skips', () => {
    const edit = turn({
      kind: 'edit',
      id: 'e1',
      text: 'Edited scene 3: “make it gentler”. The story needs your approval again.',
      instruction: 'make it gentler',
      changedParaIds: ['p_cccccc'],
    });
    const skip = turn({ kind: 'skip', causedBy: 'e1', topic: 'the lamb', skipReason: 'covered_by_edit' });
    const skip2 = turn({ kind: 'skip', causedBy: 'e1', topic: 'the ending', skipReason: 'covered_by_edit' });
    const lone = turn({ kind: 'skip', causedBy: null, topic: 'his name', skipReason: 'covered_by_edit' });
    const items = buildChat(conv([edit, skip, skip2, lone]), 'story', story);
    expect(items.map((i) => i.type)).toEqual(['edit', 'skip']);
    const e = items[0]!;
    expect(e.type === 'edit' && e.sceneNo).toBe(3);
    expect(e.type === 'edit' && e.instruction).toBe('make it gentler');
    expect(e.type === 'edit' && e.reaction).toEqual([
      'Got it. That’s in the story now.',
      'Your edit already covers the lamb and the ending, so I won’t ask about those.',
      'The story needs your approval again.',
    ]);
  });

  it('orders turns by sequence even if the server sends them unordered', () => {
    const a = turn({ kind: 'question', question: 'first' });
    const b = turn({ kind: 'system', text: 'second' });
    expect(buildChat(conv([b, a]), 'story', story).map((i) => i.type)).toEqual(['question', 'system']);
  });
});

describe('intent chat', () => {
  it('notes that each answer went into the brief, and never mentions the story', () => {
    const q = turn({ kind: 'question', slotKey: 'wolf-look', targets: { paraIds: ['p_cccccc'], sceneNos: [3] } });
    const a = turn({ kind: 'answer', answer: { chipIndex: 0, text: 'Natural' } });
    const skip = turn({ kind: 'skip', text: 'No longer needed: the audience', causedBy: null, skipReason: 'skipped' });
    const items = buildChat(conv([q, a, skip]), 'intent');
    expect(items.map((i) => i.type)).toEqual(['question', 'answer', 'brief-note', 'skip']);
    expect(items[2]).toMatchObject({ slotKey: 'wolf-look' });
  });
});

describe('edit turns', () => {
  it('keeps only the effects from the server’s transcript line', () => {
    expect(
      editEffects('Edited scene 1: “make it gentler”. That settles the tone. The shot plan will be rebuilt.'),
    ).toBe('That settles the tone. The shot plan will be rebuilt.');
    expect(editEffects('The story needs your approval again.')).toBe('The story needs your approval again.');
    expect(editEffects(null)).toBe('');
    expect(editReaction([], '')).toEqual(['Got it. That’s in the story now.']);
  });
});

describe('highlights', () => {
  it('finds the newest change, the edited paragraphs and the open question', () => {
    const q = turn({ kind: 'question', id: 'q1' });
    const a = turn({ kind: 'answer', changedParaIds: ['p_aaaaaa'] });
    const e = turn({ kind: 'edit', changedParaIds: ['p_cccccc'] });
    const q2 = turn({ kind: 'question', id: 'q2' });
    const c = conv([q, a, e, q2], 'q2');
    expect(lastChangedParaIds(c)).toEqual(['p_cccccc']);
    expect([...editedParaIds(c)]).toEqual(['p_cccccc']);
    expect(openQuestion(c)?.id).toBe('q2');
    expect(openQuestion(conv([q], null))).toBeNull();
  });
});
