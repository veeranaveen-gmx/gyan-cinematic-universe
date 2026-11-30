import { describe, expect, it } from 'vitest';
import { fallbackTurn, irrelevantSlots, replaySlots } from '../conversation/engine.js';
import { ModelGateway } from '../gateway/gateway.js';
import type { StoryDoc } from '../story/agents.js';
import { ctx, MemoryPorts, profile, result, ScriptedAdapter, silentLogger } from '../test/fakes.js';
import { deriveIntent, estimatePlan, flagIssues, matchFormat, type IntentContext } from './agents.js';

const story: StoryDoc = {
  title: 'Wolf',
  logline: 'L',
  summary: 'S',
  scenes: [
    { sceneNo: 1, title: 'One', paragraphs: [{ paraId: 'p_aaaaaaaaaa', text: 'Theo watched the sheep.' }] },
    { sceneNo: 2, title: 'Two', paragraphs: [{ paraId: 'p_bbbbbbbbbb', text: 'The wolf seized a lamb.' }] },
  ],
};
const input: IntentContext = {
  story,
  characters: [],
  locations: [],
  evidence: ['Warm and hand-painted.'],
  format: null,
  language: 'English',
};

function gw(texts: string[]) {
  const openai = new ScriptedAdapter(
    'openai',
    texts.map((text) => result({ text })),
  );
  const ports = new MemoryPorts((role) => profile({ role }));
  return new ModelGateway({ adapters: { openai }, config: ports, budget: ports, usage: ports, logger: silentLogger });
}

describe('deriveIntent', () => {
  it('puts the format first and keeps only valid places', async () => {
    const out = await deriveIntent(
      gw([
        JSON.stringify({
          knownFacts: [{ label: 'Look', value: 'Hand-painted', source: 'voice_note' }],
          intentParagraphs: ['A warm look.'],
          slots: [
            { slotKey: 'format', label: 'F', topic: 'f', hint: 'h', sceneNos: [], paraIds: [], initialValue: null },
            {
              slotKey: 'wolf',
              label: 'The wolf',
              topic: 'the wolf',
              hint: 'h',
              sceneNos: [2, 9],
              paraIds: ['p_bbbbbbbbbb', 'p_zzzzzzzzzz'],
              initialValue: '',
            },
          ],
        }),
      ]),
      ctx,
      input,
    );
    expect(out.slots.map((s) => s.slotKey)).toEqual(['format', 'wolf']);
    expect(out.slots[1]).toMatchObject({ sceneNos: [2], paraIds: ['p_bbbbbbbbbb'], initialValue: null });
  });

  it('answers the format slot up front when the creator chose one', async () => {
    const out = await deriveIntent(gw([JSON.stringify({ knownFacts: [], intentParagraphs: ['x'], slots: [] })]), ctx, {
      ...input,
      format: '9:16 · 30 fps',
    });
    expect(replaySlots([{ kind: 'register', turnId: 't', slots: out.slots }])[0]).toMatchObject({
      status: 'answered',
      value: '9:16 · 30 fps',
    });
  });
});

describe('flagIssues', () => {
  it('turns issues into slots, dropping quotes that are not in the story', async () => {
    const slots = await flagIssues(
      gw([
        JSON.stringify({
          issues: [
            {
              kind: 'tone',
              topic: 'the lamb',
              label: 'Lamb',
              problem: 'Darker than you want.',
              quote: 'seized a lamb',
              paraId: 'p_bbbbbbbbbb',
              proposal: 'The wolf only stalks.',
            },
            {
              kind: 'missing',
              topic: 'Ben',
              label: 'Ben',
              problem: 'No look.',
              quote: 'invented words',
              paraId: null,
              proposal: 'Broad, black beard.',
            },
          ],
        }),
      ]),
      ctx,
      input,
      [],
    );
    expect(slots[0]).toMatchObject({
      slotKey: 'issue_1',
      sceneNos: [2],
      issue: { kind: 'tone', quote: 'seized a lamb' },
    });
    expect(slots[1]!.issue?.quote).toBeNull();
    const fallback = fallbackTurn(replaySlots([{ kind: 'register', turnId: 't', slots }])[0]!);
    expect(fallback).toMatchObject({ flag: 'tone', proposal: 'The wolf only stalks.' });
    expect(fallback.chips.map((c) => c.value)).toEqual(['@proposal', 'Keep as written']);
  });
});

describe('irrelevantSlots', () => {
  it('drops only open, non-issue slots other than the one asked', () => {
    const slots = replaySlots([
      {
        kind: 'register',
        turnId: 't',
        slots: [
          { slotKey: 'phone_framing', topic: 'f', hint: '', paraIds: [], sceneNos: [] },
          { slotKey: 'audience', topic: 'a', hint: '', paraIds: [], sceneNos: [] },
          {
            slotKey: 'issue_1',
            topic: 'i',
            hint: '',
            paraIds: [],
            sceneNos: [],
            issue: { kind: 'tone', quote: null, proposal: 'p' },
          },
        ],
      },
    ]);
    const turn = { ...fallbackTurn(slots[1]!), irrelevant: ['phone_framing', 'audience', 'issue_1', 'nope'] };
    expect(irrelevantSlots(turn, slots).map((s) => s.slotKey)).toEqual(['phone_framing']);
  });
});

describe('formats and estimates', () => {
  it('maps answers to supported formats', () => {
    expect(matchFormat('16:9 · 24 fps')).toBe('16:9 · 24 fps');
    expect(matchFormat('Phones (vertical 9:16)')).toBe('9:16 · 30 fps');
    expect(matchFormat('Cinema, widescreen')).toBe('2.39:1 · 24 fps');
    expect(matchFormat('whatever you think')).toBeNull();
  });

  it('estimates shots, running time and cost from the story size and planner prices', () => {
    const long: StoryDoc = {
      ...story,
      scenes: [{ sceneNo: 1, title: 'x', paragraphs: [{ paraId: 'p_aaaaaaaaaa', text: 'word '.repeat(544) }] }],
    };
    const est = estimatePlan({
      story: long,
      dialogueLines: 13,
      shotMinSec: 3,
      shotMaxSec: 6,
      pricing: { inPerMTok: 2, cachedInPerMTok: null, outPerMTok: 8, gpuSecond: null, imageOutPerMTok: null },
    });
    expect(est.shots).toBe(17);
    expect(est.runningTimeSec).toBe(77);
    expect(est.usd).toBeGreaterThan(0.05);
    expect(est.usd).toBeLessThan(0.2);
    expect(estimatePlan({ story: long, dialogueLines: 0, shotMinSec: 3, shotMaxSec: 6, pricing: null }).usd).toBeNull();
  });
});
