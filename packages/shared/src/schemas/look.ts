import { z } from 'zod';
import { NonEmpty, SceneId, ShotId, Slug } from './common.js';

/**
 * Track 02, the "Look" step: a library of character and location references, one storyboard per scene, and one
 * final image per shot. Every image is a versioned row; a fix with a comment creates the next version of that one
 * image and nothing else.
 */

export const LookKind = z.enum(['character', 'location', 'panel', 'board', 'keyframe']);
export type LookKind = z.infer<typeof LookKind>;

/** queued → generating → ready (waiting for the creator) → approved, or superseded by a newer version; failed after its retries. */
export const LookStatus = z.enum(['queued', 'generating', 'ready', 'approved', 'superseded', 'failed']);
export type LookStatus = z.infer<typeof LookStatus>;

/** Draft is for cheap reviews (storyboard panels by default); final is for references and shot images. */
export const LookQuality = z.enum(['draft', 'final']);
export type LookQuality = z.infer<typeof LookQuality>;

export const PanelVerdict = z.enum(['approve', 'check', 'fix']);
export type PanelVerdict = z.infer<typeof PanelVerdict>;

/** The vision review of one panel, in the sample's terms (APPROVE, APPROVE + CHECK, FIX). */
export const PanelReview = z.object({
  shotId: ShotId,
  verdict: PanelVerdict,
  note: NonEmpty.max(400),
});
export type PanelReview = z.infer<typeof PanelReview>;

/** What the reviewer returns for one board. Validated in code before it is stored. */
export const BoardReview = z.object({
  panels: z.array(PanelReview).min(1),
  /** Notes across the whole board: consistency of faces and clothes, lighting, captions. */
  across: z.array(NonEmpty.max(300)).max(5),
  /** One sentence, e.g. "Board approved. One note carried into the final image for S03_SH06." */
  result: NonEmpty.max(300),
});
export type BoardReview = z.infer<typeof BoardReview>;

export const ImageSource = z.enum(['generated', 'uploaded']);

export interface LookImageView {
  id: string;
  kind: LookKind;
  /** characterId, locationId, shotId or sceneId. */
  subject: string;
  version: number;
  status: LookStatus;
  source: z.infer<typeof ImageSource>;
  quality: LookQuality;
  /** Presigned link to the image, valid for 15 minutes; null until the image exists. */
  url: string | null;
  width: number | null;
  height: number | null;
  /** The creator's one-line comment that produced this version. */
  comment: string | null;
  /** The vision review's verdict on a panel, or the board's own review. */
  review: PanelReview | BoardReview | null;
  error: string | null;
  costUsd: number;
  modelId: string | null;
  createdAt: string;
  approvedAt: string | null;
}

export interface LibraryItemView {
  kind: 'character' | 'location';
  subject: string;
  name: string;
  description: string;
  current: LookImageView | null;
  /** Every version, newest first, for comparing. */
  history: LookImageView[];
}

export interface PanelView {
  shotId: string;
  order: number;
  caption: { framing: string; action: string; dialogue: string | null };
  current: LookImageView | null;
}

export type BoardStatus = 'locked' | 'not_started' | 'drawing' | 'reviewing' | 'ready' | 'approved' | 'failed';

export interface BoardView {
  sceneId: string;
  title: string;
  timeOfDay: string;
  status: BoardStatus;
  /** Why the board cannot start yet, e.g. "Approve Scene 1 first". */
  blockedBy: string | null;
  board: LookImageView | null;
  panels: PanelView[];
}

export interface KeyframeView {
  shotId: string;
  sceneId: string;
  order: number;
  caption: { framing: string; action: string; dialogue: string | null };
  /** The panel the final image is drawn from. */
  panel: LookImageView | null;
  current: LookImageView | null;
}

export type LookPhase = 'not_started' | 'library' | 'boards' | 'keyframes' | 'done';

export interface LookCost {
  totalUsd: number;
  images: number;
  approvedFinals: number;
  /** Total cost divided by approved final images, retries included (the brief's efficiency measure). */
  perApprovedFinal: number | null;
  unpriced: boolean;
}

export interface LookView {
  planVersion: number;
  phase: LookPhase;
  style: string;
  draftQuality: LookQuality;
  library: LibraryItemView[];
  boards: BoardView[];
  keyframes: KeyframeView[];
  cost: LookCost;
  /** Estimated cost of the next expensive step, shown before the creator starts it. Null when a price is missing. */
  estimates: { library: number | null; boardPerScene: number | null; keyframes: number | null };
  canStartBoards: boolean;
  canStartKeyframes: boolean;
  /** Plan problem that blocks the whole step, e.g. no locked plan yet. */
  blockedBy: string | null;
}

export const LookStartRequest = z
  .object({
    /** Art direction for every image; defaults to the plan's intent summary. */
    style: NonEmpty.max(800).optional(),
  })
  .strict();
export type LookStartRequest = z.infer<typeof LookStartRequest>;

export const LookStyleRequest = z.object({ style: NonEmpty.max(800) }).strict();

export const LookDecisionRequest = z.discriminatedUnion('decision', [
  z.object({ decision: z.literal('approve') }).strict(),
  z.object({ decision: z.literal('reject'), comment: NonEmpty.max(500) }).strict(),
]);
export type LookDecisionRequest = z.infer<typeof LookDecisionRequest>;

export const BoardStartRequest = z
  .object({
    sceneIds: z.array(SceneId).min(1).max(60),
    quality: LookQuality.default('draft'),
  })
  .strict();
export type BoardStartRequest = z.input<typeof BoardStartRequest>;

export const KeyframeStartRequest = z
  .object({
    /** Scenes whose approved boards to finalise; omit for every approved board. */
    sceneIds: z.array(SceneId).min(1).max(60).optional(),
  })
  .strict();
export type KeyframeStartRequest = z.infer<typeof KeyframeStartRequest>;

export const LOOK_UPLOAD_TYPES = ['image/png', 'image/jpeg', 'image/webp'] as const;
export const LOOK_UPLOAD_MAX_BYTES = 15 * 1024 * 1024;

/** A creator's own reference image for a character or location, used instead of generating one. */
export const LookUploadRequest = z
  .object({
    kind: z.enum(['character', 'location']),
    subject: Slug,
    contentType: z.enum(LOOK_UPLOAD_TYPES),
    sizeBytes: z.number().int().min(1).max(LOOK_UPLOAD_MAX_BYTES),
  })
  .strict();
export type LookUploadRequest = z.infer<typeof LookUploadRequest>;

export interface LookUploadTicket {
  /** Signed token naming the storage key; sent back to confirm the upload. */
  token: string;
  url: string;
  headers: Record<string, string>;
  expiresAt: string;
}

export const LookUploadConfirm = z.object({ token: NonEmpty.max(2000) }).strict();

export interface LookExportView {
  fileName: string;
  url: string;
  expiresAt: string;
  files: number;
}
