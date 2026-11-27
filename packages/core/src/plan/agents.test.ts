import { describe, expect, it } from 'vitest';
import { ModelGateway } from '../gateway/gateway.js';
import type { StoryDoc } from '../story/agents.js';
import { ctx, MemoryPorts, profile, result, ScriptedAdapter, silentLogger } from '../test/fakes.js';
import {
  checkScenePlan,
  checkSheets,
  sceneStyleNotes,
  planGates,
  toPlanScene,
  validateScene,
  writeScene,
  type BreakdownContext,
  type ScenePlanItem,
} from './agents.js';

const story: StoryDoc = {
  title: 'Wolf',
  logline: 'L',
  summary: 'S',
  scenes: [
    {
      sceneNo: 1,
      title: 'The first cry',
      paragraphs: [{ paraId: 'p_aaaaaaaaaa', text: '“Wolf!” cried Theo. “Help!”' }],
    },
  ],
};
const input: BreakdownContext = {
  story,
  characters: [{ characterId: 'theo', name: 'Theo', role: 'Boy', look: 'Freckles', personalityAndVoice: 'Cheeky' }],
  locations: [{ locationId: 'hill', name: 'Hill', description: 'Green' }],
  lines: [
    { lineId: 'L01', speakerId: 'theo', paraId: 'p_aaaaaaaaaa', text: 'Wolf!' },
    { lineId: 'L02', speakerId: 'theo', paraId: 'p_aaaaaaaaaa', text: 'Help!' },
  ],
  intentParagraphs: ['Warm.'],
  decisions: [],
  format: '16:9 · 24 fps',
  shotMinSec: 3,
  shotMaxSec: 6,
  language: 'English',
  targetShots: 2,
};
const plan: ScenePlanItem = {
  title: 'The first cry',
  summary: 'Theo cries wolf.',
  locationIds: ['hill'],
  characterIds: ['theo'],
  timeOfDay: 'morning',
  lineIds: ['L01', 'L02'],
  shotCount: 2,
  opening: 'Morning light.',
  closing: 'Theo laughing.',
};
const shot = (over: object = {}) => ({
  durationSec: 4,
  framing: 'Wide' as const,
  camera: 'Static, eye level',
  characterIds: ['theo'],
  locationId: 'hill',
  whatWeSee: 'Theo stands on the stone wall, hands cupped round his mouth.',
  dialogue: [] as Array<{ lineIds: string[]; speakerId: string; delivery: string }>,
  emotion: 'Mischief',
  sound: 'Wind over grass',
  ...over,
});

describe('checkScenePlan', () => {
  it('requires every ledger line exactly once, in order, and known IDs', () => {
    expect(checkScenePlan([plan], input)).toEqual([]);
    expect(checkScenePlan([{ ...plan, lineIds: ['L02', 'L01'] }], input)).toEqual([
      'lines must be assigned in ledger order',
    ]);
    expect(checkScenePlan([{ ...plan, lineIds: ['L01'], locationIds: ['moon'] }], input)).toEqual([
      'lines not assigned to any scene: L02',
      'scene 1: unknown location moon',
    ]);
  });
});

describe('validateScene', () => {
  it('assigns shot IDs in code and passes a good scene', () => {
    const scene = toPlanScene(1, plan, {
      shots: [
        shot({ dialogue: [{ lineIds: ['L01', 'L02'], speakerId: 'theo', delivery: 'Shouted, grinning' }] }),
        shot(),
      ],
    });
    expect(scene.shots.map((s) => s.shotId)).toEqual(['S01_SH01', 'S01_SH02']);
    expect(validateScene(scene, plan, input)).toEqual([]);
  });

  it('catches missing lines, wrong speakers, bad lengths, unknown IDs and vague words', () => {
    const scene = toPlanScene(1, plan, {
      shots: [
        shot({
          durationSec: 9,
          locationId: 'moon',
          dialogue: [{ lineIds: ['L01'], speakerId: 'mara', delivery: 'Loud' }],
        }),
        shot({ whatWeSee: 'Some sheep and various things.' }),
      ],
    });
    const problems = validateScene(scene, plan, input);
    expect(problems).toEqual(
      expect.arrayContaining([
        'S01_SH01: lasts 9 s; shots must be 3–6 s',
        'S01_SH01: unknown location moon',
        'S01_SH01: L01 is spoken by theo, not mara',
        'S01_SH02: whatWeSee uses vague words (some, various, things); be concrete',
        'dialogue lines missing from the shots: L02',
      ]),
    );
  });
});

describe('writeScene', () => {
  it('repairs a failing scene with the error list, then returns it valid', async () => {
    const bad = { shots: [shot({ dialogue: [{ lineIds: ['L01'], speakerId: 'theo', delivery: 'Shouted' }] })] };
    const good = { shots: [shot({ dialogue: [{ lineIds: ['L01', 'L02'], speakerId: 'theo', delivery: 'Shouted' }] })] };
    const openai = new ScriptedAdapter('openai', [
      result({ text: JSON.stringify(bad) }),
      result({ text: JSON.stringify(good) }),
    ]);
    const ports = new MemoryPorts((role) => profile({ role }));
    const gateway = new ModelGateway({
      adapters: { openai },
      config: ports,
      budget: ports,
      usage: ports,
      logger: silentLogger,
    });
    const out = await writeScene(gateway, ctx, input, { sceneNo: 1, plan, previousClosing: null });
    expect(out).toMatchObject({ problems: [], attempts: 2 });
    expect(openai.calls[1]!.messages[0]!.content).toMatch(/dialogue lines missing from the shots: L02/);
    expect(ports.rows.map((r) => r.step)).toEqual(['write_scene', 'repair_scene']);
  });
});

describe('planGates', () => {
  it('reports each gate with a reason', () => {
    const scene = toPlanScene(1, plan, {
      shots: [shot({ dialogue: [{ lineIds: ['L01', 'L02'], speakerId: 'theo', delivery: 'Shouted' }] })],
    });
    const gates = planGates({
      scenes: [{ scene, problems: [] }],
      lines: input.lines,
      characters: input.characters,
      locations: input.locations,
      shotMinSec: 3,
      shotMaxSec: 6,
      issuesDecided: true,
      fresh: false,
      locked: false,
    });
    expect(gates.filter((g) => !g.passed).map((g) => g.id)).toEqual(['fresh', 'approved']);
  });
});

describe('sample-shaped plans', () => {
  it('keeps one plan scene per story scene and the shot budget', () => {
    const twoScenes = {
      ...input,
      targetShots: 17,
      story: { ...story, scenes: [story.scenes[0]!, { ...story.scenes[0]!, sceneNo: 2, title: 'Two' }] },
    };
    const many = [plan, plan, plan].map((p) => ({ ...p, lineIds: [] as string[], shotCount: 15 }));
    expect(checkScenePlan(many, { ...twoScenes, lines: [] })).toEqual([
      'plan exactly one scene per story scene: 2 scenes, not 3',
      'plan 13–22 shots in total (about 17), not 45',
    ]);
  });

  it('treats length, names-as-IDs and shot-count drift as style notes that never block', () => {
    const scene = toPlanScene(1, plan, {
      shots: [
        shot({
          camera:
            'Locked low beside the old wall, looking slowly across the whole green slope through a gentle wide-angle lens at dawn',
          whatWeSee: 'In soft light, theo sits on the wall as the wolf watches.',
          dialogue: [{ lineIds: ['L01', 'L02'], speakerId: 'theo', delivery: 'Shouted' }],
        }),
        shot(),
      ],
    });
    expect(validateScene(scene, plan, input)).toEqual([]);
    expect(sceneStyleNotes(scene, { ...plan, shotCount: 6 }, input, { checkShotCount: true })).toEqual([
      'write 6 shots (one more or fewer at most), not 2',
      'S01_SH01: camera has 20 words; keep it to 10',
      'S01_SH01: whatWeSee uses the ID "theo"; write the name "Theo"',
    ]);
    expect(sceneStyleNotes(scene, { ...plan, shotCount: 6 }, input, { checkShotCount: false })).toHaveLength(2);
  });

  it('keeps a scene whose only leftovers are style notes, as warnings', async () => {
    const wordy = {
      shots: [
        shot({
          sound: 'w '.repeat(30).trim(),
          dialogue: [{ lineIds: ['L01', 'L02'], speakerId: 'theo', delivery: 'Shouted' }],
        }),
      ],
    };
    const openai = new ScriptedAdapter('openai', [
      result({ text: JSON.stringify(wordy) }),
      result({ text: JSON.stringify(wordy) }),
    ]);
    const ports = new MemoryPorts((role) => profile({ role }));
    const gateway = new ModelGateway({
      adapters: { openai },
      config: ports,
      budget: ports,
      usage: ports,
      logger: silentLogger,
    });
    const out = await writeScene(gateway, ctx, input, { sceneNo: 1, plan, previousClosing: null });
    expect(out.problems).toEqual([]);
    expect(out.warnings).toEqual(['S01_SH01: sound has 30 words; keep it to 12']);
  });

  it('requires final sheets with the same IDs and concrete looks', () => {
    expect(
      checkSheets(
        {
          characters: [
            {
              characterId: 'theo',
              name: 'Theo',
              role: 'Boy',
              look: 'Build and hair aren’t specified.',
              personalityAndVoice: 'x',
            },
          ],
          locations: [{ locationId: 'pasture', name: 'P', description: 'Green' }],
        },
        input,
      ),
    ).toEqual([
      'locations must have exactly these IDs: hill',
      'theo: describe the look concretely instead of saying it is unspecified',
    ]);
  });
});

describe('review fixes', () => {
  it('does not let duplicate IDs hide a missing character, and allows "unknown" as an ordinary word', () => {
    const twoChars = {
      ...input,
      characters: [...input.characters, { ...input.characters[0]!, characterId: 'wolf', name: 'The wolf' }],
    };
    const dup = { characters: [input.characters[0]!, input.characters[0]!], locations: input.locations };
    expect(checkSheets(dup, twoChars)[0]).toMatch(/exactly these IDs: theo, wolf/);
    const valley = {
      characters: input.characters,
      locations: [
        {
          locationId: 'hill',
          name: 'The Unknown Valley',
          description: 'A mist-filled valley whose far end is unknown',
        },
      ],
    };
    expect(checkSheets(valley, input)).toEqual([]);
  });

  it('names the scene and its problem in the schema gate', () => {
    const scene = toPlanScene(1, plan, {
      shots: [shot({ dialogue: [{ lineIds: ['L01', 'L02'], speakerId: 'theo', delivery: 'Shouted' }] })],
    });
    const gates = planGates({
      scenes: [{ scene, problems: ['S01_SH01: lasts 9 s; shots must be 3–6 s'] }],
      lines: input.lines,
      characters: input.characters,
      locations: input.locations,
      shotMinSec: 3,
      shotMaxSec: 6,
      issuesDecided: true,
      fresh: true,
      locked: false,
    });
    expect(gates[0]).toMatchObject({
      id: 'schema',
      passed: false,
      detail: 'scene 1: S01_SH01: lasts 9 s; shots must be 3–6 s',
    });
  });
});
