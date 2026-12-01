import { createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import {
  characterBrief,
  defaultStyle,
  isGatewayError,
  keyframeBrief,
  locationBrief,
  panelBrief,
  reviewBoard,
  type CallContext,
  type FilmContext,
  type GatewayConfigPort,
  type ImageBrief,
  type ImageInput,
  type ImageSize,
  type ModelGateway,
  type ShotContext,
} from '@gcu/core';
import { Prisma, type Db } from '@gcu/db';
import {
  BoardReview,
  GROUP_IDS,
  LOOK_UPLOAD_TYPES,
  PanelReview,
  type AgentRole,
  type BoardStartRequest,
  type BoardView,
  type KeyframeStartRequest,
  type KeyframeView,
  type LibraryItemView,
  type LookCost,
  type LookDecisionRequest,
  type LookExportView,
  type LookImageView,
  type LookKind,
  type LookPhase,
  type LookQuality,
  type LookStartRequest,
  type LookUploadRequest,
  type LookUploadTicket,
  type LookView,
  type PanelView,
  type PlanScene,
  type PlanView,
  type Shot,
} from '@gcu/shared';
import { projectScope, type Actor } from '../actor.js';
import { publish } from '../events/bus.js';
import { joinLines } from '../export/pdf.js';
import { QUEUES, retryLimitFor, type JobQueue, type ProjectJob } from '../jobs/queue.js';
import type { Logger } from '../logger.js';
import { HttpProblem } from '../problems.js';
import type { PlanService } from '../projects/plan-service.js';
import { lockProject, TX_OPTIONS } from '../projects/service.js';
import type { ProjectRow } from '../projects/views.js';
import { storageKeys, type ObjectStorage } from '../storage/s3.js';
import { composeBoard, downscale, normaliseImage, type BoardPanel } from './compose.js';
import { exportZip } from './export.js';

/**
 * Track 02, "Look": characters, locations and shot images (KICKOFF.md, Track 02 plan).
 *
 *   library (a reference per character and location, each approved)
 *   → storyboards (Scene 1 first; one draft panel per shot, composed into a board in code, reviewed by a vision model,
 *     approved as a board or fixed one panel at a time)
 *   → keyframes (one final image per shot from its approved panel and the references, each approved).
 *
 * Every image is a versioned row in look_images, drawn by one idempotent job. A fix creates the next version of that
 * one image. Nothing expensive starts without the approval before it.
 */

type LookRow = Prisma.LookImageGetPayload<object>;

export interface LookState {
  planVersion: number;
  style: string;
  draftQuality: LookQuality;
  startedAt: string;
}

export interface LookDeps {
  db: Db;
  gateway: ModelGateway;
  config: GatewayConfigPort;
  plans: PlanService;
  queue: JobQueue;
  storage: ObjectStorage | null;
  appSecret: Buffer;
  logger: Logger;
}

/** Usage-log steps of this track; the export's usage CSV and the cost card read these. */
export const LOOK_STEPS = [
  'library_character',
  'library_location',
  'storyboard_panel',
  'board_review',
  'final_keyframe',
];

const MAX_IMAGE_BYTES = 30 * 1024 * 1024;
/** References and panels are sent at this size: plenty for identity, and small requests. */
const REFERENCE_SIDE = 1024;
const UPLOAD_TTL_MS = 15 * 60 * 1000;
/** About 1,500 prompt tokens (text plus references) and 1,120 image tokens for a 1K–2K image. */
const EST_IN_TOKENS = 1_500;
const EST_IMAGE_TOKENS = 1_120;
/** GPT-Image-2.6 Sunburst at "high", about 1 MP, measured: 1,000–1,800 output tokens; each reference about 1,000 in. */
const EST_GPT_IMAGE_TOKENS = 1_800;
const EST_GPT_IMAGE_REF_TOKENS = 2_000;
const EST_REVIEW_IN = 12_000;
const EST_REVIEW_OUT = 1_500;

const ACTIVE = new Set(['queued', 'generating']);

function lookState(project: ProjectRow): LookState | null {
  const v = project.look as Partial<LookState> | null;
  if (!v || typeof v.planVersion !== 'number' || typeof v.style !== 'string') return null;
  return {
    planVersion: v.planVersion,
    style: v.style,
    draftQuality: v.draftQuality === 'final' ? 'final' : 'draft',
    startedAt: v.startedAt ?? new Date(0).toISOString(),
  };
}

function shotsOf(plan: PlanView): Array<{ scene: PlanScene; sceneNo: number; shot: Shot }> {
  return plan.scenes.flatMap((s) =>
    s.scene ? s.scene.shots.map((shot) => ({ scene: s.scene!, sceneNo: s.sceneNo, shot })) : [],
  );
}

function speakerName(plan: PlanView, id: string): string {
  return plan.characters.find((c) => c.characterId === id)?.name ?? id.charAt(0).toUpperCase() + id.slice(1);
}

function dialogueOf(plan: PlanView, shot: Shot): string[] {
  return shot.dialogue.map((d) => {
    const text = joinLines(d.lineIds.map((id) => plan.dialogue[id]?.text ?? ''));
    return `${speakerName(plan, d.speakerId).toUpperCase()}: “${text}”`;
  });
}

/** The film as every image request sees it (see FilmContext in @gcu/core). */
function filmContext(plan: PlanView): FilmContext {
  return {
    title: plan.title,
    logline: plan.logline,
    intent: plan.intentSummary.join(' '),
    world: plan.locations.map((l) => `${l.name}: ${l.description}`),
    scenes: plan.scenes.map((s) => {
      const beats = (s.scene?.shots ?? []).map((sh) => shortAction(sh.whatWeSee)).join('; ');
      return `${s.scene?.sceneId ?? `S${String(s.sceneNo).padStart(2, '0')}`} ${s.title} (${s.timeOfDay}): ${beats}`;
    }),
  };
}

function beatLine(shot: Shot): string {
  return `${shot.shotId} ${shot.framing.toLowerCase()}: ${shortAction(shot.whatWeSee)}`;
}

function shotContext(plan: PlanView, scene: PlanScene, shot: Shot): ShotContext {
  const location = plan.locations.find((l) => l.locationId === shot.locationId) ?? plan.locations[0]!;
  const all = shotsOf(plan);
  const i = all.findIndex((s) => s.shot.shotId === shot.shotId);
  const near = (j: number) => {
    const s = all[j];
    return s ? `${beatLine(s.shot)} (${s.scene.timeOfDay})` : null;
  };
  return {
    film: filmContext(plan),
    sceneBeats: scene.shots.map((s) => (s.shotId === shot.shotId ? `${beatLine(s)} [THIS SHOT]` : beatLine(s))),
    previous: near(i - 1),
    next: near(i + 1),
    shot,
    scene,
    characters: plan.characters.filter((c) => shot.characterIds.includes(c.characterId)),
    groups: shot.characterIds.filter((id) => GROUP_IDS.has(id) || !plan.characters.some((c) => c.characterId === id)),
    location,
    dialogue: dialogueOf(plan, shot),
  };
}

/** The shots a character is in, for their reference sheet. */
function appearancesOf(plan: PlanView, characterId: string): string[] {
  return shotsOf(plan)
    .filter((s) => s.shot.characterIds.includes(characterId))
    .map((s) => `${s.shot.shotId} (${s.scene.timeOfDay}): ${shortAction(s.shot.whatWeSee)}`);
}

/** The scenes set in a location, for its plate. */
function scenesAt(plan: PlanView, locationId: string): string[] {
  return plan.scenes
    .filter((s) => s.scene?.shots.some((sh) => sh.locationId === locationId))
    .map((s) => `${s.scene!.sceneId} ${s.title} (${s.timeOfDay})`);
}

function shortAction(whatWeSee: string): string {
  const first = whatWeSee.split(/(?<=[.;])\s/)[0] ?? whatWeSee;
  return first.length > 110 ? `${first.slice(0, 107).trimEnd()}…` : first.replace(/[.;]$/, '');
}

function captionOf(plan: PlanView, shot: Shot) {
  const dialogue = dialogueOf(plan, shot);
  return {
    framing: shot.framing,
    action: shortAction(shot.whatWeSee),
    dialogue: dialogue.length ? dialogue.join(' ') : null,
  };
}

/** The time of day a location is first seen in, for its reference plate. */
function locationTimeOfDay(plan: PlanView, locationId: string): string {
  for (const s of plan.scenes) {
    if (s.scene?.shots.some((sh) => sh.locationId === locationId)) return s.scene.timeOfDay;
  }
  return plan.scenes[0]?.timeOfDay ?? 'day';
}

function aspectNumber(ratio: string): number {
  const [w, h] = ratio.split(':').map(Number);
  return w && h ? w / h : 16 / 9;
}

/** Latest version per subject. */
function latestBy(rows: LookRow[], kind: LookKind): Map<string, LookRow> {
  const out = new Map<string, LookRow>();
  for (const r of rows) {
    if (r.kind !== kind) continue;
    const cur = out.get(r.subject);
    if (!cur || r.version > cur.version) out.set(r.subject, r);
  }
  return out;
}

function money(d: Prisma.Decimal | number): number {
  return Math.round((typeof d === 'number' ? d : d.toNumber()) * 1e6) / 1e6;
}

export class LookService {
  constructor(private readonly d: LookDeps) {}

  // ---------------------------------------------------------------- reads

  async #project(actor: Actor, id: string): Promise<ProjectRow> {
    const row = await this.d.db.project.findFirst({ where: { id, ...projectScope(actor), deletedAt: null } });
    if (!row) throw new HttpProblem(404, 'not_found', 'Project not found');
    return row;
  }

  /** The newest locked plan; Track 02 never draws from a plan the creator has not approved. */
  async #lockedPlan(project: ProjectRow, version?: number): Promise<PlanView> {
    const row = await this.d.db.plan.findFirst({
      where: { projectId: project.id, status: 'locked', ...(version ? { version } : {}) },
      orderBy: { version: 'desc' },
    });
    if (!row)
      throw new HttpProblem(
        409,
        'plan_not_locked',
        'Approve the shot plan first: images are drawn from the locked plan',
      );
    const plan = await this.d.plans.view(project, row.version);
    if (plan.scenes.some((s) => !s.scene))
      throw new HttpProblem(409, 'plan_incomplete', 'The locked plan is missing a scene');
    return plan;
  }

  #storage(): ObjectStorage {
    if (!this.d.storage)
      throw new HttpProblem(503, 'storage_not_configured', 'File storage is not set up, so images cannot be saved');
    return this.d.storage;
  }

  async #imageView(row: LookRow): Promise<LookImageView> {
    const review = row.review ? (row.kind === 'board' ? BoardReview : PanelReview).safeParse(row.review) : null;
    return {
      id: row.id,
      kind: row.kind as LookKind,
      subject: row.subject,
      version: row.version,
      status: row.status,
      source: row.source === 'uploaded' ? 'uploaded' : 'generated',
      quality: row.quality === 'draft' ? 'draft' : 'final',
      url: row.storageKey && this.d.storage ? await this.d.storage.presignGet(row.storageKey) : null,
      width: row.width,
      height: row.height,
      comment: row.comment,
      review: review?.success ? review.data : null,
      error: row.error,
      costUsd: money(row.costUsd),
      modelId: row.modelId,
      createdAt: row.createdAt.toISOString(),
      approvedAt: row.approvedAt?.toISOString() ?? null,
    };
  }

  async view(actor: Actor, id: string): Promise<LookView> {
    const project = await this.#project(actor, id);
    return this.#view(project);
  }

  async #view(project: ProjectRow): Promise<LookView> {
    const state = lookState(project);
    let plan: PlanView;
    try {
      plan = await this.#lockedPlan(project, state?.planVersion);
    } catch (e) {
      if (e instanceof HttpProblem && e.body.status === 409) return emptyView(e.body.title);
      throw e;
    }
    const planVersion = state?.planVersion ?? plan.version;
    const rows = state
      ? await this.d.db.lookImage.findMany({
          where: { projectId: project.id, planVersion },
          orderBy: [{ kind: 'asc' }, { subject: 'asc' }, { version: 'desc' }],
        })
      : [];
    const v = (r: LookRow | undefined) => (r ? this.#imageView(r) : Promise.resolve(null));

    const library: LibraryItemView[] = [];
    for (const c of plan.characters) {
      const history = rows.filter((r) => r.kind === 'character' && r.subject === c.characterId);
      library.push({
        kind: 'character',
        subject: c.characterId,
        name: c.name,
        description: `${c.role}. ${c.look}`,
        current: await v(history[0]),
        history: await Promise.all(history.map((r) => this.#imageView(r))),
      });
    }
    for (const l of plan.locations) {
      const history = rows.filter((r) => r.kind === 'location' && r.subject === l.locationId);
      library.push({
        kind: 'location',
        subject: l.locationId,
        name: l.name,
        description: l.description,
        current: await v(history[0]),
        history: await Promise.all(history.map((r) => this.#imageView(r))),
      });
    }
    const libraryApproved = library.every((i) => i.current?.status === 'approved');

    const panels = latestBy(rows, 'panel');
    const boardsBy = latestBy(rows, 'board');
    const keyframes = latestBy(rows, 'keyframe');
    const firstScene = plan.scenes[0]?.scene?.sceneId;
    const firstApproved = firstScene ? boardsBy.get(firstScene)?.status === 'approved' : false;

    const boards: BoardView[] = [];
    for (const s of plan.scenes) {
      const scene = s.scene!;
      const panelViews: PanelView[] = await Promise.all(
        scene.shots.map(async (shot) => ({
          shotId: shot.shotId,
          order: shot.order,
          caption: captionOf(plan, shot),
          current: await v(panels.get(shot.shotId)),
        })),
      );
      const board = boardsBy.get(scene.sceneId);
      const blockedBy = !state
        ? 'Start the Look step first'
        : !libraryApproved
          ? 'Approve every character and location reference first'
          : scene.sceneId !== firstScene && !firstApproved
            ? `Approve the ${firstScene} storyboard first, so the look is fixed before the other scenes`
            : null;
      boards.push({
        sceneId: scene.sceneId,
        title: scene.title,
        timeOfDay: scene.timeOfDay,
        status: boardStatus(panelViews, board, blockedBy),
        blockedBy,
        board: await v(board),
        panels: panelViews,
      });
    }

    const keyframeViews: KeyframeView[] = [];
    for (const { scene, shot } of shotsOf(plan)) {
      keyframeViews.push({
        shotId: shot.shotId,
        sceneId: scene.sceneId,
        order: shot.order,
        caption: captionOf(plan, shot),
        panel: await v(panels.get(shot.shotId)),
        current: await v(keyframes.get(shot.shotId)),
      });
    }

    const boardsApproved = boards.every((b) => b.status === 'approved');
    const keyframesApproved = keyframeViews.every((k) => k.current?.status === 'approved');
    const phase: LookPhase = !state
      ? 'not_started'
      : !libraryApproved
        ? 'library'
        : !boardsApproved && !keyframeViews.some((k) => k.current)
          ? 'boards'
          : !keyframesApproved
            ? 'keyframes'
            : 'done';

    return {
      planVersion,
      phase,
      style: state?.style ?? defaultStyle(plan.intentSummary),
      draftQuality: state?.draftQuality ?? 'draft',
      library,
      boards,
      keyframes: keyframeViews,
      cost: await this.#cost(project, rows),
      estimates: await this.#estimates(project.tenantId, plan),
      canStartBoards: !!state && libraryApproved && boards.some((b) => !b.blockedBy && b.status === 'not_started'),
      canStartKeyframes: boards.some((b) => b.status === 'approved' && b.panels.some((p) => !keyframes.get(p.shotId))),
      blockedBy: null,
    };
  }

  async #cost(project: ProjectRow, rows: LookRow[]): Promise<LookCost> {
    const events = await this.d.db.usageEvent.findMany({
      where: { tenantId: project.tenantId, projectId: project.id, step: { in: LOOK_STEPS } },
      select: { costUsd: true, images: true, note: true },
    });
    const totalUsd = money(events.reduce((n, e) => n + e.costUsd.toNumber(), 0));
    const approvedFinals = rows.filter((r) => r.kind === 'keyframe' && r.status === 'approved').length;
    return {
      totalUsd,
      images: events.reduce((n, e) => n + e.images, 0),
      approvedFinals,
      perApprovedFinal: approvedFinals ? money(totalUsd / approvedFinals) : null,
      unpriced: events.some((e) => e.note.includes('unpriced')),
    };
  }

  async #imageCost(tenantId: string, role: AgentRole): Promise<number | null> {
    const profile = await this.d.config.resolveProfile(tenantId, role);
    const p = profile?.primary.pricing;
    if (!p || p.inPerMTok === null || p.imageOutPerMTok === null) return null;
    // GPT Image bills reference images at their own input rate and the picture at its own output rate.
    const gptImage = profile.primary.provider === 'openai';
    const imageTokens = gptImage ? EST_GPT_IMAGE_TOKENS : EST_IMAGE_TOKENS;
    const refTokens = gptImage ? EST_GPT_IMAGE_REF_TOKENS * (p.imageInPerMTok ?? p.inPerMTok) : 0;
    return (EST_IN_TOKENS * p.inPerMTok + refTokens + imageTokens * p.imageOutPerMTok) / 1e6;
  }

  async #estimates(tenantId: string, plan: PlanView): Promise<LookView['estimates']> {
    const [final, draft, reviewer] = await Promise.all([
      this.#imageCost(tenantId, 'illustrator'),
      this.#imageCost(tenantId, 'storyboarder'),
      this.d.config.resolveProfile(tenantId, 'vision_reviewer'),
    ]);
    const rp = reviewer?.primary.pricing;
    const review =
      rp && rp.inPerMTok !== null && rp.outPerMTok !== null
        ? (EST_REVIEW_IN * rp.inPerMTok + EST_REVIEW_OUT * rp.outPerMTok) / 1e6
        : null;
    const shots = shotsOf(plan).length;
    const perScene = plan.scenes.length ? shots / plan.scenes.length : 0;
    const round = (n: number | null) => (n === null ? null : Math.round(n * 100) / 100);
    return {
      library: round(final === null ? null : final * (plan.characters.length + plan.locations.length)),
      boardPerScene: round(draft === null || review === null ? null : draft * perScene + review),
      keyframes: round(final === null ? null : final * shots),
    };
  }

  // ---------------------------------------------------------------- writes

  /** Starts the step on the newest locked plan: one reference per character and location, drawn in parallel. */
  async start(actor: Actor, id: string, req: LookStartRequest): Promise<LookView> {
    const project = await this.#project(actor, id);
    const plan = await this.#lockedPlan(project);
    this.#storage();
    const style = req.style ?? lookState(project)?.style ?? defaultStyle(plan.intentSummary);
    await this.d.db.$transaction(async (tx) => {
      const locked = await lockProject(tx, project.id);
      const current = lookState(locked);
      if (current?.planVersion === plan.version) return; // already started on this plan: idempotent
      const state: LookState = {
        planVersion: plan.version,
        style,
        draftQuality: 'draft',
        startedAt: new Date().toISOString(),
      };
      await tx.project.update({ where: { id: project.id }, data: { look: state as unknown as Prisma.InputJsonValue } });
      const subjects: Array<{ kind: LookKind; subject: string }> = [
        ...plan.characters.map((c) => ({ kind: 'character' as const, subject: c.characterId })),
        ...plan.locations.map((l) => ({ kind: 'location' as const, subject: l.locationId })),
      ];
      for (const s of subjects) await this.#queueImage(tx, project, plan.version, s.kind, s.subject, 'final', null, []);
      await publish(tx, project.id, 'look.updated', { phase: 'library' });
    }, TX_OPTIONS);
    return this.#view(await this.#project(actor, id));
  }

  /** New art direction applies to images drawn from now on; approved images are kept. */
  async setStyle(actor: Actor, id: string, style: string): Promise<LookView> {
    const project = await this.#project(actor, id);
    const state = lookState(project);
    if (!state) throw new HttpProblem(409, 'look_not_started', 'Start the Look step first');
    await this.d.db.project.update({
      where: { id: project.id },
      data: { look: { ...state, style } as unknown as Prisma.InputJsonValue },
    });
    return this.#view(await this.#project(actor, id));
  }

  async #queueImage(
    tx: Prisma.TransactionClient,
    project: ProjectRow,
    planVersion: number,
    kind: LookKind,
    subject: string,
    quality: LookQuality,
    comment: string | null,
    refs: string[],
  ): Promise<LookRow> {
    const last = await tx.lookImage.findFirst({
      where: { projectId: project.id, planVersion, kind, subject },
      orderBy: { version: 'desc' },
    });
    const row = await tx.lookImage.create({
      data: {
        tenantId: project.tenantId,
        projectId: project.id,
        planVersion,
        kind,
        subject,
        version: (last?.version ?? 0) + 1,
        quality,
        comment,
        refs,
      },
    });
    await this.d.queue.send(
      QUEUES.lookImage,
      { tenantId: project.tenantId, projectId: project.id, target: row.id },
      tx,
    );
    return row;
  }

  /** Approve an image, or reject it with a one-line comment: only that image is redrawn, with the comment applied. */
  async decide(actor: Actor, id: string, imageId: string, req: LookDecisionRequest): Promise<LookView> {
    const project = await this.#project(actor, id);
    const state = lookState(project);
    if (!state) throw new HttpProblem(409, 'look_not_started', 'Start the Look step first');
    await this.d.db.$transaction(async (tx) => {
      await lockProject(tx, project.id);
      const row = await tx.lookImage.findFirst({ where: { id: imageId, projectId: project.id } });
      if (!row) throw new HttpProblem(404, 'not_found', 'Image not found');
      const latest = await tx.lookImage.findFirst({
        where: { projectId: project.id, planVersion: row.planVersion, kind: row.kind, subject: row.subject },
        orderBy: { version: 'desc' },
      });
      if (latest?.id !== row.id)
        throw new HttpProblem(409, 'stale_version', 'A newer version of this image exists; refresh to see it');

      if (req.decision === 'approve') {
        if (row.status === 'approved') return;
        if (row.status !== 'ready') throw new HttpProblem(409, 'not_ready', 'This image is not ready to approve yet');
        if (row.kind === 'panel') {
          throw new HttpProblem(409, 'approve_board', 'Panels are approved with their storyboard: approve the board');
        }
        if (row.kind === 'board') await this.#approveBoard(tx, project, row);
        await tx.lookImage.update({ where: { id: row.id }, data: { status: 'approved', approvedAt: new Date() } });
      } else {
        if (row.kind === 'board') {
          throw new HttpProblem(409, 'fix_a_panel', 'Pick the one panel to fix and say what to change');
        }
        if (ACTIVE.has(row.status)) throw new HttpProblem(409, 'still_drawing', 'This image is still being drawn');
        if (row.kind === 'panel') {
          const scene = row.subject.slice(0, 3);
          const board = await tx.lookImage.findFirst({
            where: { projectId: project.id, planVersion: row.planVersion, kind: 'board', subject: scene },
            orderBy: { version: 'desc' },
          });
          if (board?.status === 'approved') {
            throw new HttpProblem(
              409,
              'board_approved',
              'This storyboard is already approved; fix the final image instead',
            );
          }
          // The board no longer shows what will be drawn; it is recomposed when the new panel is ready.
          if (board && board.status !== 'superseded') {
            await tx.lookImage.update({ where: { id: board.id }, data: { status: 'superseded' } });
          }
        }
        await tx.lookImage.update({ where: { id: row.id }, data: { status: 'superseded' } });
        await this.#queueImage(
          tx,
          project,
          row.planVersion,
          row.kind as LookKind,
          row.subject,
          row.quality === 'draft' ? 'draft' : 'final',
          req.comment,
          // The rejected version is attached, so the redraw keeps everything the comment does not change.
          row.storageKey ? [row.id] : [],
        );
      }
      await publish(tx, project.id, 'look.updated', { kind: row.kind, subject: row.subject });
    }, TX_OPTIONS);
    return this.#view(await this.#project(actor, id));
  }

  async #approveBoard(tx: Prisma.TransactionClient, project: ProjectRow, board: LookRow): Promise<void> {
    const panelIds = boardPanelIds(board);
    const panels = await tx.lookImage.findMany({ where: { id: { in: panelIds }, projectId: project.id } });
    if (panels.length !== panelIds.length || panels.some((p) => p.status !== 'ready' && p.status !== 'approved')) {
      throw new HttpProblem(409, 'board_changed', 'A panel on this board changed; wait for the new board');
    }
    await tx.lookImage.updateMany({
      where: { id: { in: panelIds }, status: 'ready' },
      data: { status: 'approved', approvedAt: new Date() },
    });
  }

  /** Draws the storyboards of the given scenes. Scene 1 must be approved before any other scene is boarded. */
  async startBoards(actor: Actor, id: string, req: BoardStartRequest): Promise<LookView> {
    const project = await this.#project(actor, id);
    const state = lookState(project);
    if (!state) throw new HttpProblem(409, 'look_not_started', 'Start the Look step first');
    const current = await this.#view(project);
    const wanted = new Set(req.sceneIds);
    const targets = current.boards.filter((b) => wanted.has(b.sceneId));
    if (targets.length !== wanted.size)
      throw new HttpProblem(422, 'unknown_scene', 'One of these scenes is not in the plan');
    const blocked = targets.find((b) => b.blockedBy);
    if (blocked) throw new HttpProblem(409, 'board_blocked', blocked.blockedBy!);
    const quality: LookQuality = req.quality ?? 'draft';
    await this.d.db.$transaction(async (tx) => {
      await lockProject(tx, project.id);
      for (const board of targets) {
        for (const p of board.panels) {
          if (p.current) continue; // a panel already exists; a fix is a separate decision
          await this.#queueImage(tx, project, state.planVersion, 'panel', p.shotId, quality, null, []);
        }
      }
      if (quality !== state.draftQuality) {
        await tx.project.update({
          where: { id: project.id },
          data: { look: { ...state, draftQuality: quality } as unknown as Prisma.InputJsonValue },
        });
      }
      await publish(tx, project.id, 'look.updated', { phase: 'boards' });
    }, TX_OPTIONS);
    return this.#view(await this.#project(actor, id));
  }

  /** Final images for every shot of the approved boards (or the given scenes). */
  async startKeyframes(actor: Actor, id: string, req: KeyframeStartRequest): Promise<LookView> {
    const project = await this.#project(actor, id);
    const state = lookState(project);
    if (!state) throw new HttpProblem(409, 'look_not_started', 'Start the Look step first');
    const current = await this.#view(project);
    const scenes = req.sceneIds ? new Set(req.sceneIds) : null;
    const boards = current.boards.filter((b) => b.status === 'approved' && (!scenes || scenes.has(b.sceneId)));
    if (!boards.length)
      throw new HttpProblem(409, 'no_approved_board', 'Approve a storyboard first: final images follow its panels');
    const have = new Set(current.keyframes.filter((k) => k.current).map((k) => k.shotId));
    await this.d.db.$transaction(async (tx) => {
      await lockProject(tx, project.id);
      for (const b of boards) {
        for (const p of b.panels) {
          if (have.has(p.shotId)) continue;
          await this.#queueImage(tx, project, state.planVersion, 'keyframe', p.shotId, 'final', null, []);
        }
      }
      await publish(tx, project.id, 'look.updated', { phase: 'keyframes' });
    }, TX_OPTIONS);
    return this.#view(await this.#project(actor, id));
  }

  /** A failed image (after its automatic retries) is tried again when a person asks. */
  async retry(actor: Actor, id: string, imageId: string): Promise<LookView> {
    const project = await this.#project(actor, id);
    await this.d.db.$transaction(async (tx) => {
      await lockProject(tx, project.id);
      const row = await tx.lookImage.findFirst({ where: { id: imageId, projectId: project.id } });
      if (!row) throw new HttpProblem(404, 'not_found', 'Image not found');
      if (row.status !== 'failed') throw new HttpProblem(409, 'nothing_to_retry', 'This image did not fail');
      await tx.lookImage.update({ where: { id: row.id }, data: { status: 'queued', error: null } });
      const queue = row.kind === 'board' ? QUEUES.lookBoard : QUEUES.lookImage;
      await this.d.queue.send(
        queue,
        { tenantId: project.tenantId, projectId: project.id, target: row.kind === 'board' ? row.subject : row.id },
        tx,
      );
      await publish(tx, project.id, 'look.updated', { kind: row.kind, subject: row.subject });
    }, TX_OPTIONS);
    return this.#view(await this.#project(actor, id));
  }

  // ---------------------------------------------------------------- uploads

  #sign(payload: object): string {
    const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
    const mac = createHmac('sha256', this.d.appSecret).update(`look-upload.${body}`).digest('base64url');
    return `${body}.${mac}`;
  }

  #verify(token: string): UploadClaims {
    const [body, mac] = token.split('.');
    if (!body || !mac) throw new HttpProblem(422, 'invalid_token', 'This upload link is not valid');
    const expected = createHmac('sha256', this.d.appSecret).update(`look-upload.${body}`).digest();
    const given = Buffer.from(mac, 'base64url');
    if (given.length !== expected.length || !timingSafeEqual(given, expected)) {
      throw new HttpProblem(422, 'invalid_token', 'This upload link is not valid');
    }
    const claims = JSON.parse(Buffer.from(body, 'base64url').toString()) as UploadClaims;
    if (claims.exp < Date.now()) throw new HttpProblem(410, 'upload_expired', 'The upload took too long; try again');
    return claims;
  }

  /** A signed upload slot for the creator's own reference image of a character or location. */
  async uploadTicket(actor: Actor, id: string, req: LookUploadRequest): Promise<LookUploadTicket> {
    const project = await this.#project(actor, id);
    const state = lookState(project);
    if (!state) throw new HttpProblem(409, 'look_not_started', 'Start the Look step first');
    const plan = await this.#lockedPlan(project, state.planVersion);
    const known =
      req.kind === 'character'
        ? plan.characters.some((c) => c.characterId === req.subject)
        : plan.locations.some((l) => l.locationId === req.subject);
    if (!known) throw new HttpProblem(422, 'unknown_subject', `This ${req.kind} is not in the plan`);
    if (!(LOOK_UPLOAD_TYPES as readonly string[]).includes(req.contentType)) {
      throw new HttpProblem(422, 'unsupported_type', 'Upload a PNG, JPEG or WebP image');
    }
    const key = storageKeys.lookUpload(project.tenantId, project.id, randomUUID());
    const put = await this.#storage().presignPut(key, req.contentType, req.sizeBytes);
    const exp = Date.now() + UPLOAD_TTL_MS;
    const token = this.#sign({
      t: project.tenantId,
      p: project.id,
      k: req.kind,
      s: req.subject,
      key,
      n: req.sizeBytes,
      exp,
    } satisfies UploadClaims);
    return { token, url: put.url, headers: put.headers, expiresAt: new Date(exp).toISOString() };
  }

  /** Turns an uploaded file into the next version of that reference, ready for the creator to approve. */
  async confirmUpload(actor: Actor, id: string, token: string): Promise<LookView> {
    const project = await this.#project(actor, id);
    const claims = this.#verify(token);
    if (claims.p !== project.id || claims.t !== project.tenantId)
      throw new HttpProblem(422, 'invalid_token', 'This upload link is not valid');
    const state = lookState(project);
    if (!state) throw new HttpProblem(409, 'look_not_started', 'Start the Look step first');
    const storage = this.#storage();
    const head = await storage.head(claims.key);
    if (!head) throw new HttpProblem(409, 'upload_missing', 'The file did not arrive; upload it again');
    if (head.sizeBytes !== claims.n)
      throw new HttpProblem(422, 'upload_mismatch', 'The uploaded file is not the one announced');
    let img: { png: Buffer; width: number; height: number };
    try {
      img = await normaliseImage(await storage.getBytes(claims.key, MAX_IMAGE_BYTES));
    } catch {
      throw new HttpProblem(422, 'not_an_image', 'That file could not be read as an image');
    }
    await this.d.db.$transaction(async (tx) => {
      await lockProject(tx, project.id);
      const last = await tx.lookImage.findFirst({
        where: { projectId: project.id, planVersion: state.planVersion, kind: claims.k, subject: claims.s },
        orderBy: { version: 'desc' },
      });
      if (last && ACTIVE.has(last.status))
        throw new HttpProblem(409, 'still_drawing', 'This reference is still being drawn');
      if (last && last.status !== 'superseded') {
        await tx.lookImage.update({ where: { id: last.id }, data: { status: 'superseded' } });
      }
      const version = (last?.version ?? 0) + 1;
      const key = storageKeys.lookImage(project.tenantId, project.id, state.planVersion, claims.k, claims.s, version);
      await storage.putBytes(key, img.png, 'image/png');
      await tx.lookImage.create({
        data: {
          tenantId: project.tenantId,
          projectId: project.id,
          planVersion: state.planVersion,
          kind: claims.k,
          subject: claims.s,
          version,
          status: 'ready',
          source: 'uploaded',
          quality: 'final',
          storageKey: key,
          width: img.width,
          height: img.height,
          prompt: 'Uploaded by the creator',
        },
      });
      await publish(tx, project.id, 'look.updated', { kind: claims.k, subject: claims.s });
    }, TX_OPTIONS);
    return this.#view(await this.#project(actor, id));
  }

  // ---------------------------------------------------------------- export

  async export(actor: Actor, id: string): Promise<LookExportView> {
    const project = await this.#project(actor, id);
    const state = lookState(project);
    if (!state) throw new HttpProblem(409, 'look_not_started', 'Start the Look step first');
    const plan = await this.#lockedPlan(project, state.planVersion);
    const rows = await this.d.db.lookImage.findMany({
      where: { projectId: project.id, planVersion: state.planVersion },
    });
    const events = await this.d.db.usageEvent.findMany({
      where: { tenantId: project.tenantId, projectId: project.id, step: { in: LOOK_STEPS } },
      orderBy: { createdAt: 'asc' },
    });
    const user = await this.d.db.user.findUnique({ where: { id: actor.userId }, select: { timeZone: true } });
    const storage = this.#storage();
    const zip = await exportZip({
      plan,
      rows,
      events,
      timeZone: user?.timeZone ?? 'UTC',
      read: (key) => storage.getBytes(key, MAX_IMAGE_BYTES),
    });
    if (zip.files === 0) throw new HttpProblem(409, 'nothing_to_export', 'Approve at least one image first');
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const key = storageKeys.lookExport(project.tenantId, project.id, stamp);
    await storage.putBytes(key, zip.bytes, 'application/zip');
    const fileName = `Look_${
      project.title
        .replace(/[^\p{L}\p{N}]+/gu, '-')
        .replace(/^-+|-+$/g, '')
        .slice(0, 60) || 'Project'
    }.zip`;
    return {
      fileName,
      url: await storage.presignGet(key, fileName),
      expiresAt: new Date(Date.now() + 15 * 60 * 1000).toISOString(),
      files: zip.files,
    };
  }

  // ---------------------------------------------------------------- jobs

  /** Runs a Track 02 job. Failures after the automatic retries mark that one image failed for a person; the rest go on. */
  async runJob(name: string, job: ProjectJob, retryCount: number, run: () => Promise<void>): Promise<void> {
    try {
      await run();
    } catch (e) {
      const permanent = isGatewayError(e) && !e.retryable && !e.failover;
      if (!permanent && retryCount < retryLimitFor(e)) throw e;
      const message = isGatewayError(e)
        ? e.kind === 'rate_limited' || e.kind === 'quota'
          ? 'Google’s per-minute limit for this image model was reached. Try again in a minute.'
          : e.message
        : e instanceof HttpProblem
          ? e.body.title
          : 'Something went wrong drawing this image';
      this.d.logger.error(
        { err: e, job: name, projectId: job.projectId, target: job.target, retryCount },
        'look job failed',
      );
      if (!job.target) return;
      const where =
        name === QUEUES.lookBoard
          ? {
              projectId: job.projectId,
              kind: 'board' as const,
              subject: job.target,
              status: { in: ['queued' as const, 'generating' as const] },
            }
          : { id: job.target, projectId: job.projectId };
      await this.d.db.$transaction(async (tx) => {
        await tx.lookImage.updateMany({ where, data: { status: 'failed', error: message.slice(0, 500) } });
        await publish(tx, job.projectId, 'look.updated', { failed: job.target });
      });
    }
  }

  async #references(ids: readonly string[], projectId: string, label: (row: LookRow) => string): Promise<ImageInput[]> {
    if (!ids.length) return [];
    const rows = await this.d.db.lookImage.findMany({ where: { id: { in: [...ids] }, projectId } });
    const byId = new Map(rows.map((r) => [r.id, r]));
    const out: ImageInput[] = [];
    for (const id of ids) {
      const r = byId.get(id);
      if (!r?.storageKey) continue;
      const bytes = await this.#storage().getBytes(r.storageKey, MAX_IMAGE_BYTES);
      out.push({
        label: label(r),
        mimeType: 'image/png',
        data: new Uint8Array(await downscale(bytes, REFERENCE_SIDE)),
      });
    }
    return out;
  }

  /** Approved library images for these subjects, in the given order. */
  async #approvedLibrary(projectId: string, planVersion: number, kind: 'character' | 'location', subjects: string[]) {
    const rows = await this.d.db.lookImage.findMany({
      where: { projectId, planVersion, kind, subject: { in: subjects }, status: 'approved' },
      orderBy: { version: 'desc' },
    });
    const first = new Map<string, LookRow>();
    for (const r of rows) if (!first.has(r.subject)) first.set(r.subject, r);
    return subjects.map((s) => first.get(s)).filter((r): r is LookRow => !!r);
  }

  /** Draws one image version (look.image job). Idempotent: a finished or superseded row is left alone. */
  async generate(job: ProjectJob): Promise<void> {
    const { db } = this.d;
    const row = await db.lookImage.findFirst({ where: { id: job.target ?? '', projectId: job.projectId } });
    if (!row || !ACTIVE.has(row.status)) return;
    const project = await db.project.findFirst({
      where: { id: job.projectId, tenantId: job.tenantId, deletedAt: null },
    });
    const state = project ? lookState(project) : null;
    if (!project || !state || state.planVersion !== row.planVersion) return;
    const plan = await this.#lockedPlan(project, row.planVersion);
    await db.lookImage.update({ where: { id: row.id }, data: { status: 'generating', attempts: { increment: 1 } } });
    await publish(db, project.id, 'look.updated', { kind: row.kind, subject: row.subject, status: 'generating' });

    const previous = row.comment && row.refs ? (row.refs as string[]) : [];
    const prevRefs = await this.#references(
      previous,
      project.id,
      () => 'Previous version, to change only as requested',
    );
    let brief: ImageBrief;
    let role: AgentRole;
    let size: ImageSize = '1K';
    let step: string;
    let shotId: string | null = null;
    let references: ImageInput[] = [];
    let refIds: string[] = [];

    if (row.kind === 'character') {
      const c = plan.characters.find((x) => x.characterId === row.subject);
      if (!c) throw new HttpProblem(409, 'unknown_subject', 'This character is no longer in the plan');
      brief = characterBrief({
        style: state.style,
        character: c,
        comment: row.comment,
        film: filmContext(plan),
        appearances: appearancesOf(plan, c.characterId),
      });
      role = 'illustrator';
      step = 'library_character';
    } else if (row.kind === 'location') {
      const l = plan.locations.find((x) => x.locationId === row.subject);
      if (!l) throw new HttpProblem(409, 'unknown_subject', 'This location is no longer in the plan');
      brief = locationBrief({
        style: state.style,
        location: l,
        timeOfDay: locationTimeOfDay(plan, l.locationId),
        comment: row.comment,
        film: filmContext(plan),
        scenesHere: scenesAt(plan, l.locationId),
      });
      role = 'illustrator';
      step = 'library_location';
    } else {
      const found = shotsOf(plan).find((s) => s.shot.shotId === row.subject);
      if (!found) throw new HttpProblem(409, 'unknown_subject', 'This shot is no longer in the plan');
      const ctx = shotContext(plan, found.scene, found.shot);
      shotId = found.shot.shotId;
      const chars = await this.#approvedLibrary(
        project.id,
        row.planVersion,
        'character',
        ctx.characters.map((c) => c.characterId),
      );
      const locs = await this.#approvedLibrary(project.id, row.planVersion, 'location', [ctx.location.locationId]);
      const name = (r: LookRow) =>
        r.kind === 'character'
          ? `Reference: ${plan.characters.find((c) => c.characterId === r.subject)?.name ?? r.subject} (character sheet)`
          : `Reference: ${plan.locations.find((l) => l.locationId === r.subject)?.name ?? r.subject} (location)`;
      refIds = [...chars, ...locs].map((r) => r.id);
      references = await this.#references(refIds, project.id, name);
      if (row.kind === 'panel') {
        brief = panelBrief({
          style: state.style,
          aspectRatio: plan.format.aspectRatio,
          shot: ctx,
          comment: row.comment,
        });
        role = row.quality === 'draft' ? 'storyboarder' : 'illustrator';
        step = 'storyboard_panel';
      } else {
        const panel = await db.lookImage.findFirst({
          where: {
            projectId: project.id,
            planVersion: row.planVersion,
            kind: 'panel',
            subject: row.subject,
            status: 'approved',
          },
          orderBy: { version: 'desc' },
        });
        if (!panel) throw new HttpProblem(409, 'panel_not_approved', 'This shot has no approved storyboard panel');
        const review = PanelReview.safeParse(panel.review);
        const notes = review.success && review.data.verdict !== 'approve' ? [review.data.note] : [];
        references = [
          ...references,
          ...(await this.#references([panel.id], project.id, () => 'Approved storyboard panel: keep this composition')),
        ];
        refIds = [...refIds, panel.id];
        brief = keyframeBrief({
          style: state.style,
          aspectRatio: plan.format.aspectRatio,
          shot: ctx,
          notes,
          comment: row.comment,
        });
        role = 'illustrator';
        size = '2K';
        step = 'final_keyframe';
      }
    }

    const callCtx: CallContext = {
      tenantId: project.tenantId,
      projectId: project.id,
      step,
      shotId,
      requestId: `job:${row.id}`,
    };
    const res = await this.d.gateway.generateImage(role, callCtx, {
      system: brief.system,
      prompt: brief.prompt,
      references: [...references, ...prevRefs],
      aspectRatio: brief.aspectRatio,
      size,
    });
    const img = await normaliseImage(res.value.data);
    const key = storageKeys.lookImage(
      project.tenantId,
      project.id,
      row.planVersion,
      row.kind,
      row.subject,
      row.version,
    );
    await this.#storage().putBytes(key, img.png, 'image/png');

    const sceneId = row.kind === 'panel' ? row.subject.slice(0, 3) : null;
    await db.$transaction(async (tx) => {
      const fresh = await tx.lookImage.findUnique({ where: { id: row.id } });
      if (!fresh || !ACTIVE.has(fresh.status)) return; // superseded meanwhile: keep the file, change nothing
      await tx.lookImage.update({
        where: { id: row.id },
        data: {
          status: 'ready',
          storageKey: key,
          width: img.width,
          height: img.height,
          prompt: `${brief.promptVersion}\n\n${brief.prompt}`,
          refs: [...refIds, ...previous],
          modelId: res.servedModel,
          costUsd: { increment: new Prisma.Decimal(res.costUsd.toFixed(6)) },
          error: null,
        },
      });
      if (sceneId) {
        // The last panel of a scene to finish composes and reviews the board.
        await this.d.queue.send(
          QUEUES.lookBoard,
          { tenantId: project.tenantId, projectId: project.id, target: sceneId },
          tx,
        );
      }
      await publish(tx, project.id, 'look.updated', { kind: row.kind, subject: row.subject, status: 'ready' });
    }, TX_OPTIONS);
  }

  /** Composes a scene's board from its current panels and runs the vision review (look.board job). */
  async board(job: ProjectJob): Promise<void> {
    const { db } = this.d;
    const sceneId = job.target ?? '';
    const project = await db.project.findFirst({
      where: { id: job.projectId, tenantId: job.tenantId, deletedAt: null },
    });
    const state = project ? lookState(project) : null;
    if (!project || !state) return;
    const plan = await this.#lockedPlan(project, state.planVersion);
    const sv = plan.scenes.find((s) => s.scene?.sceneId === sceneId);
    if (!sv?.scene) return;
    const scene = sv.scene;
    const rows = await db.lookImage.findMany({
      where: { projectId: project.id, planVersion: state.planVersion, kind: 'panel' },
    });
    const panels = latestBy(rows, 'panel');
    const current = scene.shots.map((s) => panels.get(s.shotId));
    // Not every panel is ready yet: the last one to finish queues this job again.
    if (current.some((p) => !p || (p.status !== 'ready' && p.status !== 'approved') || !p.storageKey)) return;
    const panelRows = current as LookRow[];
    const panelKey = panelRows.map((p) => p.id).join(',');

    const existing = await db.lookImage.findFirst({
      where: { projectId: project.id, planVersion: state.planVersion, kind: 'board', subject: sceneId },
      orderBy: { version: 'desc' },
    });
    if (
      existing &&
      boardPanelIds(existing).join(',') === panelKey &&
      !ACTIVE.has(existing.status) &&
      existing.status !== 'failed'
    ) {
      return; // this exact board is already composed and reviewed
    }
    const storage = this.#storage();
    const images = await Promise.all(panelRows.map((p) => storage.getBytes(p.storageKey!, MAX_IMAGE_BYTES)));

    let boardRow =
      existing && boardPanelIds(existing).join(',') === panelKey && existing.status !== 'superseded' ? existing : null;
    if (!boardRow) {
      const boardPanels: BoardPanel[] = scene.shots.map((shot, i) => {
        const cap = captionOf(plan, shot);
        return {
          image: images[i]!,
          shotId: shot.shotId,
          caption: `${cap.framing} · ${cap.action}`,
          dialogue: cap.dialogue,
        };
      });
      const png = await composeBoard({
        title: `${plan.title} · Scene ${sv.sceneNo} · ${scene.title}`,
        panels: boardPanels,
        aspect: aspectNumber(plan.format.aspectRatio),
      });
      const version = (existing?.version ?? 0) + 1;
      const key = storageKeys.lookImage(project.tenantId, project.id, state.planVersion, 'board', sceneId, version);
      await storage.putBytes(key, png, 'image/png');
      const meta = await normaliseImage(png).catch(() => null);
      boardRow = await db.$transaction(async (tx) => {
        if (existing && existing.status !== 'superseded' && existing.status !== 'approved') {
          await tx.lookImage.update({ where: { id: existing.id }, data: { status: 'superseded' } });
        }
        return tx.lookImage.create({
          data: {
            tenantId: project.tenantId,
            projectId: project.id,
            planVersion: state.planVersion,
            kind: 'board',
            subject: sceneId,
            version,
            status: 'generating',
            quality: panelRows[0]!.quality,
            storageKey: key,
            width: meta?.width ?? null,
            height: meta?.height ?? null,
            prompt: 'Composed in code from the panels',
            refs: panelRows.map((p) => p.id),
          },
        });
      }, TX_OPTIONS);
      await publish(db, project.id, 'look.updated', { kind: 'board', subject: sceneId, status: 'reviewing' });
    } else if (boardRow.status !== 'generating') {
      await db.lookImage.update({ where: { id: boardRow.id }, data: { status: 'generating', error: null } });
    }

    // The vision review: references for the characters and locations of this scene, then every panel.
    const ctxs = scene.shots.map((s) => shotContext(plan, scene, s));
    const charIds = [...new Set(ctxs.flatMap((c) => c.characters.map((x) => x.characterId)))];
    const locIds = [...new Set(ctxs.map((c) => c.location.locationId))];
    const lib = [
      ...(await this.#approvedLibrary(project.id, state.planVersion, 'character', charIds)),
      ...(await this.#approvedLibrary(project.id, state.planVersion, 'location', locIds)),
    ];
    const references = await this.#references(
      lib.map((r) => r.id),
      project.id,
      (r) =>
        `Reference: ${
          r.kind === 'character'
            ? (plan.characters.find((c) => c.characterId === r.subject)?.name ?? r.subject)
            : (plan.locations.find((l) => l.locationId === r.subject)?.name ?? r.subject)
        }`,
    );
    const panelInputs: ImageInput[] = await Promise.all(
      panelRows.map(async (p, i) => ({
        label: `Panel ${p.subject}`,
        mimeType: 'image/png',
        data: new Uint8Array(await downscale(images[i]!, 768)),
      })),
    );
    const shotIds = scene.shots.map((s) => s.shotId);
    const res = await reviewBoard(
      this.d.gateway,
      {
        tenantId: project.tenantId,
        projectId: project.id,
        step: 'board_review',
        shotId: `${shotIds[0]}-${shotIds.at(-1)}`,
        requestId: `job:board:${boardRow.id}`,
      },
      { scene, shots: ctxs, references, panels: panelInputs },
    );
    const finalRow = boardRow;
    await db.$transaction(async (tx) => {
      const fresh = await tx.lookImage.findUnique({ where: { id: finalRow.id } });
      if (!fresh || fresh.status !== 'generating') return;
      await tx.lookImage.update({
        where: { id: finalRow.id },
        data: {
          status: 'ready',
          review: res.value as unknown as Prisma.InputJsonValue,
          modelId: res.servedModel,
          costUsd: { increment: new Prisma.Decimal(res.costUsd.toFixed(6)) },
        },
      });
      for (const p of res.value.panels) {
        const row = panelRows.find((r) => r.subject === p.shotId);
        if (row)
          await tx.lookImage.update({ where: { id: row.id }, data: { review: p as unknown as Prisma.InputJsonValue } });
      }
      await publish(tx, project.id, 'look.updated', { kind: 'board', subject: sceneId, status: 'ready' });
    }, TX_OPTIONS);
  }
}

interface UploadClaims {
  t: string;
  p: string;
  k: 'character' | 'location';
  s: string;
  key: string;
  n: number;
  exp: number;
}

function boardPanelIds(board: LookRow): string[] {
  return Array.isArray(board.refs) ? (board.refs as string[]) : [];
}

function boardStatus(panels: PanelView[], board: LookRow | undefined, blockedBy: string | null): BoardView['status'] {
  if (board?.status === 'approved') return 'approved';
  if (blockedBy && !panels.some((p) => p.current)) return 'locked';
  if (!panels.some((p) => p.current)) return 'not_started';
  if (panels.some((p) => p.current?.status === 'failed') || board?.status === 'failed') return 'failed';
  if (panels.some((p) => !p.current || ACTIVE.has(p.current.status))) return 'drawing';
  if (!board || board.status === 'superseded' || ACTIVE.has(board.status)) return 'reviewing';
  return 'ready';
}

function emptyView(reason: string): LookView {
  return {
    planVersion: 0,
    phase: 'not_started',
    style: '',
    draftQuality: 'draft',
    library: [],
    boards: [],
    keyframes: [],
    cost: { totalUsd: 0, images: 0, approvedFinals: 0, perApprovedFinal: null, unpriced: false },
    estimates: { library: null, boardPerScene: null, keyframes: null },
    canStartBoards: false,
    canStartKeyframes: false,
    blockedBy: reason,
  };
}
