import { describe, expect, it } from 'vitest';
import type { ModelTurnOutput } from '@gcu/shared';
import {
  checkTurn,
  editImpact,
  fallbackTurn,
  questionsLeft,
  replaySlots,
  shouldStop,
  type SlotDef,
  type SlotEvent,
} from './engine.js';

const defs: SlotDef[] = [
  { slotKey: 'name', topic: 'his name', hint: 'Consistency.', paraIds: ['p_aaaaaa'], sceneNos: [1] },
  { slotKey: 'tone', topic: 'the tone of the tricks', hint: 'Mood.', paraIds: ['p_bbbbbb'], sceneNos: [1, 2] },
  { slotKey: 'ending', topic: 'the ending', hint: 'Last beat.', paraIds: ['p_cccccc'], sceneNos: [3] },
  { slotKey: 'look', topic: 'the look', hint: 'Style.', paraIds: [], sceneNos: [], initialValue: 'Hand-painted' },
];
const register: SlotEvent = { kind: 'register', turnId: 't0', slots: defs };

function turn(over: Partial<ModelTurnOutput> = {}): ModelTurnOutput {
  return {
    slotKey: 'tone',
    question: 'How should the tricks feel?',
    why: 'Sets the mood.',
    chips: [
      { label: 'Playful', value: 'Make the tricks playful', suggested: true },
      { label: 'A little mean', value: 'Make them mean', suggested: false },
    ],
    proposal: null,
    flag: null,
    irrelevant: [],
    newSlot: null,
    closing: null,
    done: false,
    ...over,
  };
}

describe('replaySlots', () => {
  it('starts from the registry, with prefilled facts already answered', () => {
    const slots = replaySlots([register]);
    expect(slots.map((s) => [s.slotKey, s.status])).toEqual([
      ['name', 'open'],
      ['tone', 'open'],
      ['ending', 'open'],
      ['look', 'answered'],
    ]);
  });

  it('applies answers, skips and edits in order', () => {
    const slots = replaySlots([
      register,
      { kind: 'answer', turnId: 't2', slotKey: 'name', value: 'Theo' },
      { kind: 'edit', turnId: 't3', covered: ['ending', 'name'], filled: [{ slotKey: 'tone', value: 'playful' }] },
    ]);
    const by = Object.fromEntries(slots.map((s) => [s.slotKey, s]));
    expect(by.name).toMatchObject({ status: 'answered', value: 'Theo' });
    expect(by.tone).toMatchObject({ status: 'answered', value: 'playful', updatedTurnId: 't3' });
    expect(by.ending?.status).toBe('covered_by_edit');
  });

  it('rewinding is replaying fewer events', () => {
    const all: SlotEvent[] = [register, { kind: 'answer', turnId: 't2', slotKey: 'name', value: 'Theo' }];
    expect(replaySlots(all.slice(0, 1)).find((s) => s.slotKey === 'name')?.status).toBe('open');
  });
});

describe('stop rule and prediction', () => {
  const slots = replaySlots([register]);
  it('stops on done, no open slots or the cap', () => {
    expect(shouldStop({ slots, asked: 0, maxTurns: 6 })).toBe(false);
    expect(shouldStop({ slots, asked: 6, maxTurns: 6 })).toBe(true);
    expect(shouldStop({ slots, asked: 0, maxTurns: 6, modelDone: true })).toBe(true);
    expect(shouldStop({ slots: slots.filter((s) => s.status !== 'open'), asked: 0, maxTurns: 6 })).toBe(true);
  });
  it('predicts questions left without a model', () => {
    expect(questionsLeft({ slots, asked: 0, maxTurns: 6 })).toBe(3);
    expect(questionsLeft({ slots, asked: 5, maxTurns: 6 })).toBe(1);
  });
});

describe('checkTurn', () => {
  const slots = replaySlots([register, { kind: 'answer', turnId: 't2', slotKey: 'name', value: 'Theo' }]);
  it('accepts a turn on an open slot', () => {
    expect(checkTurn(turn(), slots, 3)).toEqual([]);
  });
  it('rejects answered or unknown slots, too many chips and duplicate labels', () => {
    expect(checkTurn(turn({ slotKey: 'name' }), slots, 3)[0]).toMatch(/already answered/);
    expect(checkTurn(turn({ slotKey: 'nope' }), slots, 3)[0]).toMatch(/not one of the open slots/);
    expect(checkTurn(turn(), slots, 1)).toContain('use at most 1 chips');
    const dup = turn({ chips: [turn().chips[0]!, { ...turn().chips[1]!, label: 'playful' }] });
    expect(checkTurn(dup, slots, 3)).toContain('chip labels must differ');
  });
  it('has a template fallback with one suggested chip', () => {
    const f = fallbackTurn(slots[1]!);
    expect(f.question).toBe('What would you like for the tone of the tricks?');
    expect(f.chips.filter((c) => c.suggested)).toHaveLength(1);
  });
});

describe('editImpact', () => {
  const story = replaySlots([register]);
  const intent = replaySlots([
    {
      kind: 'register',
      turnId: 'i0',
      slots: [
        { slotKey: 'wolf_look', topic: 'the wolf', hint: '', paraIds: [], sceneNos: [3] },
        { slotKey: 'format', topic: 'the format', hint: '', paraIds: [], sceneNos: [] },
      ],
    },
    { kind: 'answer', turnId: 'i1', slotKey: 'wolf_look', value: 'Natural' },
    { kind: 'answer', turnId: 'i2', slotKey: 'format', value: '16:9' },
  ]);

  it('covers open slots on the edited paragraph and fills slots the instruction answers', () => {
    const impact = editImpact({
      paraId: 'p_bbbbbb',
      sceneNo: 1,
      storySlots: story,
      intentSlots: [],
      answers: [
        { slotKey: 'name', value: 'Theo' },
        { slotKey: 'look', value: 'ignored: already answered' },
      ],
      storyApproved: false,
      planExists: false,
    });
    expect(impact.covered.map((s) => s.slotKey)).toEqual(['tone']);
    expect(impact.filled.map((f) => [f.slot.slotKey, f.value])).toEqual([['name', 'Theo']]);
    expect(impact.reopenApproval).toBe(false);
  });

  it('reopens approval, rewinds only dependent intent answers and marks the plan', () => {
    const impact = editImpact({
      paraId: 'p_cccccc',
      sceneNo: 3,
      storySlots: story,
      intentSlots: intent,
      answers: [],
      storyApproved: true,
      planExists: true,
    });
    expect(impact.intentToReask.map((s) => s.slotKey)).toEqual(['wolf_look']);
    expect(impact.reopenApproval).toBe(true);
    expect(impact.planRebuild).toBe(true);
  });
});

describe('agent follow-ups', () => {
  const slots = replaySlots([register]);
  const follow = { slotKey: 'final', topic: 't', label: 'L', hint: 'h', sceneNos: [] };
  it('refuses reserved keys and follow-ups when not allowed', () => {
    expect(checkTurn(turn({ slotKey: 'final', newSlot: follow }), slots, 3, true)).toEqual([
      '"final" is reserved; choose another key',
    ]);
    expect(checkTurn(turn({ slotKey: 'x', newSlot: { ...follow, slotKey: 'x' } }), slots, 3, false)[0]).toMatch(
      /do not add a follow-up/,
    );
    expect(checkTurn(turn({ slotKey: 'x', newSlot: { ...follow, slotKey: 'x' } }), slots, 3, true)).toEqual([]);
  });
});
