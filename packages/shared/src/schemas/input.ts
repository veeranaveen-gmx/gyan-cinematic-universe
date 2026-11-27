import { z } from 'zod';
import { NonEmpty, Uuid } from './common.js';

export const MAX_IDEA_CHARS = 2_000;
export const MAX_STORY_CHARS = 200_000;
export const MAX_UPLOAD_BYTES = { pdf: 25 * 1024 * 1024, audio: 50 * 1024 * 1024, text: 2 * 1024 * 1024 } as const;

const upload = (maxBytes: number, label: string) => ({
  uploadId: Uuid,
  fileName: NonEmpty.max(255),
  sizeBytes: z
    .number()
    .int()
    .positive()
    .max(maxBytes, `${label} are limited to ${maxBytes / (1024 * 1024)} MB`),
});

export const StoryInput = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('idea'), text: NonEmpty.max(MAX_IDEA_CHARS) }),
  z.object({
    kind: z.literal('text'),
    text: NonEmpty.max(MAX_STORY_CHARS),
    isIntentEvidence: z.boolean().default(false),
  }),
  z.object({
    kind: z.literal('pdf'),
    ...upload(MAX_UPLOAD_BYTES.pdf, 'PDFs'),
    isIntentEvidence: z.boolean().default(false),
  }),
  z.object({
    kind: z.literal('audio'),
    ...upload(MAX_UPLOAD_BYTES.audio, 'Voice notes'),
    isIntentEvidence: z.boolean().default(true),
  }),
]);
export type StoryInput = z.infer<typeof StoryInput>;
