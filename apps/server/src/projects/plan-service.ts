import {
  continuityCheck,
  estimatePlan,
  planGates,
  planScenes,
  scenesForFeedback,
  validateScene,
  writeScene,
  type BreakdownContext,
  type CallContext,
  type ContinuityIssue,
  type ModelGateway,
  type ScenePlanItem,
} from '@gcu/core';
import { Prisma, type Db } from '@gcu/db';
import {
  computePlanStats,
  type Character,
  type Location,
  type PlanDecisionRequest,
  type PlanScene,
  type PlanSceneView,
  type PlanView,
  type ProjectView,
  type ShotPatchRequest,
} from '@gcu/shared';
import { projectScope, type Actor } from '../actor.js';
import { currentSignal } from '../call-scope.js';
import { publish } from '../events/bus.js';
import { QUEUES, type JobQueue, type ProjectJob } from '../jobs/queue.js';
import type { Logger } from '../logger.js';
import { HttpProblem } from '../problems.js';
import { docOf, lockProject, stale, TX_OPTIONS } from './service.js';
import {
  conversationState,
  latestStory,
  loadTurns,
  projectConfig,
  projectView,
  type ApprovedBrief,
  type ProjectRow,
} from './views.js';

type Tx = Prisma.TransactionClient;
type PlanRow = Prisma.PlanGetPayload<object>;
type SceneRow = Prisma.SceneGetPayload<object>;

export interface PlanDeps {
  db: Db;
  gateway: ModelGateway;
  queue: JobQueue;
  logger: Logger;
}

/** What a plan row's `header` holds. */
interface PlanHeader {
  title: string;
  logline: string;
  intentSummary: string[];
  format: { label: string; aspectRatio: string; fps: number };
  characters: Character[];
  locations: Location[];
  scenePlan: ScenePlanItem[];
  continuity: ContinuityIssue[];
  editedShotIds: string[];
  /** Set once every scene of this version is written and checked. */
  ready: boolean;
}

/** What a scene row's `content` holds: its plan, the written scene, and any creator feedback to apply. */
interface SceneContent {
  plan: ScenePlanItem;
  scene: PlanScene | null;
  feedback: string | null;
}

type SceneRef = { sceneNo: number; version: number };

const DONE: ReadonlySet<string> = new Set(['valid', 'invalid', 'needs_person']);

export function parseFormat(label: string): { label: string; aspectRatio: string; fps: number } {
  const m = /^([\d.]+:\d+)\s*·\s*(\d+)\s*fps/.exec(label);
  return { label, aspectRatio: m?.[1] ?? '16:9', fps: Number(m?.[2] ?? 24) };
}

function shotRange(sceneNo: number, count: number): string {
  const id = `S${String(sceneNo).padStart(2, '0')}`;
  return `${id}_SH01-${id}_SH${String(Math.max(1, count)).padStart(2, '0')}`;
}

/** The breakdown (KICKOFF.md section 4): scene plan, scenes written in parallel, checks, continuity, review and lock. */
export class PlanService {
  constructor(private readonly d: PlanDeps) {}

  #ctx(project: ProjectRow, requestId: string): CallContext {
    return { tenantId: project.tenantId, projectId: project.id, step: 'plan', requestId, signal: currentSignal() };
  }

  async #project(actor: Actor, id: string): Promise<ProjectRow> {
    const row = await this.d.db.project.findFirst({ where: { id, ...projectScope(actor), deletedAt: null } });
    if (!row) throw new HttpProblem(404, 'not_found', 'Project not found');
    return row;
  }

  /** Everything every breakdown call needs, read from the approved story, its extraction and the approved brief. */
  /**
   * Everything a breakdown call needs. Once a plan exists, its final character and location sheets (refined by the
   * planner with the creator's decisions) replace the raw extraction.
   */
  async #context(
    db: Tx | Db,
    project: ProjectRow,
    storyVersion: number,
    header?: PlanHeader,
  ): Promise<BreakdownContext> {
    const story = await db.storyVersion.findUnique({
      where: { projectId_version: { projectId: project.id, version: storyVersion } },
    });
    if (!story?.extraction) throw new HttpProblem(409, 'not_extracted', 'The story has not been read yet');
    const lines = await db.dialogueLine.findMany({
      where: { projectId: project.id, storyVersion },
      orderBy: { ord: 'asc' },
    });
    const brief = project.intentBrief as unknown as ApprovedBrief | null;
    if (!brief) throw new HttpProblem(409, 'intent_not_approved', 'Approve the film brief first');
    const config = projectConfig(project);
    const extraction = story.extraction as { characters: Character[]; locations: Location[] };
    const doc = docOf(story);
    return {
      story: doc,
      characters: header?.characters ?? extraction.characters,
      locations: header?.locations ?? extraction.locations,
      lines: lines.map((l) => ({ lineId: l.lineId, speakerId: l.speakerId, paraId: l.paraId ?? '', text: l.text })),
      intentParagraphs: brief.intentParagraphs,
      decisions: [...brief.answers, ...brief.decisions].map((a) => ({ label: a.label, value: a.value })),
      format: brief.format,
      shotMinSec: config.shotMinSec,
      shotMaxSec: config.shotMaxSec,
      language: config.language,
      targetShots: estimatePlan({
        story: doc,
        dialogueLines: lines.length,
        shotMinSec: config.shotMinSec,
        shotMaxSec: config.shotMaxSec,
        pricing: null,
      }).shots,
    };
  }

  // ---------- Jobs ----------

  /** Plans the scenes, then fans out one write job per scene in the same transaction. */
  async plan(job: ProjectJob): Promise<void> {
    const { db } = this.d;
    const project = await db.project.findFirst({
      where: { id: job.projectId, tenantId: job.tenantId, deletedAt: null },
    });
    if (!project || project.stage !== 'PLANNING') return;
    const storyVersion = Number(job.target?.replace(/^v/, ''));
    const input = await this.#context(db, project, storyVersion);
    const planned = await planScenes(this.d.gateway, this.#ctx(project, `job:${project.id}:plan`), input);
    const scenePlan = planned.scenes;
    const brief = project.intentBrief as unknown as ApprovedBrief;
    const story = input.story;

    await db.$transaction(async (tx) => {
      const locked = await lockProject(tx, project.id);
      if (locked.stage !== 'PLANNING') return;
      const last = await tx.plan.findFirst({ where: { projectId: project.id }, orderBy: { version: 'desc' } });
      const version = (last?.version ?? 0) + 1;
      const refs: SceneRef[] = [];
      for (const [i, item] of scenePlan.entries()) {
        const sceneNo = i + 1;
        const prev = await tx.scene.findFirst({
          where: { projectId: project.id, sceneNo },
          orderBy: { version: 'desc' },
        });
        const sceneVersion = (prev?.version ?? 0) + 1;
        await tx.scene.create({
          data: {
            tenantId: project.tenantId,
            projectId: project.id,
            sceneNo,
            version: sceneVersion,
            content: {
              plan: item,
              scene: null,
              feedback: null,
            } satisfies SceneContent as unknown as Prisma.InputJsonValue,
            status: 'pending',
          },
        });
        refs.push({ sceneNo, version: sceneVersion });
      }
      const header: PlanHeader = {
        title: story.title,
        logline: locked.logline ?? story.logline,
        intentSummary: brief.intentParagraphs,
        format: parseFormat(brief.format),
        characters: planned.characters,
        locations: planned.locations,
        scenePlan,
        continuity: [],
        editedShotIds: [],
        ready: false,
      };
      await tx.plan.create({
        data: {
          tenantId: project.tenantId,
          projectId: project.id,
          version,
          storyVersion,
          header: header as unknown as Prisma.InputJsonValue,
          sceneVersions: refs as unknown as Prisma.InputJsonValue,
        },
      });
      for (const ref of refs) {
        await this.d.queue.send(
          QUEUES.writeScene,
          { tenantId: project.tenantId, projectId: project.id, target: `${version}:${ref.sceneNo}:${ref.version}` },
          tx,
        );
      }
      await tx.project.update({
        where: { id: project.id },
        data: { stage: 'WRITING_SHOTS', activity: 'planning', problem: Prisma.DbNull },
      });
      await publish(tx, project.id, 'stage.changed', { stage: 'WRITING_SHOTS' });
      await publish(tx, project.id, 'scene.progress', { done: 0, total: refs.length });
    }, TX_OPTIONS);
  }

  /** Writes and checks one scene; the last scene to finish queues the finalize step. */
  async writeScene(job: ProjectJob): Promise<void> {
    const { db } = this.d;
    const [planVersion, sceneNo, sceneVersion] = (job.target ?? '').split(':').map(Number);
    const project = await db.project.findFirst({
      where: { id: job.projectId, tenantId: job.tenantId, deletedAt: null },
    });
    if (!project || project.stage !== 'WRITING_SHOTS') return;
    const row = await db.scene.findUnique({
      where: { projectId_sceneNo_version: { projectId: project.id, sceneNo: sceneNo!, version: sceneVersion! } },
    });
    const plan = await db.plan.findUnique({
      where: { projectId_version: { projectId: project.id, version: planVersion! } },
    });
    if (!row || !plan || DONE.has(row.status)) return;
    await db.scene.update({ where: { id: row.id }, data: { status: 'writing' } });

    const content = row.content as unknown as SceneContent;
    const header = plan.header as unknown as PlanHeader;
    const input = await this.#context(db, project, plan.storyVersion, header);
    const previousClosing = header.scenePlan[sceneNo! - 2]?.closing ?? null;
    const written = await writeScene(
      this.d.gateway,
      {
        ...this.#ctx(project, `job:${project.id}:scene:${sceneNo}`),
        shotId: shotRange(sceneNo!, content.plan.shotCount),
      },
      input,
      { sceneNo: sceneNo!, plan: content.plan, previousClosing },
      content.feedback,
    );
    const status = written.problems.length ? 'needs_person' : 'valid';

    await db.$transaction(async (tx) => {
      await lockProject(tx, project.id);
      await tx.scene.update({
        where: { id: row.id },
        data: {
          content: { ...content, scene: written.scene } as unknown as Prisma.InputJsonValue,
          // Style notes are kept for the record; only quality-gate problems decide the scene's status.
          validation: { problems: written.problems, warnings: written.warnings },
          attempts: row.attempts + written.attempts,
          status,
        },
      });
      const refs = plan.sceneVersions as unknown as SceneRef[];
      const rows = await tx.scene.findMany({
        where: { projectId: project.id, OR: refs.map((r) => ({ sceneNo: r.sceneNo, version: r.version })) },
        select: { status: true },
      });
      const done = rows.filter((r) => DONE.has(r.status)).length;
      await publish(tx, project.id, 'scene.progress', { done, total: refs.length });
      if (status === 'needs_person')
        await publish(tx, project.id, 'scene.failed', { sceneNo, problems: written.problems.slice(0, 5) });
      if (done === refs.length) {
        await tx.project.update({ where: { id: project.id }, data: { stage: 'VALIDATING' } });
        await this.d.queue.send(
          QUEUES.finalizePlan,
          { tenantId: project.tenantId, projectId: project.id, target: String(planVersion) },
          tx,
        );
        await publish(tx, project.id, 'stage.changed', { stage: 'VALIDATING' });
      }
    }, TX_OPTIONS);
  }

  /** The whole-plan continuity check, then review. Continuity problems are raised, never fixed silently. */
  async finalize(job: ProjectJob): Promise<void> {
    const { db } = this.d;
    const project = await db.project.findFirst({
      where: { id: job.projectId, tenantId: job.tenantId, deletedAt: null },
    });
    if (!project || project.stage !== 'VALIDATING') return;
    const plan = await db.plan.findUnique({
      where: { projectId_version: { projectId: project.id, version: Number(job.target) } },
    });
    if (!plan) return;
    const scenes = (await this.#sceneRows(db, plan))
      .map((r) => (r.content as unknown as SceneContent).scene)
      .filter((s): s is PlanScene => s !== null);
    const input = await this.#context(db, project, plan.storyVersion, plan.header as unknown as PlanHeader);
    const continuity = scenes.length
      ? await continuityCheck(this.d.gateway, this.#ctx(project, `job:${project.id}:continuity`), input, scenes)
      : [];

    await db.$transaction(async (tx) => {
      const locked = await lockProject(tx, project.id);
      if (locked.stage !== 'VALIDATING') return;
      const header = plan.header as unknown as PlanHeader;
      await tx.plan.update({
        where: { id: plan.id },
        data: { header: { ...header, continuity, ready: true } as unknown as Prisma.InputJsonValue },
      });
      await tx.project.update({
        where: { id: project.id },
        data: { stage: 'PLAN_REVIEW', activity: null, planNeedsRebuild: false },
      });
      await publish(tx, project.id, 'plan.ready', { version: plan.version });
      await publish(tx, project.id, 'stage.changed', { stage: 'PLAN_REVIEW' });
    }, TX_OPTIONS);
  }

  // ---------- Reads ----------

  async #sceneRows(db: Tx | Db, plan: PlanRow): Promise<SceneRow[]> {
    const refs = plan.sceneVersions as unknown as SceneRef[];
    const rows = await db.scene.findMany({
      where: { projectId: plan.projectId, OR: refs.map((r) => ({ sceneNo: r.sceneNo, version: r.version })) },
    });
    return refs.map((r) => rows.find((x) => x.sceneNo === r.sceneNo && x.version === r.version)!).filter(Boolean);
  }

  async get(actor: Actor, id: string, version?: number): Promise<PlanView> {
    const project = await this.#project(actor, id);
    return this.#view(project, version);
  }

  /** The plan as the export step reads it: no actor check, since jobs run on the workspace's behalf. */
  view(project: ProjectRow, version?: number): Promise<PlanView> {
    return this.#view(project, version);
  }

  async #view(project: ProjectRow, version?: number, db: Tx | Db = this.d.db): Promise<PlanView> {
    const latest = await db.plan.findFirst({ where: { projectId: project.id }, orderBy: { version: 'desc' } });
    if (!latest) throw new HttpProblem(404, 'no_plan', 'There is no shot plan yet');
    const plan =
      version === undefined || version === latest.version
        ? latest
        : await db.plan.findUnique({ where: { projectId_version: { projectId: project.id, version } } });
    if (!plan) throw new HttpProblem(404, 'not_found', `Plan version ${version} does not exist`);
    const header = plan.header as unknown as PlanHeader;
    const rows = await this.#sceneRows(db, plan);
    const lines = await db.dialogueLine.findMany({
      where: { projectId: project.id, storyVersion: plan.storyVersion },
      orderBy: { ord: 'asc' },
    });
    const config = projectConfig(project);

    const scenes: PlanSceneView[] = rows.map((r) => {
      const c = r.content as unknown as SceneContent;
      return {
        sceneNo: r.sceneNo,
        version: r.version,
        status: r.status,
        title: c.plan.title,
        timeOfDay: c.plan.timeOfDay,
        locationIds: c.plan.locationIds,
        scene: c.scene,
        problems: (r.validation as { problems?: string[] } | null)?.problems ?? [],
        attempts: r.attempts,
      };
    });
    const intent = conversationState(await loadTurns(db, project.id, 'intent'));
    const approvedStory = await db.storyVersion.findFirst({
      where: { projectId: project.id, approvedAt: { not: null } },
      orderBy: { version: 'desc' },
    });
    const latestOverall = await latestStory(db, project.id);
    const fresh =
      !project.planNeedsRebuild &&
      approvedStory?.version === plan.storyVersion &&
      latestOverall?.version === plan.storyVersion &&
      Boolean(project.intentApprovedAt && project.intentApprovedAt <= plan.createdAt);
    const gates = planGates({
      scenes: scenes.map((s) => ({ scene: s.scene, problems: s.problems })),
      lines: lines.map((l) => ({ lineId: l.lineId, speakerId: l.speakerId, text: l.text })),
      characters: header.characters,
      locations: header.locations,
      shotMinSec: config.shotMinSec,
      shotMaxSec: config.shotMaxSec,
      issuesDecided: intent.slots.filter((s) => s.issue).every((s) => s.status === 'answered'),
      fresh,
      locked: plan.status === 'locked',
    });
    const written = scenes.map((s) => s.scene).filter((s): s is PlanScene => s !== null);
    const building = header.ready
      ? null
      : { done: scenes.filter((s) => DONE.has(s.status)).length, total: scenes.length };
    return {
      version: plan.version,
      latestVersion: latest.version,
      status: plan.status,
      storyVersion: plan.storyVersion,
      title: header.title,
      logline: header.logline,
      intentSummary: header.intentSummary,
      format: header.format,
      characters: header.characters,
      locations: header.locations,
      scenes,
      dialogue: Object.fromEntries(lines.map((l) => [l.lineId, { speakerId: l.speakerId, text: l.text }])),
      stats: computePlanStats({ scenes: written }),
      gates,
      continuity: header.continuity,
      editedShotIds: header.editedShotIds,
      building,
      needsRebuild: !fresh && plan.status !== 'locked',
      approvedAt: plan.approvedAt?.toISOString() ?? null,
      lockedAt: plan.lockedAt?.toISOString() ?? null,
      createdAt: plan.createdAt.toISOString(),
    };
  }

  /** Re-queues the breakdown step that failed after its automatic retries. */
  async retry(actor: Actor, id: string): Promise<ProjectView> {
    const { db } = this.d;
    const project = await this.#project(actor, id);
    if (!project.problem) throw new HttpProblem(409, 'nothing_to_retry', 'Nothing failed on this project');
    const updated = await db.$transaction(async (tx) => {
      const locked = await lockProject(tx, project.id);
      const plan = await tx.plan.findFirst({ where: { projectId: project.id }, orderBy: { version: 'desc' } });
      const job = { tenantId: project.tenantId, projectId: project.id };
      if (locked.stage === 'PLANNING') {
        const approved = await tx.storyVersion.findFirst({
          where: { projectId: project.id, approvedAt: { not: null } },
          orderBy: { version: 'desc' },
        });
        await this.d.queue.send(QUEUES.plan, { ...job, target: `v${approved!.version}` }, tx);
      } else if (locked.stage === 'WRITING_SHOTS' && plan) {
        for (const row of await this.#sceneRows(tx, plan)) {
          if (DONE.has(row.status)) continue;
          // A scene still being written keeps its job: the exclusive queue ignores this send for it.
          await this.d.queue.send(
            QUEUES.writeScene,
            { ...job, target: `${plan.version}:${row.sceneNo}:${row.version}` },
            tx,
          );
        }
      } else if (locked.stage === 'VALIDATING' && plan) {
        await this.d.queue.send(QUEUES.finalizePlan, { ...job, target: String(plan.version) }, tx);
      } else {
        throw new HttpProblem(409, 'nothing_to_retry', 'This step cannot be retried from here');
      }
      const row = await tx.project.update({
        where: { id: project.id },
        data: { problem: Prisma.DbNull, activity: 'planning' },
      });
      await publish(tx, project.id, 'activity.changed', { activity: 'planning' });
      return row;
    }, TX_OPTIONS);
    return projectView(db, updated);
  }

  // ---------- Review ----------

  /** Edits one shot: copies that one scene into a new version and the plan into a new version that points at it. */
  async patchShot(actor: Actor, id: string, shotId: string, req: ShotPatchRequest): Promise<PlanView> {
    const { db } = this.d;
    const project = await this.#project(actor, id);
    if (project.stage === 'LOCKED' || project.stage === 'RENDERING' || project.stage === 'COMPLETED') {
      throw new HttpProblem(409, 'plan_locked', 'The plan is locked; it can no longer be edited');
    }
    if (project.stage !== 'PLAN_REVIEW') throw new HttpProblem(409, 'wrong_stage', 'The plan is not ready for review');
    const sceneNo = Number(/^S(\d{2})_SH\d{2}$/.exec(shotId)?.[1]);
    if (!sceneNo) throw new HttpProblem(422, 'invalid_shot', 'Shot IDs look like S01_SH01');

    return db.$transaction(async (tx) => {
      const locked = await lockProject(tx, project.id);
      if (locked.stage !== 'PLAN_REVIEW') throw new HttpProblem(409, 'wrong_stage', 'The plan is not ready for review');
      const plan = await tx.plan.findFirst({ where: { projectId: project.id }, orderBy: { version: 'desc' } });
      if (!plan || plan.version !== req.planVersion) {
        throw stale('stale_version', 'The plan changed since you opened it', `The latest version is ${plan?.version}.`);
      }
      if (plan.status === 'locked')
        throw new HttpProblem(409, 'plan_locked', 'The plan is locked; it can no longer be edited');
      const refs = plan.sceneVersions as unknown as SceneRef[];
      const ref = refs.find((r) => r.sceneNo === sceneNo);
      const row = ref
        ? await tx.scene.findUnique({
            where: { projectId_sceneNo_version: { projectId: project.id, sceneNo, version: ref.version } },
          })
        : null;
      const content = row?.content as unknown as SceneContent | undefined;
      const shot = content?.scene?.shots.find((s) => s.shotId === shotId);
      if (!row || !content?.scene || !shot)
        throw new HttpProblem(404, 'not_found', `Shot ${shotId} is not in this plan`);

      const { deliveries, ...fields } = req.changes;
      const dialogue = shot.dialogue.map((d, i) => {
        const change = deliveries?.find((x) => x.index === i);
        return change ? { ...d, delivery: change.delivery } : d;
      });
      if (deliveries?.some((d) => d.index >= shot.dialogue.length)) {
        throw new HttpProblem(422, 'invalid_dialogue', 'That shot has no dialogue at that position');
      }
      const edited: PlanScene = {
        ...content.scene,
        shots: content.scene.shots.map((s) => (s.shotId === shotId ? { ...s, ...fields, dialogue } : s)),
      };
      const input = await this.#context(tx, locked, plan.storyVersion, plan.header as unknown as PlanHeader);
      const problems = validateScene(edited, content.plan, input);
      const prev = await tx.scene.findFirst({
        where: { projectId: project.id, sceneNo },
        orderBy: { version: 'desc' },
      });
      const newSceneVersion = (prev?.version ?? 0) + 1;
      await tx.scene.create({
        data: {
          tenantId: project.tenantId,
          projectId: project.id,
          sceneNo,
          version: newSceneVersion,
          content: { ...content, scene: edited } as unknown as Prisma.InputJsonValue,
          validation: { problems },
          attempts: row.attempts,
          status: problems.length ? 'invalid' : 'valid',
        },
      });
      const header = plan.header as unknown as PlanHeader;
      await tx.plan.create({
        data: {
          tenantId: project.tenantId,
          projectId: project.id,
          version: plan.version + 1,
          storyVersion: plan.storyVersion,
          header: {
            ...header,
            editedShotIds: [...new Set([...header.editedShotIds, shotId])],
          } as unknown as Prisma.InputJsonValue,
          sceneVersions: refs.map((r) =>
            r.sceneNo === sceneNo ? { sceneNo, version: newSceneVersion } : r,
          ) as unknown as Prisma.InputJsonValue,
        },
      });
      await tx.project.update({ where: { id: project.id }, data: { updatedAt: new Date() } });
      await publish(tx, project.id, 'plan.ready', { version: plan.version + 1, editedShotId: shotId });
      return this.#view(locked, undefined, tx);
    }, TX_OPTIONS);
  }

  /** The planApproved checkpoint: approve locks the plan (all gates must pass); reject rewrites only the affected scenes. */
  async decide(actor: Actor, id: string, req: PlanDecisionRequest, requestId: string): Promise<ProjectView> {
    const { db } = this.d;
    const project = await this.#project(actor, id);
    if (project.stage !== 'PLAN_REVIEW')
      throw new HttpProblem(409, 'wrong_stage', 'The plan is not waiting for approval');
    const view = await this.#view(project);
    if (view.version !== req.version)
      throw stale('stale_version', 'The plan changed since you opened it', `The latest version is ${view.version}.`);

    if (req.decision === 'approve') {
      const failing = view.gates.filter((g) => g.id !== 'approved' && !g.passed);
      if (failing.length) {
        throw new HttpProblem(
          409,
          'gates_failing',
          'The plan does not pass every quality gate yet',
          undefined,
          failing.map((g) => ({ gate: g.id, label: g.label, detail: g.detail })),
        );
      }
      const updated = await db.$transaction(async (tx) => {
        const locked = await lockProject(tx, project.id);
        const plan = await tx.plan.findFirst({ where: { projectId: project.id }, orderBy: { version: 'desc' } });
        if (locked.stage !== 'PLAN_REVIEW' || plan?.version !== req.version)
          throw stale('stale_version', 'The plan changed since you opened it');
        const now = new Date();
        await tx.plan.update({ where: { id: plan.id }, data: { status: 'locked', approvedAt: now, lockedAt: now } });
        const row = await tx.project.update({ where: { id: project.id }, data: { stage: 'LOCKED', activity: null } });
        await this.d.queue.send(
          QUEUES.render,
          { tenantId: project.tenantId, projectId: project.id, target: String(plan.version) },
          tx,
        );
        await publish(tx, project.id, 'plan.locked', { version: plan.version });
        await publish(tx, project.id, 'stage.changed', { stage: 'LOCKED' });
        return row;
      }, TX_OPTIONS);
      return projectView(db, updated);
    }

    const latest = (await db.plan.findFirst({ where: { projectId: project.id }, orderBy: { version: 'desc' } }))!;
    const header = latest.header as unknown as PlanHeader;
    const affected = await scenesForFeedback(
      this.d.gateway,
      this.#ctx(project, requestId),
      header.scenePlan.map((s, i) => ({ sceneNo: i + 1, title: s.title, summary: s.summary })),
      req.comment,
    );
    const updated = await db.$transaction(async (tx) => {
      const locked = await lockProject(tx, project.id);
      const plan = await tx.plan.findFirst({ where: { projectId: project.id }, orderBy: { version: 'desc' } });
      if (locked.stage !== 'PLAN_REVIEW' || plan?.version !== req.version)
        throw stale('stale_version', 'The plan changed since you opened it');
      const refs = plan.sceneVersions as unknown as SceneRef[];
      const next: SceneRef[] = [];
      const toWrite: SceneRef[] = [];
      for (const ref of refs) {
        if (!affected.includes(ref.sceneNo)) {
          next.push(ref);
          continue;
        }
        const prev = await tx.scene.findFirst({
          where: { projectId: project.id, sceneNo: ref.sceneNo },
          orderBy: { version: 'desc' },
        });
        const version = (prev?.version ?? 0) + 1;
        await tx.scene.create({
          data: {
            tenantId: project.tenantId,
            projectId: project.id,
            sceneNo: ref.sceneNo,
            version,
            content: {
              plan: header.scenePlan[ref.sceneNo - 1]!,
              scene: null,
              feedback: req.comment,
            } satisfies SceneContent as unknown as Prisma.InputJsonValue,
            status: 'pending',
          },
        });
        next.push({ sceneNo: ref.sceneNo, version });
        toWrite.push({ sceneNo: ref.sceneNo, version });
      }
      await tx.plan.create({
        data: {
          tenantId: project.tenantId,
          projectId: project.id,
          version: plan.version + 1,
          storyVersion: plan.storyVersion,
          header: {
            ...header,
            continuity: [],
            ready: false,
            // Rewritten scenes start fresh: their earlier shot edits no longer exist.
            editedShotIds: header.editedShotIds.filter((shotId) => !affected.includes(Number(shotId.slice(1, 3)))),
          } as unknown as Prisma.InputJsonValue,
          sceneVersions: next as unknown as Prisma.InputJsonValue,
        },
      });
      for (const ref of toWrite) {
        await this.d.queue.send(
          QUEUES.writeScene,
          {
            tenantId: project.tenantId,
            projectId: project.id,
            target: `${plan.version + 1}:${ref.sceneNo}:${ref.version}`,
          },
          tx,
        );
      }
      const row = await tx.project.update({
        where: { id: project.id },
        data: { stage: 'WRITING_SHOTS', activity: 'planning' },
      });
      await publish(tx, project.id, 'stage.changed', { stage: 'WRITING_SHOTS' });
      await publish(tx, project.id, 'scene.progress', { done: next.length - toWrite.length, total: next.length });
      return row;
    }, TX_OPTIONS);
    return projectView(db, updated);
  }
}
