import { z } from 'zod';
import { NonEmpty, Slug } from './common.js';

/**
 * Track 03, the "Voice" step: cast a voice for every speaking character, perform every line in its directed emotion,
 * review each take (words by transcription, length against the shot, emotion and voice by an audio model), retake only
 * what is wrong, and approve every line in script order. Every take is a versioned row.
 */

/** How a character's voice is made: designed from a description, a preset voice, or the creator's own recording. */
export const VoiceMode = z.enum(['designed', 'preset', 'recorded']);
export type VoiceMode = z.infer<typeof VoiceMode>;

/** Google's prebuilt Gemini voices and the one-word style Google gives each. */
export const PRESET_VOICES = [
  { name: 'Achernar', style: 'Soft' },
  { name: 'Achird', style: 'Friendly' },
  { name: 'Algenib', style: 'Gravelly' },
  { name: 'Algieba', style: 'Smooth' },
  { name: 'Alnilam', style: 'Firm' },
  { name: 'Aoede', style: 'Breezy' },
  { name: 'Autonoe', style: 'Bright' },
  { name: 'Callirrhoe', style: 'Easy-going' },
  { name: 'Charon', style: 'Informative' },
  { name: 'Despina', style: 'Smooth' },
  { name: 'Enceladus', style: 'Breathy' },
  { name: 'Erinome', style: 'Clear' },
  { name: 'Fenrir', style: 'Excitable' },
  { name: 'Gacrux', style: 'Mature' },
  { name: 'Iapetus', style: 'Clear' },
  { name: 'Kore', style: 'Firm' },
  { name: 'Laomedeia', style: 'Upbeat' },
  { name: 'Leda', style: 'Youthful' },
  { name: 'Orus', style: 'Firm' },
  { name: 'Puck', style: 'Upbeat' },
  { name: 'Pulcherrima', style: 'Forward' },
  { name: 'Rasalgethi', style: 'Informative' },
  { name: 'Sadachbia', style: 'Lively' },
  { name: 'Sadaltager', style: 'Knowledgeable' },
  { name: 'Schedar', style: 'Even' },
  { name: 'Sulafat', style: 'Warm' },
  { name: 'Umbriel', style: 'Easy-going' },
  { name: 'Vindemiatrix', style: 'Gentle' },
  { name: 'Zephyr', style: 'Bright' },
  { name: 'Zubenelgenubi', style: 'Casual' },
] as const;
export const PresetVoiceName = z.enum(PRESET_VOICES.map((v) => v.name) as [string, ...string[]]);

export const TakeStatus = z.enum(['queued', 'generating', 'ready', 'approved', 'superseded', 'failed']);
export type TakeStatus = z.infer<typeof TakeStatus>;

/** The audio model's listening notes on one take, checked in code before it is stored. */
export const LineReview = z.object({
  /** The emotion it heard, in a few words ("bored, flat"). */
  emotionHeard: NonEmpty.max(200),
  matchesDirection: z.boolean(),
  voiceMatchesCharacter: z.boolean(),
  verdict: z.enum(['approve', 'check', 'retake']),
  note: NonEmpty.max(300),
});
export type LineReview = z.infer<typeof LineReview>;

export interface TakeView {
  id: string;
  kind: 'audition' | 'line';
  subject: string;
  version: number;
  take: number;
  status: TakeStatus;
  /** Presigned MP3, valid for 15 minutes. */
  url: string | null;
  durationSec: number | null;
  /** What the transcription heard. */
  transcript: string | null;
  /** Every word of the line, in order, as written (punctuation and case aside). */
  wordsExact: boolean | null;
  /** Shot length the line must fit, and whether it does (after fitting, when that was needed). */
  fitsShot: boolean | null;
  /** True when the take was sped up to fit its shot, without changing pitch. */
  fitted: boolean;
  review: LineReview | null;
  /** The direction the voice was given. */
  direction: string;
  comment: string | null;
  /** The take the review picked for this round. */
  chosen: boolean;
  costUsd: number;
  error: string | null;
  createdAt: string;
  approvedAt: string | null;
}

export type CastStatus = 'not_started' | 'preparing' | 'ready' | 'approved' | 'failed';

export interface CastView {
  characterId: string;
  name: string;
  /** From the plan: role and "personality and voice". */
  description: string;
  mode: VoiceMode;
  /** Preset voice name, or null for a designed or recorded voice. */
  preset: string | null;
  /** The written description a designed voice is made from. */
  designPrompt: string;
  status: CastStatus;
  audition: TakeView | null;
  /** The line used for the audition. */
  auditionLine: string;
  lineCount: number;
  error: string | null;
  approvedAt: string | null;
}

export type LineStatus = 'not_started' | 'performing' | 'ready' | 'approved' | 'failed';

export interface LineView {
  /** S03_SH03_L01: shot ID plus the line's place in that shot. */
  lineKey: string;
  shotId: string;
  sceneId: string;
  order: number;
  speakerId: string;
  speakerName: string;
  /** Exact words from the approved story. */
  text: string;
  delivery: string;
  emotion: string;
  shotSec: number;
  status: LineStatus;
  /** The chosen take of the newest round. */
  current: TakeView | null;
  /** Every take of the newest round. */
  takes: TakeView[];
}

export interface VoiceCost {
  totalUsd: number;
  approvedLines: number;
  perApprovedLine: number | null;
  unpriced: boolean;
}

export type VoicePhase = 'not_started' | 'casting' | 'lines' | 'done';

export interface VoiceView {
  planVersion: number;
  phase: VoicePhase;
  cast: CastView[];
  lines: LineView[];
  presets: ReadonlyArray<{ name: string; style: string }>;
  cost: VoiceCost;
  estimates: { cast: number | null; lines: number | null };
  canStartLines: boolean;
  blockedBy: string | null;
}

export const VoiceCastRequest = z.discriminatedUnion('mode', [
  z.object({ mode: z.literal('designed'), designPrompt: NonEmpty.max(800) }).strict(),
  z.object({ mode: z.literal('preset'), preset: PresetVoiceName }).strict(),
]);
export type VoiceCastRequest = z.infer<typeof VoiceCastRequest>;

export const VoiceDecisionRequest = z.discriminatedUnion('decision', [
  z.object({ decision: z.literal('approve') }).strict(),
  z.object({ decision: z.literal('reject'), comment: NonEmpty.max(500) }).strict(),
]);
export type VoiceDecisionRequest = z.infer<typeof VoiceDecisionRequest>;

export const VoiceLinesRequest = z
  .object({
    lineKeys: z
      .array(z.string().regex(/^S\d{2}_SH\d{2}_L\d{2}$/))
      .min(1)
      .max(500)
      .optional(),
  })
  .strict();
export type VoiceLinesRequest = z.infer<typeof VoiceLinesRequest>;

export const VOICE_UPLOAD_TYPES = [
  'audio/wav',
  'audio/x-wav',
  'audio/mpeg',
  'audio/mp4',
  'audio/webm',
  'audio/ogg',
] as const;
export const VOICE_UPLOAD_MAX_BYTES = 20 * 1024 * 1024;

/** The creator's own recording (and their spoken consent), to replicate a real voice they may use. */
export const VoiceUploadRequest = z
  .object({
    characterId: Slug,
    part: z.enum(['source', 'consent']),
    contentType: z.enum(VOICE_UPLOAD_TYPES),
    sizeBytes: z.number().int().min(1).max(VOICE_UPLOAD_MAX_BYTES),
  })
  .strict();
export type VoiceUploadRequest = z.infer<typeof VoiceUploadRequest>;

export const VoiceRecordedRequest = z
  .object({
    characterId: Slug,
    sourceToken: NonEmpty.max(2000),
    consentToken: NonEmpty.max(2000),
    /** The creator confirms the voice is theirs, or used with the speaker's permission. */
    permission: z.literal(true),
  })
  .strict();
export type VoiceRecordedRequest = z.infer<typeof VoiceRecordedRequest>;

export interface VoiceUploadTicket {
  token: string;
  url: string;
  headers: Record<string, string>;
  expiresAt: string;
}

export interface VoiceExportView {
  fileName: string;
  url: string;
  expiresAt: string;
  files: number;
}
