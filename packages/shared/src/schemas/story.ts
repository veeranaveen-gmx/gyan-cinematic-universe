import { z } from 'zod';
import { IsoDate, NonEmpty, Uuid } from './common.js';

export const ParaId = z.string().regex(/^p_[a-z0-9]{6,32}$/, 'paragraph IDs look like p_k3x9qa');

/** A paragraph keeps its paraId across story versions; inline edits and chat turns target it. */
export const Paragraph = z.object({
  paraId: ParaId,
  text: NonEmpty,
});
export type Paragraph = z.infer<typeof Paragraph>;

export const StoryScene = z.object({
  sceneNo: z.number().int().min(1),
  title: NonEmpty,
  paragraphs: z.array(Paragraph).min(1),
});
export type StoryScene = z.infer<typeof StoryScene>;

export const StoryVersion = z
  .object({
    storyId: Uuid,
    projectId: Uuid,
    version: z.number().int().min(1),
    parentVersion: z.number().int().min(1).optional(),
    title: NonEmpty,
    logline: NonEmpty,
    scenes: z.array(StoryScene).min(1),
    summary: z.string(),
    approvedAt: IsoDate.optional(),
  })
  .superRefine((story, ctx) => {
    story.scenes.forEach((scene, i) => {
      if (scene.sceneNo !== i + 1) {
        ctx.addIssue({
          code: 'custom',
          path: ['scenes', i, 'sceneNo'],
          message: `scenes must be numbered 1..n in order; expected ${i + 1}`,
        });
      }
    });
    const seen = new Set<string>();
    story.scenes.forEach((scene, si) =>
      scene.paragraphs.forEach((p, pi) => {
        if (seen.has(p.paraId)) {
          ctx.addIssue({
            code: 'custom',
            path: ['scenes', si, 'paragraphs', pi, 'paraId'],
            message: `duplicate paragraph ID ${p.paraId}`,
          });
        }
        seen.add(p.paraId);
      }),
    );
    if (story.parentVersion !== undefined && story.parentVersion >= story.version) {
      ctx.addIssue({ code: 'custom', path: ['parentVersion'], message: 'parentVersion must be lower than version' });
    }
  });
export type StoryVersion = z.infer<typeof StoryVersion>;
