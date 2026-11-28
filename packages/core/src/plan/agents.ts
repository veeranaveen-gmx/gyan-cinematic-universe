import {
  FRAMINGS,
  Framing,
  GROUP_IDS,
  LineId,
  NonEmpty,
  PlanScene,
  Slug,
  BANNED_VAGUE_TERMS,
  findVagueTerms,
  type Character,
  type DialogueLine,
  type GateView,
  type Location,
  type Shot,
} from '@gcu/shared';
import { z } from 'zod';
import { GatewayError } from '../gateway/errors.js';
import type { ModelGateway } from '../gateway/gateway.js';
import type { CallContext } from '../gateway/types.js';
import type { StoryDoc } from '../story/agents.js';
import { storyForPrompt } from '../story/text.js';

/** Bumped whenever a breakdown prompt changes; stored with the plan. */
export const PLAN_PROMPT_VERSION = 'plan@1';

export interface BreakdownContext {
  story: StoryDoc;
  characters: Character[];
  locations: Location[];
  /** The verified dialogue ledger of the approved story, in order, with the paragraph each line is in. */
  lines: Array<DialogueLine & { paraId: string }>;
  intentParagraphs: string[];
  decisions: Array<{ label: string; value: string }>;
  format: string;
  shotMinSec: number;
  shotMaxSec: number;
  language: string;
  /** About how many shots the film should have, from the story's length (the sample: 542 words, 17 shots). */
  targetShots: number;
}

/** Word limits per field, so the plan reads like a shot list, not prose (checked in code, repaired once). */
export const FIELD_WORDS = { camera: 10, emotion: 6, sound: 12, delivery: 8, whatWeSee: 45 } as const;

const RULES = `You are the planner in GMX Cinematic Universe. You turn an approved story into a shot-by-shot plan that image, video and sound teams will follow exactly.
- Every value is concrete and visual: name who, where, what moves, the light, the lens feel. Never use these vague words, even when an answer you were given uses them: ${BANNED_VAGUE_TERMS.map((t) => `"${t}"`).join(', ')}. Give a number or a concrete detail instead ("three steps", not "a few steps").
- Use only the characters and locations in the registries, by their IDs (or "villagers" / "crowd" / "extras" for groups).
- In prose fields write character names as names ("Theo"), never their IDs ("theo").
- Write like a shot list, short and exact. camera at most ${FIELD_WORDS.camera} words, emotion at most ${FIELD_WORDS.emotion}, sound at most ${FIELD_WORDS.sound}, delivery at most ${FIELD_WORDS.delivery}, whatWeSee at most ${FIELD_WORDS.whatWeSee}.
  Style (from a different story): camera "Slow push-in, low angle" · emotion "Dread, then resolve" · sound "Wind, gulls, a door banging" · delivery "whispered, shaking" · whatWeSee "Ada climbs the spiral stairs, lamp in hand; rain streaks the tower window."
- Dialogue is referenced by line ID only; never retype it.
- Respect the creator's intent and decisions exactly.`;

/** The stable prefix every breakdown call shares, so the provider's prompt cache applies (KICKOFF.md section 9). */
export function breakdownPrefix(ctx: BreakdownContext): string {
  const chars = ctx.characters
    .map((c) => `- ${c.characterId}: ${c.name}, ${c.role}. Look: ${c.look}. Voice: ${c.personalityAndVoice}`)
    .join('\n');
  const locs = ctx.locations.map((l) => `- ${l.locationId}: ${l.name}. ${l.description}`).join('\n');
  const lines = ctx.lines.map((l) => `- ${l.lineId} [${l.speakerId}, ${l.paraId}]: “${l.text}”`).join('\n');
  const decisions = ctx.decisions.map((d) => `- ${d.label}: ${d.value}`).join('\n');
  return [
    `Language: ${ctx.language}`,
    `Format: ${ctx.format}. Every shot lasts ${ctx.shotMinSec} to ${ctx.shotMaxSec} seconds (whole seconds).`,
    `Framings: ${FRAMINGS.join(', ')}.`,
    `Creator's intent:\n${ctx.intentParagraphs.join('\n')}`,
    `Creator's decisions:\n${decisions || '(none)'}`,
    `Characters:\n${chars}`,
    `Locations:\n${locs}`,
    `Dialogue ledger:\n${lines || '(no dialogue)'}`,
  ].join('\n\n');
}

// ---------- Scene plan ----------

// Length caps on model-written text are generous: OpenAI's strict mode cannot enforce string lengths, so a tight cap
// here would only turn a good, slightly long answer into a paid retry. Prompts ask for brevity instead.
/** Above this many story scenes the planner may merge them; below it, one plan scene per story scene. */
export const MAX_PLAN_SCENES = 40;

const FinalCharacter = z.object({
  characterId: Slug,
  name: NonEmpty.max(120),
  role: NonEmpty.max(300),
  look: NonEmpty.max(800),
  personalityAndVoice: NonEmpty.max(600),
});
const FinalLocation = z.object({ locationId: Slug, name: NonEmpty.max(120), description: NonEmpty.max(800) });

const ScenePlanOutput = z.object({
  characters: z.array(FinalCharacter).min(1).max(40),
  locations: z.array(FinalLocation).min(1).max(40),
  scenes: z
    .array(
      z.object({
        title: NonEmpty.max(160),
        summary: NonEmpty.max(2000),
        locationIds: z.array(Slug).min(1).max(6),
        characterIds: z.array(Slug).max(20),
        timeOfDay: NonEmpty.max(120),
        lineIds: z.array(LineId),
        shotCount: z.number().int().min(1).max(30),
        opening: NonEmpty.max(1500),
        closing: NonEmpty.max(1500),
      }),
    )
    .min(1)
    .max(MAX_PLAN_SCENES),
});
export type ScenePlanItem = z.infer<typeof ScenePlanOutput>['scenes'][number];

const PLAN_SYSTEM = `${RULES}

Plan the scenes of the film before any shot is written.
- When the story has several scenes, plan exactly one scene per story scene, in the same order, with the story's scene titles.
- Plan about the target number of shots for the whole film (given below), spread by how much happens in each scene.
- characters and locations: the final sheets for the plan, with exactly the same IDs as the registries. Make every look concrete enough to draw (age, build, hair, clothing, signature item) and every place concrete enough to film. Fold in the creator's decisions; where the story is silent, choose details that fit the story and intent. Never write that something is unspecified.
- lineIds: the dialogue lines spoken in that scene. Every ledger line belongs to exactly one scene, in ledger order.
- shotCount: how many shots the scene needs at the given shot length, so the pacing serves the intent (about one shot per beat; a spoken line usually gets its own shot).
- opening and closing: the continuity anchors at the start and end of the scene: time of day and light, where each character is, what they hold or wear, the state of key props.`;

const UNSPECIFIED = /\b(?:(?:not|isn['’]t|aren['’]t)\s+specified|unspecified)\b/i;

export interface ScenePlanResult {
  scenes: ScenePlanItem[];
  characters: Character[];
  locations: Location[];
}

/** The final character and location sheets must keep the registry IDs and say something concrete. */
export function checkSheets(out: Pick<ScenePlanResult, 'characters' | 'locations'>, ctx: BreakdownContext): string[] {
  const problems: string[] = [];
  // Same set, no duplicates: [theo, theo] must not pass for [theo, wolf].
  const same = (a: string[], b: string[]) =>
    new Set(a).size === a.length && a.length === b.length && b.every((x) => a.includes(x));
  if (
    !same(
      out.characters.map((c) => c.characterId),
      ctx.characters.map((c) => c.characterId),
    )
  ) {
    problems.push(`characters must have exactly these IDs: ${ctx.characters.map((c) => c.characterId).join(', ')}`);
  }
  if (
    !same(
      out.locations.map((l) => l.locationId),
      ctx.locations.map((l) => l.locationId),
    )
  ) {
    problems.push(`locations must have exactly these IDs: ${ctx.locations.map((l) => l.locationId).join(', ')}`);
  }
  for (const c of out.characters)
    if (UNSPECIFIED.test(c.look))
      problems.push(`${c.characterId}: describe the look concretely instead of saying it is unspecified`);
  for (const l of out.locations)
    if (UNSPECIFIED.test(l.description))
      problems.push(`${l.locationId}: describe the place concretely instead of saying it is unspecified`);
  return problems;
}

export function shotBudget(target: number): { min: number; max: number } {
  return { min: Math.max(1, Math.floor(target * 0.8)), max: Math.ceil(target * 1.25) };
}

export function checkScenePlan(plan: ScenePlanItem[], ctx: BreakdownContext): string[] {
  const problems: string[] = [];
  const storyScenes = ctx.story.scenes.length;
  if (storyScenes >= 2 && storyScenes <= MAX_PLAN_SCENES && plan.length !== storyScenes) {
    problems.push(`plan exactly one scene per story scene: ${storyScenes} scenes, not ${plan.length}`);
  }
  const total = plan.reduce((n, s) => n + s.shotCount, 0);
  const budget = shotBudget(ctx.targetShots);
  if (total < budget.min || total > budget.max) {
    problems.push(`plan ${budget.min}–${budget.max} shots in total (about ${ctx.targetShots}), not ${total}`);
  }
  const chars = new Set(ctx.characters.map((c) => c.characterId));
  const locs = new Set(ctx.locations.map((l) => l.locationId));
  const assigned = plan.flatMap((s) => s.lineIds);
  const ledger = ctx.lines.map((l) => l.lineId);
  const missing = ledger.filter((id) => !assigned.includes(id));
  const extra = assigned.filter((id) => !ledger.includes(id));
  const dupes = assigned.filter((id, i) => assigned.indexOf(id) !== i);
  if (missing.length) problems.push(`lines not assigned to any scene: ${missing.join(', ')}`);
  if (extra.length) problems.push(`unknown line IDs: ${extra.join(', ')}`);
  if (dupes.length) problems.push(`lines assigned twice: ${[...new Set(dupes)].join(', ')}`);
  if (!missing.length && !extra.length && !dupes.length && assigned.join() !== ledger.join()) {
    problems.push('lines must be assigned in ledger order');
  }
  plan.forEach((s, i) => {
    for (const id of s.locationIds) if (!locs.has(id)) problems.push(`scene ${i + 1}: unknown location ${id}`);
    for (const id of s.characterIds)
      if (!chars.has(id) && !GROUP_IDS.has(id)) problems.push(`scene ${i + 1}: unknown character ${id}`);
  });
  return problems;
}

export async function planScenes(
  gateway: ModelGateway,
  ctx: CallContext,
  input: BreakdownContext,
): Promise<ScenePlanResult> {
  const base = `${breakdownPrefix(input)}\n\nTarget: about ${input.targetShots} shots in total (${shotBudget(input.targetShots).min}–${shotBudget(input.targetShots).max}).\n\nStory:\n${storyForPrompt(input.story)}`;
  let problems: string[] = [];
  for (let attempt = 0; attempt < 2; attempt++) {
    const content = problems.length
      ? `${base}\n\nYour previous scene plan had these problems; fix them:\n${problems.join('\n')}`
      : base;
    const res = await gateway.generateJson(
      'planner',
      { ...ctx, step: 'plan_scenes' },
      { system: PLAN_SYSTEM, messages: [{ role: 'user', content }] },
      ScenePlanOutput,
      'scene_plan',
    );
    const sceneProblems = checkScenePlan(res.value.scenes, input);
    const sheetProblems = checkSheets(res.value, input);
    problems = [...sceneProblems, ...sheetProblems];
    if (!problems.length) {
      return { scenes: res.value.scenes, characters: res.value.characters, locations: res.value.locations };
    }
    // The sheets only refine the extracted registries: if they still fail on the last attempt, the plan keeps the
    // extracted ones rather than failing the whole build.
    if (attempt === 1 && !sceneProblems.length) {
      return { scenes: res.value.scenes, characters: input.characters, locations: input.locations };
    }
  }
  throw new GatewayError('invalid_output', `the scene plan failed its checks: ${problems.slice(0, 3).join('; ')}`);
}

// ---------- Shots for one scene ----------

const ShotDraft = z.object({
  durationSec: z.number().int().min(1).max(30),
  framing: Framing,
  camera: NonEmpty.max(400),
  characterIds: z.array(Slug).max(12),
  locationId: Slug,
  whatWeSee: NonEmpty.max(2000),
  dialogue: z
    .array(z.object({ lineIds: z.array(LineId).min(1).max(8), speakerId: Slug, delivery: NonEmpty.max(400) }))
    .max(8),
  emotion: NonEmpty.max(400),
  sound: NonEmpty.max(600),
});
const SceneDraft = z.object({ shots: z.array(ShotDraft).min(1).max(40) });
type SceneDraft = z.infer<typeof SceneDraft>;

const SCENE_SYSTEM = `${RULES}

Write every shot of one scene.
- Use the planned shot count; one more or one fewer only if the beats clearly need it.
- Keep most shots short: prefer the lower half of the allowed length, and give the full length only to shots that need to breathe.
- Each shot: framing (from the list), camera (movement and angle, e.g. "Slow push-in, eye level"), characterIds in frame, locationId, whatWeSee (one to three concrete sentences: action, positions, light), dialogue, emotion, sound (diegetic sound and music).
- dialogue: every line ID assigned to this scene appears in exactly one shot, in ledger order. When a dialogue tag splits one utterance, put both line IDs in the same entry. speakerId is the ledger's speaker. delivery says how it is said. A shot with no speech has an empty dialogue list.
- Start from the scene's opening anchor and end on its closing anchor, so it cuts cleanly with the scenes around it.`;

export interface SceneTask {
  sceneNo: number;
  plan: ScenePlanItem;
  /** The previous scene's closing anchor, for continuity. */
  previousClosing: string | null;
}

export interface WrittenScene {
  scene: PlanScene;
  /** Quality-gate failures left after the repairs: the scene needs a person. */
  problems: string[];
  /** Style notes left after the repairs (length, wording, shot count): recorded, never blocking. */
  warnings: string[];
  attempts: number;
}

export function sceneId(sceneNo: number): string {
  return `S${String(sceneNo).padStart(2, '0')}`;
}

/** Shot IDs and order are assigned in code, so the model can never number them wrong. */
export function toPlanScene(sceneNo: number, plan: ScenePlanItem, draft: SceneDraft): PlanScene {
  const id = sceneId(sceneNo);
  return {
    sceneId: id,
    title: plan.title,
    locationIds: plan.locationIds,
    timeOfDay: plan.timeOfDay,
    shots: draft.shots.map((s, i) => ({
      shotId: `${id}_SH${String(i + 1).padStart(2, '0')}`,
      order: i + 1,
      ...s,
      dialogue: s.dialogue,
    })),
  };
}

/**
 * Layer-1 quality gates for one scene, all deterministic (KICKOFF.md section 9): schema, dialogue coverage and order,
 * registry IDs, shot length and concrete values.
 */
export function validateScene(scene: PlanScene, plan: ScenePlanItem, ctx: BreakdownContext): string[] {
  const problems: string[] = [];
  const parsed = PlanScene.safeParse(scene);
  if (!parsed.success)
    problems.push(...parsed.error.issues.slice(0, 5).map((i) => `${i.path.join('.')}: ${i.message}`));
  const chars = new Set(ctx.characters.map((c) => c.characterId));
  const locs = new Set(ctx.locations.map((l) => l.locationId));
  const speakerOf = new Map(ctx.lines.map((l) => [l.lineId, l.speakerId]));

  const used: string[] = [];
  for (const shot of scene.shots) {
    const at = shot.shotId;
    if (!Number.isInteger(shot.durationSec) || shot.durationSec < ctx.shotMinSec || shot.durationSec > ctx.shotMaxSec) {
      problems.push(`${at}: lasts ${shot.durationSec} s; shots must be ${ctx.shotMinSec}–${ctx.shotMaxSec} s`);
    }
    if (!locs.has(shot.locationId)) problems.push(`${at}: unknown location ${shot.locationId}`);
    for (const id of shot.characterIds)
      if (!chars.has(id) && !GROUP_IDS.has(id)) problems.push(`${at}: unknown character ${id}`);
    for (const d of shot.dialogue) {
      for (const lineId of d.lineIds) {
        used.push(lineId);
        const speaker = speakerOf.get(lineId);
        if (!speaker) problems.push(`${at}: ${lineId} is not in the dialogue ledger`);
        else if (speaker !== d.speakerId) problems.push(`${at}: ${lineId} is spoken by ${speaker}, not ${d.speakerId}`);
      }
    }
    const fields: Array<[string, string]> = [
      ['camera', shot.camera],
      ['whatWeSee', shot.whatWeSee],
      ['emotion', shot.emotion],
      ['sound', shot.sound],
      ...shot.dialogue.map((d): [string, string] => ['delivery', d.delivery]),
    ];
    for (const [field, text] of fields) {
      const vague = findVagueTerms(text);
      if (vague.length) problems.push(`${at}: ${field} uses vague words (${vague.join(', ')}); be concrete`);
    }
  }
  const expected = plan.lineIds;
  const missing = expected.filter((id) => !used.includes(id));
  const stray = used.filter((id) => !expected.includes(id));
  const twice = used.filter((id, i) => used.indexOf(id) !== i);
  if (missing.length) problems.push(`dialogue lines missing from the shots: ${missing.join(', ')}`);
  if (stray.length) problems.push(`dialogue lines that belong to other scenes: ${[...new Set(stray)].join(', ')}`);
  if (twice.length) problems.push(`dialogue lines used more than once: ${[...new Set(twice)].join(', ')}`);
  if (!missing.length && !stray.length && !twice.length && used.join() !== expected.join()) {
    problems.push('dialogue lines must follow the ledger order');
  }
  return problems;
}

function shotFields(shot: Shot): Array<[string, string]> {
  return [
    ['camera', shot.camera],
    ['whatWeSee', shot.whatWeSee],
    ['emotion', shot.emotion],
    ['sound', shot.sound],
    ...shot.dialogue.map((d): [string, string] => ['delivery', d.delivery]),
  ];
}

/**
 * Style notes on a model-written scene: field length, names written as IDs, drift from the planned shot count.
 * They earn one repair and are then only recorded: style never blocks a plan, and never applies to the creator's
 * own edits.
 */
export function sceneStyleNotes(
  scene: PlanScene,
  plan: ScenePlanItem,
  ctx: BreakdownContext,
  opts: { checkShotCount: boolean },
): string[] {
  const notes: string[] = [];
  if (opts.checkShotCount && Math.abs(scene.shots.length - plan.shotCount) > 1) {
    notes.push(`write ${plan.shotCount} shots (one more or fewer at most), not ${scene.shots.length}`);
  }
  const words = (t: string) => t.trim().split(/\s+/).filter(Boolean).length;
  // Proper names whose ID is the same word in lower case ("theo" for Theo). It can also match an ordinary word
  // ("dawn" for Dawn), which is why this is a style note and not a gate.
  const ids = ctx.characters.filter(
    (c) => /^[A-Z][\p{L}'’-]*$/u.test(c.name) && c.name.toLowerCase() === c.characterId,
  );
  for (const shot of scene.shots) {
    for (const [field, text] of shotFields(shot)) {
      const limit = FIELD_WORDS[field as keyof typeof FIELD_WORDS];
      // A few words over is fine; only a field half again too long is sent back.
      if (limit && words(text) > Math.ceil(limit * 1.5)) {
        notes.push(`${shot.shotId}: ${field} has ${words(text)} words; keep it to ${limit}`);
      }
      for (const c of ids) {
        if (new RegExp(`(^|[^\\w-])${c.characterId}(?![\\w-])`).test(text)) {
          notes.push(`${shot.shotId}: ${field} uses the ID "${c.characterId}"; write the name "${c.name}"`);
        }
      }
    }
  }
  return notes;
}

/**
 * Writes one scene, validates it and repairs it with the error list; after the second failed attempt the scene is
 * returned with its problems so a person can decide (KICKOFF.md section 4, Breakdown).
 */
export async function writeScene(
  gateway: ModelGateway,
  ctx: CallContext,
  input: BreakdownContext,
  task: SceneTask,
  feedback: string | null = null,
): Promise<WrittenScene> {
  const prefix = breakdownPrefix(input);
  const storyScene = input.story.scenes.find((s) => s.sceneNo === task.sceneNo);
  const slice = [
    `Scene ${task.sceneNo}: ${task.plan.title}`,
    `Summary: ${task.plan.summary}`,
    `Locations: ${task.plan.locationIds.join(', ')}. Time of day: ${task.plan.timeOfDay}.`,
    `Characters: ${task.plan.characterIds.join(', ') || '(none)'}.`,
    `Dialogue lines in this scene, in order: ${task.plan.lineIds.join(', ') || '(none)'}.`,
    `Planned shots: ${task.plan.shotCount}.`,
    `Opening anchor: ${task.plan.opening}`,
    `Closing anchor: ${task.plan.closing}`,
    task.previousClosing ? `The previous scene ended on: ${task.previousClosing}` : 'This is the first scene.',
    storyScene ? `The story text of this scene:\n${storyScene.paragraphs.map((p) => p.text).join('\n')}` : '',
    feedback ? `The creator's feedback on the previous version of this scene, apply it: ${feedback}` : '',
  ]
    .filter(Boolean)
    .join('\n');

  let problems: string[] = [];
  let warnings: string[] = [];
  let last: PlanScene | null = null;
  let attempts = 0;
  for (; attempts < 2;) {
    attempts++;
    const issues = [...problems, ...warnings];
    const repair =
      last && issues.length
        ? `\n\nYour previous version failed these checks; fix every one:\n${issues.join('\n')}`
        : '';
    const res = await gateway.generateJson(
      'planner',
      { ...ctx, step: attempts === 1 ? 'write_scene' : 'repair_scene' },
      { system: SCENE_SYSTEM, messages: [{ role: 'user', content: `${prefix}\n\n${slice}${repair}` }] },
      SceneDraft,
      'scene_shots',
    );
    last = toPlanScene(task.sceneNo, task.plan, res.value);
    problems = validateScene(last, task.plan, input);
    // A rewrite from the creator's feedback may change the number of shots ("add close-ups for each cry").
    warnings = sceneStyleNotes(last, task.plan, input, { checkShotCount: !feedback });
    if (!problems.length && !warnings.length) break;
  }
  return { scene: last!, problems, warnings, attempts };
}

// ---------- Continuity ----------

const ContinuityOutput = z.object({
  issues: z
    .array(
      z.object({
        shotIds: z.array(z.string()).min(1).max(6),
        problem: NonEmpty.max(800),
        suggestion: NonEmpty.max(800),
      }),
    )
    .max(10),
});
export type ContinuityIssue = z.infer<typeof ContinuityOutput>['issues'][number];

const CONTINUITY_SYSTEM = `${RULES}

Check the whole shot plan for continuity breaks between consecutive shots and scenes: time of day and light, wardrobe, props, character positions and screen direction.
Report only real breaks a viewer would notice, with the shot IDs involved and a concrete fix. None is a fine answer. Never rewrite the plan.`;

function planForPrompt(scenes: PlanScene[]): string {
  return scenes
    .map((s) =>
      [
        `${s.sceneId} · ${s.title} · ${s.locationIds.join(', ')} · ${s.timeOfDay}`,
        ...s.shots.map(
          (sh) =>
            `${sh.shotId} ${sh.durationSec}s ${sh.framing}, ${sh.camera} | ${sh.characterIds.join(', ')} @ ${sh.locationId} | ${sh.whatWeSee} | ${sh.sound}`,
        ),
      ].join('\n'),
    )
    .join('\n\n');
}

/** Whole-plan continuity pass. It raises issues for the creator and never rewrites shots (KICKOFF.md section 4). */
export async function continuityCheck(
  gateway: ModelGateway,
  ctx: CallContext,
  input: BreakdownContext,
  scenes: PlanScene[],
): Promise<ContinuityIssue[]> {
  const ids = new Set(scenes.flatMap((s) => s.shots.map((sh) => sh.shotId)));
  const res = await gateway.generateJson(
    'extractor',
    { ...ctx, step: 'continuity_check' },
    {
      system: CONTINUITY_SYSTEM,
      messages: [{ role: 'user', content: `${breakdownPrefix(input)}\n\nShot plan:\n${planForPrompt(scenes)}` }],
    },
    ContinuityOutput,
    'continuity_check',
  );
  return res.value.issues
    .map((i) => ({ ...i, shotIds: i.shotIds.filter((id) => ids.has(id)) }))
    .filter((i) => i.shotIds.length > 0);
}

// ---------- Whole-plan gates ----------

export type GateResult = GateView;

export interface GateInput {
  scenes: Array<{ scene: PlanScene | null; problems: string[] }>;
  lines: DialogueLine[];
  characters: Character[];
  locations: Location[];
  shotMinSec: number;
  shotMaxSec: number;
  issuesDecided: boolean;
  fresh: boolean;
  locked: boolean;
}

/** The eight quality gates of KICKOFF.md section 9, computed in code for the plan as it stands. */
export function planGates(input: GateInput): GateResult[] {
  const shots: Shot[] = input.scenes.flatMap((s) => s.scene?.shots ?? []);
  const allProblems = input.scenes.flatMap((s) => s.problems);
  const chars = new Set(input.characters.map((c) => c.characterId));
  const locs = new Set(input.locations.map((l) => l.locationId));
  const used = shots.flatMap((s) => s.dialogue.flatMap((d) => d.lineIds));
  const ledger = input.lines.map((l) => l.lineId);
  const missing = ledger.filter((id) => used.filter((u) => u === id).length !== 1);
  const unknown = used.filter((id) => !ledger.includes(id));
  const badIds = shots.filter(
    (s) => !locs.has(s.locationId) || s.characterIds.some((c) => !chars.has(c) && !GROUP_IDS.has(c)),
  );
  const badLength = shots.filter((s) => s.durationSec < input.shotMinSec || s.durationSec > input.shotMaxSec);
  const vague = allProblems.filter((p) => p.includes('vague words'));
  const schemaOk = input.scenes.every((s) => s.scene && PlanScene.safeParse(s.scene).success);
  const flagged = input.scenes.flatMap((s, i) => (s.problems.length ? [`scene ${i + 1}: ${s.problems[0]}`] : []));
  const gate = (id: GateView['id'], label: string, passed: boolean, detail: string | null): GateResult => ({
    id,
    label,
    passed,
    detail: passed ? null : detail,
  });
  return [
    gate(
      'schema',
      'Every shot passes schema validation',
      schemaOk && flagged.length === 0,
      schemaOk ? flagged.slice(0, 3).join('; ') : 'some scenes are missing or malformed',
    ),
    gate(
      'dialogue',
      'Every dialogue line appears in exactly one shot',
      missing.length === 0 && unknown.length === 0,
      [
        missing.length ? `not exactly once: ${missing.join(', ')}` : '',
        unknown.length ? `unknown: ${unknown.join(', ')}` : '',
      ]
        .filter(Boolean)
        .join('; '),
    ),
    gate(
      'registry',
      'Every character and location exists in the registries',
      badIds.length === 0,
      `check ${badIds.map((s) => s.shotId).join(', ')}`,
    ),
    gate(
      'duration',
      `Every shot is ${input.shotMinSec}–${input.shotMaxSec} seconds`,
      badLength.length === 0,
      `check ${badLength.map((s) => s.shotId).join(', ')}`,
    ),
    gate('concrete', 'Every field holds a concrete value', vague.length === 0, vague.slice(0, 3).join('; ')),
    gate(
      'issues',
      'Every flagged issue has your decision',
      input.issuesDecided,
      'answer the open issues in the intent chat',
    ),
    gate(
      'fresh',
      'Built from the approved story and brief',
      input.fresh,
      'the story or brief changed; rebuild the plan',
    ),
    gate('approved', 'Approved by you, which locks it', input.locked, 'approve the plan to lock it'),
  ];
}

// ---------- Feedback routing ----------

const AffectedOutput = z.object({ sceneNos: z.array(z.number().int().min(1)).max(12) });

/** Which scenes a "reject with comment" touches, so only those are rewritten (KICKOFF.md: "only the affected parts"). */
export async function scenesForFeedback(
  gateway: ModelGateway,
  ctx: CallContext,
  scenes: Array<{ sceneNo: number; title: string; summary: string }>,
  comment: string,
): Promise<number[]> {
  const list = scenes.map((s) => `${s.sceneNo}. ${s.title}: ${s.summary}`).join('\n');
  const res = await gateway.generateJson(
    'extractor',
    { ...ctx, step: 'route_feedback' },
    {
      system:
        "List the scene numbers that the creator's feedback on a shot plan requires rewriting. If it applies to the whole film, list every scene.",
      messages: [{ role: 'user', content: `Scenes:\n${list}\n\nFeedback: ${comment}` }],
    },
    AffectedOutput,
    'feedback_scenes',
  );
  const valid = new Set(scenes.map((s) => s.sceneNo));
  const picked = [...new Set(res.value.sceneNos.filter((n) => valid.has(n)))];
  return picked.length ? picked : [...valid];
}
