import { describe, expect, it } from 'vitest';
import { replaySlots } from '../conversation/engine.js';
import { ModelGateway } from '../gateway/gateway.js';
import { ctx, MemoryPorts, profile, result, ScriptedAdapter, silentLogger } from '../test/fakes.js';
import {
  applyToStory,
  draftStory,
  extractStory,
  nextTurn,
  proposeEdit,
  verifyLedger,
  type StoryDoc,
} from './agents.js';

function gw(script: string[]) {
  const openai = new ScriptedAdapter(
    'openai',
    script.map((text) => result({ text })),
  );
  const ports = new MemoryPorts((role) => profile({ role }));
  return {
    openai,
    gateway: new ModelGateway({
      adapters: { openai },
      config: ports,
      budget: ports,
      usage: ports,
      logger: silentLogger,
    }),
  };
}

const story: StoryDoc = {
  title: 'The Boy Who Cried Wolf',
  logline: 'A boy cries wolf.',
  summary: 'A bored boy fools his village.',
  scenes: [
    {
      sceneNo: 1,
      title: 'The first cry',
      paragraphs: [
        { paraId: 'p_aaaaaaaaaa', text: 'Theo watched the sheep above Larkhill.' },
        {
          paraId: 'p_bbbbbbbbbb',
          text: 'Mara looked at him. “Lies cost us all, Theo,” she said. “Don’t do it again.”',
        },
      ],
    },
  ],
};

describe('draftStory', () => {
  it('assigns paragraph IDs and maps slot paragraph numbers onto them', async () => {
    const { gateway } = gw([
      JSON.stringify({
        title: 'Wolf',
        logline: 'A boy cries wolf.',
        summary: 'Summary.',
        scenes: [{ title: 'Dawn', paragraphs: ['One.', 'Two.'] }],
        slots: [
          { slotKey: 'name', topic: 'his name', hint: 'h', sceneNo: 1, paragraphNos: [2, 9] },
          { slotKey: 'name', topic: 'dup', hint: 'h', sceneNo: 1, paragraphNos: [] },
        ],
      }),
    ]);
    const out = await draftStory(gateway, ctx, { idea: 'wolf', evidence: [], language: 'English' });
    expect(out.slots).toHaveLength(1);
    expect(out.slots[0]!.paraIds).toEqual([out.story.scenes[0]!.paragraphs[1]!.paraId]);
  });
});

describe('nextTurn', () => {
  const slots = replaySlots([
    {
      kind: 'register',
      turnId: 't0',
      slots: [{ slotKey: 'tone', topic: 'the tone', hint: 'h', paraIds: [], sceneNos: [] }],
    },
  ]);
  const input = {
    flow: 'story' as const,
    summary: 's',
    slots,
    lastAnswer: null,
    chipsPerQuestion: 3,
    questionsAllowed: 6,
    language: 'English',
  };
  const good = {
    slotKey: 'tone',
    question: 'Q?',
    why: 'W.',
    chips: [{ label: 'Playful', value: 'x', suggested: true }],
    proposal: null,
    flag: null,
    irrelevant: [],
    newSlot: null,
    closing: null,
    done: false,
  };

  it('retries a turn that fails the checks, telling the model why', async () => {
    const { gateway, openai } = gw([JSON.stringify({ ...good, slotKey: 'ending' }), JSON.stringify(good)]);
    const out = await nextTurn(gateway, ctx, input);
    expect(out).toMatchObject({ fallback: false, turn: { slotKey: 'tone' } });
    expect(openai.calls[1]!.messages[0]!.content).toMatch(/was rejected: slotKey "ending"/);
  });

  it('falls back to a template question after two bad turns', async () => {
    const bad = JSON.stringify({ ...good, chips: [{ label: 'A', value: 'a', suggested: false }] });
    const { gateway } = gw([bad, bad]);
    const out = await nextTurn(gateway, ctx, input);
    expect(out.fallback).toBe(true);
    expect(out.turn.question).toBe('What would you like for the tone?');
  });
});

describe('applyToStory', () => {
  it('applies only real changes to known paragraphs', async () => {
    const { gateway } = gw([
      JSON.stringify({
        changes: [
          { paraId: 'p_aaaaaaaaaa', text: 'Ten-year-old Theo watched the sheep above Larkhill.' },
          { paraId: 'p_bbbbbbbbbb', text: story.scenes[0]!.paragraphs[1]!.text },
          { paraId: 'p_zzzzzzzzzz', text: 'ignored' },
        ],
        summary: 'New summary.',
      }),
    ]);
    const out = await applyToStory(gateway, ctx, {
      story,
      decision: 'Make him ten',
      topic: 'his age',
      targetParaIds: [],
      language: 'English',
    });
    expect(out.changedParaIds).toEqual(['p_aaaaaaaaaa']);
    expect(out.scenes[0]!.paragraphs[0]!.text).toMatch(/^Ten-year-old/);
    expect(out.summary).toBe('New summary.');
  });
});

describe('proposeEdit', () => {
  it('splices a selection replacement into the paragraph', async () => {
    const { gateway } = gw([JSON.stringify({ text: 'the flock', answers: [] })]);
    const out = await proposeEdit(gateway, ctx, {
      story,
      paraId: 'p_aaaaaaaaaa',
      baseText: story.scenes[0]!.paragraphs[0]!.text,
      selection: { start: 13, end: 22, text: 'the sheep' },
      instruction: 'more poetic',
      attempt: 0,
      earlierVariants: [],
      openSlots: [],
      language: 'English',
    });
    expect(out.proposedText).toBe('Theo watched the flock above Larkhill.');
  });
});

describe('dialogue ledger', () => {
  const extraction = {
    logline: 'L.',
    summary: 'S.',
    characters: [{ characterId: 'mara', name: 'Mara', role: 'Elder', look: 'Grey', personalityAndVoice: 'Firm' }],
    locations: [{ locationId: 'hill', name: 'Hill', description: 'Green' }],
    lines: [
      { speakerId: 'mara', paraId: 'p_bbbbbbbbbb', text: 'Don’t do it again.' },
      { speakerId: 'mara', paraId: 'p_bbbbbbbbbb', text: 'Lies cost us all, Theo,' },
    ],
  };

  it('orders lines by position and numbers them', () => {
    const out = verifyLedger(story.scenes, extraction);
    expect(out.problems).toEqual([]);
    expect(out.lines.map((l) => [l.lineId, l.text])).toEqual([
      ['L01', 'Lies cost us all, Theo,'],
      ['L02', 'Don’t do it again.'],
    ]);
  });

  it('rejects paraphrased lines and unknown speakers', () => {
    const bad = { ...extraction, lines: [{ speakerId: 'ben', paraId: 'p_bbbbbbbbbb', text: 'Lies cost everyone' }] };
    expect(verifyLedger(story.scenes, bad).problems).toHaveLength(2);
  });

  it('retries once with the problems, then gives up for a person to decide', async () => {
    const bad = JSON.stringify({
      ...extraction,
      lines: [{ speakerId: 'mara', paraId: 'p_bbbbbbbbbb', text: 'Paraphrase' }],
    });
    const { gateway, openai } = gw([bad, JSON.stringify(extraction)]);
    const out = await extractStory(gateway, ctx, story, 'English');
    expect(out.lines).toHaveLength(2);
    expect(openai.calls[1]!.messages[0]!.content).toMatch(/not an exact span/);
    const failing = gw([bad, bad]);
    await expect(extractStory(failing.gateway, ctx, story, 'English')).rejects.toMatchObject({
      kind: 'invalid_output',
    });
  });
});
