import { z } from 'zod';
import { NonEmpty, SceneId, ShotId, Slug, Uuid } from './common.js';

export const FRAMINGS = [
  'Extreme wide',
  'Wide',
  'Medium-wide',
  'Medium',
  'Medium close-up',
  'Close-up',
  'Extreme close-up',
  'Over-the-shoulder',
  'Insert',
] as const;
export const Framing = z.enum(FRAMINGS);

export const Character = z.object({
  characterId: Slug,
  name: NonEmpty,
  role: NonEmpty,
  look: NonEmpty,
  personalityAndVoice: NonEmpty,
});
export type Character = z.infer<typeof Character>;

export const Location = z.object({
  locationId: Slug,
  name: NonEmpty,
  description: NonEmpty,
});
export type Location = z.infer<typeof Location>;

export const LineId = z.string().regex(/^L\d{2,}$/, 'line IDs look like L01');

/** An exact span of the approved story; shots reference it by ID and never retype it. */
export const DialogueLine = z.object({
  lineId: LineId,
  speakerId: Slug,
  text: NonEmpty,
});
export type DialogueLine = z.infer<typeof DialogueLine>;

export const ShotDialogue = z.object({
  lineIds: z.array(LineId).min(1),
  speakerId: Slug,
  delivery: NonEmpty,
});

export const FrameElement = z.object({
  label: NonEmpty,
  description: NonEmpty,
  screenPosition: z.enum(['left', 'center', 'right']),
  depth: NonEmpty,
  count: z.number().int().min(1).optional(),
  color: NonEmpty.optional(),
});

/** Extended layer, generated only on request (KICKOFF.md section 5). */
export const FrameDetail = z.object({
  frame: z.object({
    foreground: z.array(FrameElement),
    midground: z.array(FrameElement),
    background: z.array(FrameElement),
  }),
  environment: z.object({
    terrain: NonEmpty,
    road: z
      .object({ material: NonEmpty, widthM: z.number().positive(), condition: NonEmpty, markings: NonEmpty })
      .optional(),
    vegetation: z.array(
      z.object({
        species: NonEmpty,
        count: z.number().int().min(1),
        heightM: z.number().positive(),
        position: NonEmpty,
        season: NonEmpty,
        foliage: NonEmpty,
      }),
    ),
    structures: z.array(NonEmpty),
    water: NonEmpty.optional(),
    landforms: z.array(NonEmpty),
  }),
  sky: z.object({
    timeOfDay: NonEmpty,
    sun: z.object({ azimuthDeg: z.number().min(0).max(360), elevationDeg: z.number().min(-90).max(90) }).optional(),
    moon: z.object({ phase: NonEmpty, position: NonEmpty }).optional(),
    clouds: NonEmpty,
    weather: NonEmpty,
    visibility: NonEmpty,
    stars: NonEmpty.optional(),
  }),
  lighting: z.object({
    key: z.object({ direction: NonEmpty, colorTempK: z.number().int().min(1000).max(20000), intensity: NonEmpty }),
    fill: NonEmpty,
    rim: NonEmpty.optional(),
    practicals: z.array(NonEmpty),
    mood: NonEmpty,
  }),
  lens: z.object({ lensMm: z.number().positive(), heightM: z.number(), focus: NonEmpty }),
  characters: z.array(
    z.object({
      characterId: Slug,
      position: NonEmpty,
      pose: NonEmpty,
      action: NonEmpty,
      expression: NonEmpty,
      eyeline: NonEmpty,
      wardrobeRef: NonEmpty,
    }),
  ),
  props: z.array(z.object({ name: NonEmpty, position: NonEmpty, state: NonEmpty })),
  motion: z.array(z.object({ element: NonEmpty, direction: NonEmpty, speed: NonEmpty })),
  transition: z.object({ in: NonEmpty, out: NonEmpty }),
  continuity: z.object({ carriesFrom: ShotId.optional(), notes: z.array(NonEmpty) }),
});
export type FrameDetail = z.infer<typeof FrameDetail>;

export const Shot = z.object({
  shotId: ShotId,
  order: z.number().int().min(1),
  durationSec: z.number().positive().max(60),
  framing: Framing,
  camera: NonEmpty,
  characterIds: z.array(Slug),
  locationId: Slug,
  whatWeSee: NonEmpty,
  dialogue: z.array(ShotDialogue).default([]),
  emotion: NonEmpty,
  sound: NonEmpty,
  frameDetail: FrameDetail.optional(),
});
export type Shot = z.infer<typeof Shot>;

export const PlanScene = z
  .object({
    sceneId: SceneId,
    title: NonEmpty,
    locationIds: z.array(Slug).min(1),
    timeOfDay: NonEmpty,
    shots: z.array(Shot).min(1),
  })
  .superRefine((scene, ctx) => {
    scene.shots.forEach((shot, i) => {
      const expectedId = `${scene.sceneId}_SH${String(i + 1).padStart(2, '0')}`;
      if (shot.shotId !== expectedId) {
        ctx.addIssue({ code: 'custom', path: ['shots', i, 'shotId'], message: `expected ${expectedId}` });
      }
      if (shot.order !== i + 1) {
        ctx.addIssue({ code: 'custom', path: ['shots', i, 'order'], message: `expected order ${i + 1}` });
      }
    });
  });
export type PlanScene = z.infer<typeof PlanScene>;

export const PlanFormat = z.object({
  aspectRatio: z.string().regex(/^\d+(\.\d+)?:\d+$/, 'an aspect ratio like 16:9 or 2.39:1'),
  fps: z.number().int().min(1).max(120),
});

export const PlanStatus = z.enum(['draft', 'approved', 'locked']);

export const Plan = z
  .object({
    planId: Uuid,
    projectId: Uuid,
    version: z.number().int().min(1),
    status: PlanStatus,
    title: NonEmpty,
    logline: NonEmpty,
    intentSummary: z.array(NonEmpty).min(1).max(6),
    format: PlanFormat,
    characters: z.array(Character).min(1),
    locations: z.array(Location).min(1),
    scenes: z.array(PlanScene).min(1),
  })
  .superRefine((plan, ctx) => {
    const characterIds = new Set(plan.characters.map((c) => c.characterId));
    const locationIds = new Set(plan.locations.map((l) => l.locationId));
    if (characterIds.size !== plan.characters.length)
      ctx.addIssue({ code: 'custom', path: ['characters'], message: 'duplicate character IDs' });
    if (locationIds.size !== plan.locations.length)
      ctx.addIssue({ code: 'custom', path: ['locations'], message: 'duplicate location IDs' });
    plan.scenes.forEach((scene, si) => {
      const expected = `S${String(si + 1).padStart(2, '0')}`;
      if (scene.sceneId !== expected)
        ctx.addIssue({ code: 'custom', path: ['scenes', si, 'sceneId'], message: `expected ${expected}` });
      scene.locationIds.forEach((id, li) => {
        if (!locationIds.has(id))
          ctx.addIssue({ code: 'custom', path: ['scenes', si, 'locationIds', li], message: `unknown location ${id}` });
      });
      scene.shots.forEach((shot, shi) => {
        if (!locationIds.has(shot.locationId)) {
          ctx.addIssue({
            code: 'custom',
            path: ['scenes', si, 'shots', shi, 'locationId'],
            message: `unknown location ${shot.locationId}`,
          });
        }
        const speakers = shot.dialogue.map((d) => d.speakerId);
        [...shot.characterIds, ...speakers].forEach((id) => {
          if (!characterIds.has(id) && !GROUP_IDS.has(id)) {
            ctx.addIssue({ code: 'custom', path: ['scenes', si, 'shots', shi], message: `unknown character ${id}` });
          }
        });
      });
    });
  });
export type Plan = z.infer<typeof Plan>;

/** Crowd groups that may appear in shots without a character sheet. */
export const GROUP_IDS = new Set(['villagers', 'crowd', 'extras']);

export interface PlanStats {
  scenes: number;
  shots: number;
  dialogueLines: number;
  runningTimeSec: number;
}

/** Stats are derived in code, never by a model (KICKOFF.md section 5). */
export function computePlanStats(plan: Pick<Plan, 'scenes'>): PlanStats {
  const shots = plan.scenes.flatMap((s) => s.shots);
  return {
    scenes: plan.scenes.length,
    shots: shots.length,
    // One spoken line per dialogue entry, even when a dialogue tag splits it into several ledger spans.
    dialogueLines: shots.reduce((n, s) => n + s.dialogue.length, 0),
    runningTimeSec: shots.reduce((t, s) => t + s.durationSec, 0),
  };
}
