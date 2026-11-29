import { LineReview, PRESET_VOICES, type Character } from '@gcu/shared';
import { z } from 'zod';
import { agentTask } from '../agents/loader.js';
import type { GatewayResult, ModelGateway } from '../gateway/gateway.js';
import type { CallContext, ImageInput } from '../gateway/types.js';

/**
 * Track 03 in code: casting from the plan, the direction each line is spoken with, the exact-words check, and the
 * audio review of a take. The voice-director agent holds the instructions; words are always compared in code.
 */

// ---------------------------------------------------------------- exact words

/** Lower case, curly quotes and dashes unified, punctuation dropped, numbers and words kept in order. */
export function normaliseWords(text: string): string[] {
  return text
    .toLowerCase()
    .replace(/[‘’ʼ]/g, "'")
    .replace(/[“”]/g, '"')
    .replace(/[–—-]/g, ' ')
    .replace(/[^\p{L}\p{N}'\s]/gu, ' ')
    .replace(/'(?!\p{L})|(?<!\p{L})'/gu, ' ')
    .split(/\s+/)
    .filter(Boolean);
}

/** True when the transcript has exactly the line's words in the same order (punctuation and case aside). */
export function sameWords(line: string, transcript: string): boolean {
  const a = normaliseWords(line);
  const b = normaliseWords(transcript);
  return a.length === b.length && a.every((w, i) => w === b[i]);
}

// ---------------------------------------------------------------- direction

export interface DirectionInput {
  /** Persistent voice traits from casting, e.g. "a ten-year-old boy's voice: light, quick and cheeky". */
  voiceNotes: string;
  /** The plan's delivery note for this line ("fake panic, over-acted, loud"). */
  delivery: string;
  /** The shot's emotion ("Playful, pretending"). */
  emotion: string;
  /** Seconds the line must fit in. */
  shotSec: number;
  /** The creator's retake note, applied on top. */
  comment: string | null;
}

/**
 * The style a line is spoken in. The words themselves are never changed; this only says how. Exclamation marks are
 * not left to do the acting: intensity and pace are spelled out.
 */
export function lineDirection(d: DirectionInput): string {
  const parts = [
    d.voiceNotes,
    `Delivery: ${d.delivery}`,
    `Feeling: ${d.emotion}`,
    `Keep it within ${Math.max(1, Math.floor(d.shotSec))} seconds, natural pace`,
    ...(d.comment ? [`Director's note for this take: ${d.comment}`] : []),
  ];
  return parts
    .map((p) => p.trim().replace(/[.\s]+$/, ''))
    .filter(Boolean)
    .join('. ')
    .slice(0, 600);
}

// ---------------------------------------------------------------- casting

export const CastPick = z.object({
  picks: z
    .array(
      z.object({
        characterId: z.string().min(1),
        preset: z.enum(PRESET_VOICES.map((v) => v.name) as [string, ...string[]]),
        voiceNotes: z.string().min(1).max(200),
        reason: z.string().min(1).max(300),
      }),
    )
    .min(1),
});
export type CastPick = z.infer<typeof CastPick>;

export interface CastInput {
  characters: Array<Character & { lines: string[] }>;
  /** Presets the creator rejected for a character, and the comment that came with it. */
  rejected?: Record<string, { presets: string[]; comment: string | null }>;
}

/** Picks a preset voice and keep-in-every-line notes for each speaking character, all different. */
export async function castVoices(
  gateway: ModelGateway,
  ctx: CallContext,
  input: CastInput,
): Promise<GatewayResult<CastPick>> {
  const t = agentTask('voice-director', 'cast');
  const presets = PRESET_VOICES.map((v) => `${v.name} (${v.style})`).join(', ');
  const chars = input.characters
    .map((c) => {
      const r = input.rejected?.[c.characterId];
      return [
        `${c.characterId}: ${c.name}, ${c.role}. Look: ${c.look}. Personality and voice: ${c.personalityAndVoice}.`,
        `  Lines: ${c.lines.slice(0, 6).join(' | ')}`,
        ...(r?.presets.length ? [`  Rejected voices (never give these back): ${r.presets.join(', ')}.`] : []),
        ...(r?.comment ? [`  The creator asked: ${r.comment}`] : []),
      ].join('\n');
    })
    .join('\n');
  const res = await gateway.generateJson(
    'audio_reviewer',
    ctx,
    {
      system: t.system,
      messages: [{ role: 'user', content: `Preset voices: ${presets}\n\nSpeaking characters:\n${chars}` }],
    },
    CastPick,
    'voice_cast',
  );
  return { ...res, promptVersion: t.version };
}

// ---------------------------------------------------------------- review

export interface TakeReviewInput {
  line: string;
  direction: string;
  character: string;
  take: ImageInput;
  audition: ImageInput | null;
}

export async function reviewTake(
  gateway: ModelGateway,
  ctx: CallContext,
  input: TakeReviewInput,
): Promise<GatewayResult<LineReview>> {
  const t = agentTask('voice-director', 'review');
  const res = await gateway.generateJson(
    'audio_reviewer',
    ctx,
    {
      system: t.system,
      messages: [
        {
          role: 'user',
          content: `Character: ${input.character}\nLine: “${input.line}”\nDirection: ${input.direction}\n\nListen to the take and judge it.`,
          audio: [...(input.audition ? [input.audition] : []), input.take],
        },
      ],
    },
    LineReview,
    'line_review',
  );
  return { ...res, promptVersion: t.version };
}
