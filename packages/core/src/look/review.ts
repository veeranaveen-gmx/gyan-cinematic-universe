import { BoardReview, type PanelReview } from '@gcu/shared';
import { agentTask } from '../agents/loader.js';
import type { CallContext, ImageInput } from '../gateway/types.js';
import type { GatewayResult, ModelGateway } from '../gateway/gateway.js';
import { filmLines, type ShotContext } from './prompts.js';

/**
 * The vision review of one scene's storyboard (Track 02, "AI review"). One call per board: the references, every
 * panel in order and the plan of every shot. The answer is validated against the schema by the gateway and then
 * checked in code so every panel gets exactly one verdict.
 */

export interface BoardReviewInput {
  scene: { sceneId: string; title: string; timeOfDay: string };
  shots: ShotContext[];
  /** Approved character and location references, labelled "Reference: <name>". */
  references: ImageInput[];
  /** One per shot, labelled "Panel <shotId>", in shot order. */
  panels: ImageInput[];
}

function planText(input: BoardReviewInput): string {
  const lines = [
    ...filmLines(input.shots[0]?.film),
    `Scene ${input.scene.sceneId} "${input.scene.title}", ${input.scene.timeOfDay}.`,
    '',
  ];
  for (const s of input.shots) {
    lines.push(
      `${s.shot.shotId}: ${s.shot.framing}, ${s.shot.camera}. Location: ${s.location.name}. Characters: ${
        [...s.characters.map((c) => c.name), ...s.groups].join(', ') || 'none'
      }.`,
      `  What we see: ${s.shot.whatWeSee}`,
      `  Emotion: ${s.shot.emotion}.${s.dialogue.length ? ` Dialogue: ${s.dialogue.join(' ')}` : ''}`,
    );
  }
  return lines.join('\n');
}

/** Makes the review cover exactly the board's panels, in order: missing ones are marked for a person to check. */
export function normaliseReview(review: BoardReview, shotIds: readonly string[]): BoardReview {
  const byId = new Map<string, PanelReview>();
  for (const p of review.panels) if (shotIds.includes(p.shotId) && !byId.has(p.shotId)) byId.set(p.shotId, p);
  const panels = shotIds.map(
    (id) =>
      byId.get(id) ?? {
        shotId: id,
        verdict: 'check' as const,
        note: 'The reviewer did not comment on this panel; check it yourself before approving.',
      },
  );
  return { ...review, panels };
}

export async function reviewBoard(
  gateway: ModelGateway,
  ctx: CallContext,
  input: BoardReviewInput,
): Promise<GatewayResult<BoardReview>> {
  const t = agentTask('board-reviewer', 'review');
  const res = await gateway.generateJson(
    'vision_reviewer',
    ctx,
    {
      system: t.system,
      messages: [
        {
          role: 'user',
          content: `The panels above are the storyboard for this scene. Review every panel against this plan.\n\n${planText(input)}`,
          images: [...input.references, ...input.panels],
        },
      ],
    },
    BoardReview,
    'board_review',
  );
  return {
    ...res,
    value: normaliseReview(
      res.value,
      input.shots.map((s) => s.shot.shotId),
    ),
    promptVersion: t.version,
  };
}
