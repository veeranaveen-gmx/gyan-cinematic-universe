import { describe, expect, it } from 'vitest';
import { boyWhoCriedWolfLedger, boyWhoCriedWolfPlan } from '../fixtures/index.js';
import {
  AgentProfile,
  Budget,
  Chips,
  computePlanStats,
  missingCapabilities,
  ModelTurnOutput,
  Plan,
  RECOMMENDED_DEFAULTS,
  StoryInput,
  StoryVersion,
  WorkspaceDefaults,
} from '../index.js';

describe('Plan', () => {
  it('accepts the sample Shot Planner and derives its stats in code', () => {
    const plan = Plan.parse(boyWhoCriedWolfPlan);
    expect(computePlanStats(plan)).toEqual({ scenes: 3, shots: 17, dialogueLines: 13, runningTimeSec: 73 });
  });

  it('references every dialogue span in the ledger exactly once', () => {
    const used = Plan.parse(boyWhoCriedWolfPlan).scenes.flatMap((s) =>
      s.shots.flatMap((sh) => sh.dialogue.flatMap((d) => d.lineIds)),
    );
    expect(used.sort()).toEqual(boyWhoCriedWolfLedger.map((l) => l.lineId).sort());
  });

  it('rejects invented characters, unknown locations and out-of-order shot IDs', () => {
    const bad = structuredClone(boyWhoCriedWolfPlan);
    bad.scenes[0]!.shots[0]!.characterIds = ['stranger'];
    bad.scenes[0]!.shots[1]!.locationId = 'moon';
    bad.scenes[0]!.shots[2]!.shotId = 'S01_SH09';
    const messages = Plan.safeParse(bad).error!.issues.map((i) => i.message);
    expect(messages).toEqual(
      expect.arrayContaining(['unknown character stranger', 'unknown location moon', 'expected S01_SH03']),
    );
  });
});

describe('chat turn rules', () => {
  const chip = (label: string, suggested = false) => ({ label, value: label, suggested });

  it('accepts up to 3 chips with exactly one suggested', () => {
    expect(Chips.safeParse([chip('Yes: Theo, age ten', true), chip('Yes, a different name')]).success).toBe(true);
  });

  it('rejects 4 chips, long labels, and zero or two suggestions', () => {
    expect(Chips.safeParse([chip('a', true), chip('b'), chip('c'), chip('d')]).success).toBe(false);
    expect(Chips.safeParse([chip('x'.repeat(26), true)]).success).toBe(false);
    expect(Chips.safeParse([chip('a'), chip('b')]).success).toBe(false);
    expect(Chips.safeParse([chip('a', true), chip('b', true)]).success).toBe(false);
  });

  it('validates a model turn', () => {
    const turn = {
      slotKey: 'wolf-look',
      question: 'In scene 3, how should the wolf look?',
      why: 'It decides how frightening the turn feels.',
      chips: [chip('Natural, not monstrous', true), chip('Shadowy, glowing eyes')],
      proposal: null,
      flag: null,
      irrelevant: [],
      newSlot: null,
      closing: null,
      done: false,
    };
    expect(ModelTurnOutput.parse(turn).chips).toHaveLength(2);
    expect(ModelTurnOutput.safeParse({ ...turn, why: ' ' }).success).toBe(false);
  });
});

describe('StoryVersion', () => {
  it('rejects duplicate paragraph IDs and unordered scenes', () => {
    const story = {
      storyId: '33333333-3333-4333-8333-333333333333',
      projectId: '11111111-1111-4111-8111-111111111111',
      version: 2,
      parentVersion: 1,
      title: 'The Boy Who Cried Wolf',
      logline: 'A shepherd boy cries wolf.',
      summary: '',
      scenes: [
        { sceneNo: 1, title: 'The first cry', paragraphs: [{ paraId: 'p_aaaaaa', text: 'One.' }] },
        { sceneNo: 3, title: 'The real wolf', paragraphs: [{ paraId: 'p_aaaaaa', text: 'Two.' }] },
      ],
    };
    const messages = StoryVersion.safeParse(story).error!.issues.map((i) => i.message);
    expect(messages.some((m) => m.includes('duplicate paragraph ID'))).toBe(true);
    expect(messages.some((m) => m.includes('numbered 1..n'))).toBe(true);
  });
});

describe('settings', () => {
  it('blocks a shortest shot that is not shorter than the longest', () => {
    expect(WorkspaceDefaults.safeParse(RECOMMENDED_DEFAULTS).success).toBe(true);
    expect(WorkspaceDefaults.safeParse({ ...RECOMMENDED_DEFAULTS, shotMinSec: 7, shotMaxSec: 6 }).success).toBe(false);
  });

  it('blocks a per-project budget above the monthly one', () => {
    expect(Budget.safeParse({ monthlyUsd: 15, alertPercent: 80, perProjectUsd: 20 }).success).toBe(false);
  });

  it('blocks a backup model identical to the main model', () => {
    const ref = { provider: 'openai', modelId: 'gpt-6.2-sol' } as const;
    expect(
      AgentProfile.safeParse({ role: 'planner', primaryModel: ref, backupModel: ref, promptVersion: 'v1' }).success,
    ).toBe(false);
  });

  it('reports what a model lacks for a role', () => {
    expect(missingCapabilities('transcriber', ['text', 'json'])).toEqual(['audio']);
    expect(missingCapabilities('planner', ['text', 'json'])).toEqual([]);
  });
});

describe('StoryInput', () => {
  it('enforces upload size limits', () => {
    const upload = {
      kind: 'pdf',
      uploadId: '44444444-4444-4444-8444-444444444444',
      fileName: 'story.pdf',
      sizeBytes: 30 * 1024 * 1024,
    };
    expect(StoryInput.safeParse(upload).success).toBe(false);
    expect(StoryInput.safeParse({ ...upload, sizeBytes: 113_253 }).success).toBe(true);
  });
});
