import {
  FORMATS,
  IssueFlag,
  KnownFactSourceKind,
  NonEmpty,
  ParaId,
  Slug,
  type Character,
  type Location,
  type PlanEstimate,
} from '@gcu/shared';
import { z } from 'zod';
import { agentTask } from '../agents/loader.js';
import type { SlotDef } from '../conversation/engine.js';
import type { ModelGateway } from '../gateway/gateway.js';
import type { CallContext, ModelPricing } from '../gateway/types.js';
import type { StoryDoc } from '../story/agents.js';
import { countWords, findParagraph, storyForPrompt, storyPlainText } from '../story/text.js';

// Instructions live in packages/core/agents/intent-capture.md and the skills it names.

export const FORMAT_SLOT = 'format';

export interface IntentContext {
  story: StoryDoc;
  characters: Character[];
  locations: Location[];
  /** Voice-note transcripts and written notes, in upload order. */
  evidence: string[];
  /** The format the creator already chose, or null for "Let the interview decide". */
  format: string | null;
  language: string;
}

function registries(ctx: IntentContext): string {
  const chars = ctx.characters.map((c) => `- ${c.characterId}: ${c.name}, ${c.role}. Look: ${c.look}`).join('\n');
  const locs = ctx.locations.map((l) => `- ${l.locationId}: ${l.name}. ${l.description}`).join('\n');
  return `Characters:\n${chars || '(none)'}\n\nLocations:\n${locs || '(none)'}`;
}

function evidenceText(ctx: IntentContext): string {
  return ctx.evidence.length
    ? `The creator's notes (voice notes and written notes):\n${ctx.evidence.map((e) => `- ${e}`).join('\n')}`
    : 'The creator left no notes.';
}

// ---------- Intent derivation ----------

const DeriveOutput = z.object({
  knownFacts: z
    .array(z.object({ label: NonEmpty.max(120), value: NonEmpty.max(1000), source: KnownFactSourceKind }))
    .max(8),
  intentParagraphs: z.array(NonEmpty.max(3000)).min(1).max(3),
  slots: z
    .array(
      z.object({
        slotKey: Slug.max(40),
        label: NonEmpty.max(120),
        topic: NonEmpty.max(200),
        hint: NonEmpty.max(1000),
        sceneNos: z.array(z.number().int().min(1)).max(8),
        paraIds: z.array(ParaId).max(8),
        initialValue: z.string().max(1000).nullable(),
      }),
    )
    .max(10),
});

export interface DerivedIntent {
  knownFacts: Array<{ label: string; value: string; source: KnownFactSourceKind }>;
  intentParagraphs: string[];
  slots: SlotDef[];
}

export async function deriveIntent(
  gateway: ModelGateway,
  ctx: CallContext,
  input: IntentContext,
): Promise<DerivedIntent> {
  const content = [
    `Language: ${input.language}`,
    `Story:\n${storyForPrompt(input.story)}`,
    registries(input),
    evidenceText(input),
  ].join('\n\n');
  const res = await gateway.generateJson(
    'extractor',
    { ...ctx, step: 'derive_intent' },
    { system: agentTask('intent-capture', 'derive').system, messages: [{ role: 'user', content }] },
    DeriveOutput,
    'intent_derivation',
  );
  const known = new Set(input.story.scenes.flatMap((s) => s.paragraphs.map((p) => p.paraId)));
  const sceneCount = input.story.scenes.length;
  const slots: SlotDef[] = [formatSlot(input.format)];
  for (const s of res.value.slots) {
    if (s.slotKey === FORMAT_SLOT || slots.some((x) => x.slotKey === s.slotKey)) continue;
    slots.push({
      slotKey: s.slotKey,
      label: s.label,
      topic: s.topic,
      hint: s.hint,
      sceneNos: s.sceneNos.filter((n) => n <= sceneCount),
      paraIds: s.paraIds.filter((id) => known.has(id)),
      initialValue: s.initialValue?.trim() || null,
    });
  }
  return { knownFacts: res.value.knownFacts, intentParagraphs: res.value.intentParagraphs, slots };
}

/** The format is always a slot: answered up front when the creator picked one, otherwise asked first. */
export function formatSlot(format: string | null): SlotDef {
  return {
    slotKey: FORMAT_SLOT,
    label: 'Format',
    topic: 'the format',
    hint: `Where people will watch it; it sets the frame shape of every shot. Chip values must be one of: ${FORMATS.join(', ')}.`,
    paraIds: [],
    sceneNos: [],
    initialValue: format,
  };
}

/** Maps a free-text or chip answer to one of the supported formats, if it names one. */
export function matchFormat(value: string): (typeof FORMATS)[number] | null {
  const exact = FORMATS.find((f) => f === value.trim());
  if (exact) return exact;
  const v = value.toLowerCase();
  if (/9\s*:\s*16|vertical|phone|reel|short/.test(v)) return '9:16 · 30 fps';
  if (/2\.39|2\.4|scope|cinema|widescreen/.test(v)) return '2.39:1 · 24 fps';
  if (/1\s*:\s*1|square/.test(v)) return '1:1 · 24 fps';
  if (/16\s*:\s*9|youtube|tv|television|landscape/.test(v)) return '16:9 · 24 fps';
  return null;
}

// ---------- Issue scan ----------

const IssuesOutput = z.object({
  issues: z
    .array(
      z.object({
        kind: IssueFlag,
        topic: NonEmpty.max(200),
        label: NonEmpty.max(120),
        problem: NonEmpty.max(1500),
        quote: z.string().max(2000).nullable(),
        paraId: ParaId.nullable(),
        proposal: NonEmpty.max(1500),
      }),
    )
    .max(5),
});

export async function flagIssues(
  gateway: ModelGateway,
  ctx: CallContext,
  input: IntentContext,
  known: DerivedIntent['knownFacts'],
): Promise<SlotDef[]> {
  const facts = known.map((k) => `- ${k.label}: ${k.value}`).join('\n') || '(none)';
  const content = [
    `Language: ${input.language}`,
    `Story:\n${storyForPrompt(input.story)}`,
    registries(input),
    evidenceText(input),
    `Already decided:\n${facts}`,
  ].join('\n\n');
  const res = await gateway.generateJson(
    'interviewer',
    { ...ctx, step: 'flag_issues' },
    { system: agentTask('intent-capture', 'issues').system, messages: [{ role: 'user', content }] },
    IssuesOutput,
    'issue_scan',
  );
  const text = storyPlainText(input.story);
  return res.value.issues.map((issue, i) => {
    const para = issue.paraId ? findParagraph(input.story.scenes, issue.paraId) : null;
    // A quote that is not really in the story is dropped rather than shown as if it were.
    const quote = issue.quote && text.includes(issue.quote) ? issue.quote : null;
    return {
      slotKey: `issue_${i + 1}`,
      label: issue.label,
      topic: issue.topic,
      hint: issue.problem,
      paraIds: para ? [issue.paraId!] : [],
      sceneNos: para ? [para.sceneNo] : [],
      issue: { kind: issue.kind, quote, proposal: issue.proposal },
    };
  });
}

// ---------- Front-page intent ----------

const IntentSummaryOutput = z.object({ intentParagraphs: z.array(NonEmpty.max(3000)).min(2).max(4) });

export interface IntentSummaryInput {
  story: StoryDoc;
  knownFacts: DerivedIntent['knownFacts'];
  answers: Array<{ label: string; value: string }>;
  decisions: Array<{ label: string; value: string }>;
  notes: string[];
  language: string;
}

export async function writeIntentSummary(
  gateway: ModelGateway,
  ctx: CallContext,
  input: IntentSummaryInput,
): Promise<string[]> {
  const lines = (title: string, rows: Array<{ label: string; value: string }>) =>
    `${title}:\n${rows.map((r) => `- ${r.label}: ${r.value}`).join('\n') || '(none)'}`;
  const content = [
    `Language: ${input.language}`,
    `Story summary:\n${input.story.summary}`,
    lines('From their notes and story', input.knownFacts),
    lines('From the interview', input.answers),
    lines('Decisions on issues', input.decisions),
    input.notes.length ? `Other notes:\n${input.notes.map((n) => `- ${n}`).join('\n')}` : '',
  ]
    .filter(Boolean)
    .join('\n\n');
  const res = await gateway.generateJson(
    'extractor',
    { ...ctx, step: 'intent_summary' },
    { system: agentTask('intent-capture', 'summary').system, messages: [{ role: 'user', content }] },
    IntentSummaryOutput,
    'intent_summary',
  );
  return res.value.intentParagraphs;
}

// ---------- Plan estimate ----------

/** About this many words of story per shot in the reference plans (the sample: 542 words, 17 shots). */
const WORDS_PER_SHOT = 32;
const TOKENS_PER_WORD = 1.4;
/** Stable prefix sent with every scene call: instructions, schema, registries, intent. */
const PREFIX_TOKENS = 3_500;
const OUTPUT_TOKENS_PER_SHOT = 450;

export interface EstimateInput {
  story: StoryDoc;
  dialogueLines: number;
  shotMinSec: number;
  shotMaxSec: number;
  pricing: ModelPricing | null;
}

/**
 * What "Build the shot plan" will cost, before anything runs (KICKOFF.md: "with the estimated cost").
 * Counts the scene plan plus one call per scene, with room for one repair in five.
 */
export function estimatePlan(input: EstimateInput): PlanEstimate {
  const words = countWords(storyPlainText(input.story));
  const scenes = Math.max(1, input.story.scenes.length);
  const shots = Math.max(
    scenes * 2,
    Math.round(words / WORDS_PER_SHOT),
    input.dialogueLines > 0 ? Math.ceil(input.dialogueLines / 2) : 0,
  );
  const storyTokens = Math.round(words * TOKENS_PER_WORD);
  const planIn = PREFIX_TOKENS + storyTokens;
  const planOut = 400 + scenes * 250;
  const sceneIn = scenes * (PREFIX_TOKENS + storyTokens / scenes + 400);
  const sceneOut = shots * OUTPUT_TOKENS_PER_SHOT;
  const repair = 1.2;
  const inputTokens = (planIn + sceneIn) * repair;
  const outputTokens = (planOut + sceneOut) * repair;
  const p = input.pricing;
  const usd =
    p && p.inPerMTok !== null && p.outPerMTok !== null
      ? Math.round(((inputTokens * p.inPerMTok + outputTokens * p.outPerMTok) / 1_000_000) * 1000) / 1000
      : null;
  const avgSec = (input.shotMinSec + input.shotMaxSec) / 2;
  return {
    shots,
    runningTimeSec: Math.round(shots * avgSec),
    usd,
    // Scenes are written in parallel, so time grows with the longest scene, not the total.
    seconds: Math.round(20 + sceneOut / scenes / 60),
  };
}
