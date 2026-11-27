import {
  Character,
  GROUP_IDS,
  Location,
  ModelTurnOutput,
  NonEmpty,
  ParaId,
  Slug,
  type DialogueLine,
  type StorySceneView,
} from '@gcu/shared';
import { z } from 'zod';
import { checkTurn, fallbackTurn, type SlotDef, type SlotRecord } from '../conversation/engine.js';
import { GatewayError } from '../gateway/errors.js';
import type { ModelGateway } from '../gateway/gateway.js';
import type { CallContext } from '../gateway/types.js';
import { findParagraph, storyForPrompt, withParaIds } from './text.js';

/** Bumped whenever a prompt below changes, and stored with the usage it produced. */
export const PROMPT_VERSION = 'story@1';

export interface StoryDoc {
  title: string;
  logline: string;
  scenes: StorySceneView[];
  summary: string;
}

const SHARED_RULES = `You work inside Shot Planner, a tool that turns a creator's story into a shot-by-shot plan for an animated or live-action short film.
- Write in the requested language, in plain, warm, concrete prose for a general audience.
- Keep the creator in charge: suggest, never lecture. Questions are short and answerable in one tap.
- Never invent facts about the creator. Use only what the story, the idea and their answers say.`;

// ---------- Draft ----------

const DraftOutput = z.object({
  title: NonEmpty.max(120),
  logline: NonEmpty.max(300),
  summary: NonEmpty.max(1500),
  scenes: z
    .array(z.object({ title: NonEmpty.max(80), paragraphs: z.array(NonEmpty).min(1).max(14) }))
    .min(1)
    .max(8),
  slots: z
    .array(
      z.object({
        slotKey: Slug.max(40),
        topic: NonEmpty.max(40),
        hint: NonEmpty.max(200),
        sceneNo: z.number().int().min(1),
        paragraphNos: z.array(z.number().int().min(1)).max(6),
      }),
    )
    .max(8),
});

const DRAFT_SYSTEM = `${SHARED_RULES}

You are the story partner. From the creator's idea (and any notes about how it should feel), write a first draft of a short film story, then list the open decisions worth asking the creator about.

Story rules:
- 2 to 4 scenes, each with a short title and 3 to 8 paragraphs. One to three minutes of screen time in total.
- Show, don't tell: concrete places, actions, sounds and light that a director can film. Put spoken lines in curly double quotes “like this”, with the speaker named nearby.
- Name every character and place the first time it appears, and keep names consistent.
- Follow the creator's notes about tone, look and ending exactly where they give them.

Decision rules ("slots"):
- 3 to 6 slots, ordered by how much they change the film: e.g. the protagonist's name and age, the tone of key beats, a repeated line or motif, the ending, the stakes.
- Only list decisions the creator has not already made in their idea or notes.
- slotKey: lowercase words joined by underscores. topic: a short noun phrase used in sentences like "covered by your edit: <topic>" (e.g. "the ending"). hint: one sentence on why it matters for the film.
- sceneNo and paragraphNos (1-based within that scene) point at the paragraphs the decision would change.

summary: 80 to 150 words covering the plot, the characters and the tone, for use in later prompts instead of the whole story.`;

export interface DraftInput {
  idea: string;
  evidence: string[];
  language: string;
}

export interface DraftResult {
  story: StoryDoc;
  slots: SlotDef[];
}

export async function draftStory(gateway: ModelGateway, ctx: CallContext, input: DraftInput): Promise<DraftResult> {
  const notes = input.evidence.length
    ? `\n\nThe creator's notes about how it should feel (voice notes and written notes):\n${input.evidence.map((e) => `- ${e}`).join('\n')}`
    : '';
  const res = await gateway.generateJson(
    'story_partner',
    { ...ctx, step: 'story_draft' },
    {
      system: DRAFT_SYSTEM,
      messages: [{ role: 'user', content: `Language: ${input.language}\n\nThe idea:\n${input.idea}${notes}` }],
    },
    DraftOutput,
    'story_draft',
  );
  const out = res.value;
  const scenes = withParaIds(out.scenes);
  const slots: SlotDef[] = [];
  for (const s of out.slots) {
    if (slots.some((x) => x.slotKey === s.slotKey)) continue;
    const scene = scenes.find((sc) => sc.sceneNo === s.sceneNo);
    const paraIds = s.paragraphNos
      .map((n) => scene?.paragraphs[n - 1]?.paraId)
      .filter((id): id is string => id !== undefined);
    slots.push({ slotKey: s.slotKey, topic: s.topic, hint: s.hint, paraIds, sceneNos: scene ? [scene.sceneNo] : [] });
  }
  return { story: { title: out.title, logline: out.logline, scenes, summary: out.summary }, slots };
}

// ---------- Next question ----------

const STORY_TURN_SYSTEM = `${SHARED_RULES}

You are the story partner in a short chat that improves a drafted story one decision at a time. Choose the single most useful open decision and ask about it.

Rules:
- Pick slotKey from the open decisions listed. Never ask about anything already answered or covered.
- question: one or two short sentences, naming characters as the story does. why: one sentence on how it changes the film.
- chips: 2 or 3 answers the creator can tap, each label at most 25 characters. Mark exactly one as suggested: the one that best fits what they have chosen so far.
  Each chip's value is the concrete change to make to the story, written as an instruction (e.g. "Name the boy Theo and make him ten"). A chip that keeps the story as it is has the value "keep".
- If an earlier answer makes a decision riskier (e.g. a darker beat after a playful tone), say so briefly in why and suggest the consistent option.
- proposal and flag are null in the story chat.
- irrelevant: open decisions that the creator's answers have made pointless; usually empty.
- done is true only when no open decision would noticeably change the film; still fill the other fields for the best remaining decision.`;

const INTENT_TURN_SYSTEM = `${SHARED_RULES}

You are the interviewer: a director's assistant asking how the film should look, sound and feel. Choose the single most useful open decision and ask about it.

Rules:
- Pick slotKey from the open decisions listed. Never ask about anything already answered.
- question: one or two short sentences. why: one sentence on what it changes in the shots.
- chips: 2 or 3 answers, each label at most 25 characters, exactly one suggested (the one most consistent with earlier answers). value: the answer as a full phrase.
- For an issue decision (its hint says "issue"), set flag to its kind, put your suggested fix in proposal, and offer the chips "Use that" (value "@proposal", suggested) and "Keep it as written".
- Otherwise proposal and flag are null. Never drop an issue; the creator decides every one.
- Suggested fixes may depend on earlier answers: adjust proposal to fit them.
- irrelevant: open non-issue decisions that earlier answers have made pointless (e.g. phone framing after a wide cinema format).
- For the "format" decision, every chip value must be exactly one of: 16:9 · 24 fps, 2.39:1 · 24 fps, 9:16 · 30 fps, 1:1 · 24 fps.
- done is true only when no open decision would noticeably change the shots.`;

export interface TurnInput {
  flow: 'story' | 'intent';
  summary: string;
  slots: readonly SlotRecord[];
  lastAnswer: { topic: string; text: string } | null;
  chipsPerQuestion: number;
  questionsAllowed: number;
  language: string;
}

export interface TurnResult {
  turn: ModelTurnOutput;
  /** True when the model's turn failed its checks twice and the template question was used. */
  fallback: boolean;
}

function slotLines(slots: readonly SlotRecord[]): { open: string; known: string } {
  const open = slots
    .filter((s) => s.status === 'open')
    .map((s) => {
      const where = s.paraIds.length
        ? ` (paragraphs ${s.paraIds.join(', ')})`
        : s.sceneNos.length
          ? ` (scene ${s.sceneNos.join(', ')})`
          : '';
      const issue = s.issue
        ? ` [issue, ${s.issue.kind}${s.issue.quote ? `; the story says “${s.issue.quote}”` : ''}; suggested fix: ${s.issue.proposal}]`
        : '';
      return `- ${s.slotKey}: ${s.topic}. ${s.hint}${where}${issue}`;
    })
    .join('\n');
  const known = slots
    .filter((s) => s.status !== 'open')
    .map((s) =>
      s.status === 'answered' ? `- ${s.topic}: ${s.value ?? ''}` : `- ${s.topic}: ${s.status.replace(/_/g, ' ')}`,
    )
    .join('\n');
  return { open: open || '(none)', known: known || '(none yet)' };
}

/** One chat question from the model, checked in code; retried once, then a template question (KICKOFF.md section 4). */
export async function nextTurn(gateway: ModelGateway, ctx: CallContext, input: TurnInput): Promise<TurnResult> {
  const { open, known } = slotLines(input.slots);
  const system = input.flow === 'story' ? STORY_TURN_SYSTEM : INTENT_TURN_SYSTEM;
  const role = input.flow === 'story' ? 'story_partner' : 'interviewer';
  const base = [
    `Language: ${input.language}`,
    `Chips per question: at most ${input.chipsPerQuestion}. Questions still allowed: ${input.questionsAllowed}.`,
    `Story summary:\n${input.summary}`,
    `Already decided:\n${known}`,
    `Open decisions:\n${open}`,
    input.lastAnswer
      ? `The creator's last answer (${input.lastAnswer.topic}): ${input.lastAnswer.text}`
      : 'This is the first question.',
  ].join('\n\n');

  let problems: string[] = [];
  for (let attempt = 0; attempt < 2; attempt++) {
    const content = problems.length
      ? `${base}\n\nYour previous turn was rejected: ${problems.join('; ')}. Fix it.`
      : base;
    try {
      const res = await gateway.generateJson(
        role,
        { ...ctx, step: `${input.flow}_turn` },
        { system, messages: [{ role: 'user', content }] },
        ModelTurnOutput,
        'chat_turn',
        // This loop repairs bad turns itself, with the reasons; the gateway must not retry blindly as well.
        { invalidOutputRetries: 0 },
      );
      problems = checkTurn(res.value, input.slots, input.chipsPerQuestion);
      if (problems.length === 0) return { turn: res.value, fallback: false };
    } catch (e) {
      if (!(e instanceof GatewayError) || e.kind !== 'invalid_output') throw e;
      problems = [e.message];
    }
  }
  const slot = input.slots.find((s) => s.status === 'open');
  if (!slot) throw new GatewayError('invalid_output', 'no open slot left for a fallback question');
  return { turn: fallbackTurn(slot), fallback: true };
}

// ---------- Apply an answer or a change request to the story ----------

const ApplyOutput = z.object({
  changes: z.array(z.object({ paraId: ParaId, text: NonEmpty })).max(30),
  summary: NonEmpty.max(1500),
});

const APPLY_SYSTEM = `${SHARED_RULES}

You are the story editor. Apply the creator's decision to the story with the smallest change that fully carries it out.

Rules:
- Return only the paragraphs that change, each with its existing paraId and its complete new text. Keep every other word as it is.
- Keep names, tense, voice and spoken lines consistent across the whole story (a new name must be changed everywhere it appears).
- Do not add new characters or places unless the decision asks for them. Keep spoken lines in curly double quotes.
- If the decision means "keep it as written", return no changes.
- summary: the updated running summary (80 to 150 words) of the whole story after the change.`;

export interface ApplyInput {
  story: StoryDoc;
  decision: string;
  topic: string | null;
  targetParaIds: string[];
  language: string;
}

export interface ApplyResult {
  scenes: StorySceneView[];
  summary: string;
  changedParaIds: string[];
}

export async function applyToStory(gateway: ModelGateway, ctx: CallContext, input: ApplyInput): Promise<ApplyResult> {
  const content = [
    `Language: ${input.language}`,
    `Story:\n${storyForPrompt(input.story)}`,
    `Current summary:\n${input.story.summary}`,
    `Decision${input.topic ? ` about ${input.topic}` : ''}: ${input.decision}`,
    input.targetParaIds.length ? `Most likely paragraphs to change: ${input.targetParaIds.join(', ')}` : '',
  ]
    .filter(Boolean)
    .join('\n\n');
  const res = await gateway.generateJson(
    'story_editor',
    { ...ctx, step: 'story_apply' },
    { system: APPLY_SYSTEM, messages: [{ role: 'user', content }] },
    ApplyOutput,
    'story_change',
  );
  const byId = new Map(res.value.changes.map((c) => [c.paraId, c.text.trim()]));
  const changed: string[] = [];
  const scenes = input.story.scenes.map((s) => ({
    ...s,
    paragraphs: s.paragraphs.map((p) => {
      const text = byId.get(p.paraId);
      if (text === undefined || text === p.text) return p;
      changed.push(p.paraId);
      return { paraId: p.paraId, text };
    }),
  }));
  return { scenes, summary: res.value.summary, changedParaIds: changed };
}

// ---------- Inline edit ----------

const EditOutput = z.object({
  text: NonEmpty.max(6000),
  answers: z.array(z.object({ slotKey: Slug, value: NonEmpty.max(300) })).max(6),
});

const EDIT_SYSTEM = `${SHARED_RULES}

You are the story editor making one inline edit the creator asked for.

Rules:
- If a selection is given, return only the replacement for the selected words: a phrase of similar length that fits the sentence around it, never a whole new sentence spliced in.
- Otherwise return the complete rewritten paragraph.
- Change only what the instruction needs. Keep names, tense and voice. Do not add new characters or places unless the instruction asks for them.
- answers: open decisions (from the list given) that this instruction clearly settles, with the value it implies. Usually empty.`;

export interface EditInput {
  story: StoryDoc;
  paraId: string;
  /** The text being edited: the paragraph, or a previous proposal when refining. */
  baseText: string;
  selection: { start: number; end: number; text: string } | null;
  instruction: string;
  attempt: number;
  earlierVariants: string[];
  openSlots: readonly SlotRecord[];
  language: string;
}

export interface EditResult {
  proposedText: string;
  answers: Array<{ slotKey: string; value: string }>;
}

export async function proposeEdit(gateway: ModelGateway, ctx: CallContext, input: EditInput): Promise<EditResult> {
  const where = findParagraph(input.story.scenes, input.paraId);
  if (!where) throw new GatewayError('bad_request', 'that paragraph is not in this story version');
  const scene = input.story.scenes.find((s) => s.sceneNo === where.sceneNo)!;
  const before = scene.paragraphs[where.index - 1]?.text ?? '(start of scene)';
  const after = scene.paragraphs[where.index + 1]?.text ?? '(end of scene)';
  const open = input.openSlots.map((s) => `- ${s.slotKey}: ${s.topic}`).join('\n') || '(none)';
  const content = [
    `Language: ${input.language}`,
    `Story summary:\n${input.story.summary}`,
    `Scene ${scene.sceneNo} · ${scene.title}`,
    `Paragraph before:\n${before}`,
    `Paragraph to edit:\n${input.baseText}`,
    `Paragraph after:\n${after}`,
    input.selection ? `Selected words to replace: “${input.selection.text}”` : 'Rewrite the whole paragraph.',
    `Instruction: ${input.instruction}`,
    input.attempt > 0 && input.earlierVariants.length
      ? `This is attempt ${input.attempt + 1}. Write a clearly different variant from these earlier ones:\n${input.earlierVariants.map((v) => `- ${v}`).join('\n')}`
      : '',
    `Open decisions:\n${open}`,
  ]
    .filter(Boolean)
    .join('\n\n');
  const res = await gateway.generateJson(
    'story_editor',
    { ...ctx, step: 'story_edit' },
    { system: EDIT_SYSTEM, messages: [{ role: 'user', content }] },
    EditOutput,
    'story_edit',
  );
  const replacement = res.value.text.trim();
  const proposedText = input.selection
    ? input.baseText.slice(0, input.selection.start) + replacement + input.baseText.slice(input.selection.end)
    : replacement;
  return { proposedText, answers: res.value.answers };
}

// ---------- Extraction ----------

const ExtractOutput = z.object({
  logline: NonEmpty.max(300),
  summary: NonEmpty.max(1500),
  characters: z.array(Character).min(1).max(30),
  locations: z.array(Location).min(1).max(30),
  lines: z.array(z.object({ speakerId: Slug, paraId: ParaId, text: NonEmpty })).max(400),
});

const EXTRACT_SYSTEM = `${SHARED_RULES}

You are the extractor. Read the approved story and return its registries and every spoken line.

Rules:
- characters: everyone who appears or speaks. characterId is a lowercase slug of the name (e.g. "theo", "ben-the-blacksmith" only if needed to disambiguate). look: age, build, hair, clothing and any signature item, concrete enough to draw. personalityAndVoice: temperament and how they speak.
- locations: every place a scene happens. locationId is a lowercase slug. description: what a camera would see (terrain, buildings, light).
- lines: every piece of spoken dialogue, in story order. text is copied character for character from the story, without the quotation marks: the exact words between the quotes, including punctuation inside them. When a dialogue tag splits one utterance, return the two parts as two lines. speakerId is a characterId, or "villagers" / "crowd" for a group. paraId is the paragraph the line is in.
- logline: one sentence (at most 35 words) for the front page of the shot plan.
- summary: 80 to 150 words covering the plot, the characters and the tone, used in later prompts instead of the whole story.`;

export interface ExtractionResult {
  logline: string;
  summary: string;
  characters: Character[];
  locations: Location[];
  lines: Array<DialogueLine & { paraId: string }>;
}

/** Checks the ledger deterministically: each line must be an exact span of its paragraph, said by a known speaker. */
export function verifyLedger(
  scenes: StorySceneView[],
  out: z.infer<typeof ExtractOutput>,
): { problems: string[]; lines: Array<DialogueLine & { paraId: string }> } {
  const problems: string[] = [];
  const speakers = new Set(out.characters.map((c) => c.characterId));
  const order = new Map<string, number>();
  scenes.flatMap((s) => s.paragraphs).forEach((p, i) => order.set(p.paraId, i));
  const positioned: Array<{ speakerId: string; paraId: string; text: string; pos: number; para: number }> = [];
  for (const [i, line] of out.lines.entries()) {
    const para = findParagraph(scenes, line.paraId);
    if (!para) {
      problems.push(`line ${i + 1}: paragraph ${line.paraId} does not exist`);
      continue;
    }
    const text = line.text.trim();
    const pos = para.text.indexOf(text);
    if (pos < 0)
      problems.push(`line ${i + 1}: “${text.slice(0, 60)}” is not an exact span of paragraph ${line.paraId}`);
    if (!speakers.has(line.speakerId) && !GROUP_IDS.has(line.speakerId)) {
      problems.push(`line ${i + 1}: speaker "${line.speakerId}" is not in the character registry`);
    }
    positioned.push({ speakerId: line.speakerId, paraId: line.paraId, text, pos, para: order.get(line.paraId) ?? 0 });
  }
  const sorted = positioned.sort((a, b) => a.para - b.para || a.pos - b.pos);
  const lines = sorted.map((l, i) => ({
    lineId: `L${String(i + 1).padStart(2, '0')}`,
    speakerId: l.speakerId,
    paraId: l.paraId,
    text: l.text,
  }));
  return { problems, lines };
}

/** Registries plus the verified dialogue ledger. One call, retried once with the problems; then a person decides. */
export async function extractStory(
  gateway: ModelGateway,
  ctx: CallContext,
  story: StoryDoc,
  language: string,
): Promise<ExtractionResult> {
  const base = `Language: ${language}\n\nStory:\n${storyForPrompt(story)}`;
  let problems: string[] = [];
  for (let attempt = 0; attempt < 2; attempt++) {
    const content = problems.length
      ? `${base}\n\nYour previous answer had these problems; fix them:\n${problems.slice(0, 20).join('\n')}`
      : base;
    const res = await gateway.generateJson(
      'extractor',
      { ...ctx, step: 'extract_story' },
      { system: EXTRACT_SYSTEM, messages: [{ role: 'user', content }] },
      ExtractOutput,
      'story_extraction',
    );
    const checked = verifyLedger(story.scenes, res.value);
    problems = checked.problems;
    if (problems.length === 0) {
      return {
        logline: res.value.logline,
        summary: res.value.summary,
        characters: res.value.characters,
        locations: res.value.locations,
        lines: checked.lines,
      };
    }
  }
  throw new GatewayError('invalid_output', `the dialogue ledger failed its checks: ${problems.slice(0, 3).join('; ')}`);
}

// ---------- Running summary ----------

const SummaryOutput = z.object({ summary: NonEmpty.max(1500) });

const SUMMARY_SYSTEM = `${SHARED_RULES}

You keep the running summary of a story up to date after the creator edits it. Write 80 to 150 words covering the plot,
the characters and the tone, as the story now reads. Plain prose, no headings.`;

/** Refreshes the running summary after an inline edit, so later chat turns see the change (extractor role, light). */
export async function summarizeStory(
  gateway: ModelGateway,
  ctx: CallContext,
  story: StoryDoc,
  language: string,
): Promise<string> {
  const res = await gateway.generateJson(
    'extractor',
    { ...ctx, step: 'story_summary' },
    {
      system: SUMMARY_SYSTEM,
      messages: [{ role: 'user', content: `Language: ${language}\n\nStory:\n${storyForPrompt(story)}` }],
    },
    SummaryOutput,
    'story_summary',
  );
  return res.value.summary;
}
