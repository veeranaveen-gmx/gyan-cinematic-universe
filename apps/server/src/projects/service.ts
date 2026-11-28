import { randomUUID } from 'node:crypto';
import {
  FINAL_SLOT,
  applyToStory,
  draftStory,
  editImpact,
  extractStory,
  fallbackTurn,
  followUpDef,
  followUpSlot,
  openSlot,
  finalTurn,
  irrelevantSlots,
  findParagraph,
  FORMAT_SLOT,
  matchFormat,
  isGatewayError,
  newNames,
  nextTurn,
  parseStoryText,
  proposeEdit,
  replaySlots,
  shouldStop,
  storyPlainText,
  summarizeStory,
  withParaIds,
  wordDiff,
  type CallContext,
  type GatewayConfigPort,
  type IntentContext,
  deriveIntent,
  estimatePlan,
  flagIssues,
  writeIntentSummary,
  type ModelGateway,
  type SlotDef,
  type SlotRecord,
  type StoryDoc,
} from '@gcu/core';
import { Prisma, type Db } from '@gcu/db';
import type { CreateProjectRequest, ProposeEditRequest } from '@gcu/shared';
import {
  RECOMMENDED_DEFAULTS,
  WorkspaceDefaults,
  type AcceptEditResponse,
  type BriefView,
  type Character,
  type IntentDecisionRequest,
  type Location,
  type AnswerRequest,
  type AnswerResponse,
  type ConversationView,
  type EditProposalView,
  type Flow,
  type ProjectActivity,
  type ProjectListResponse,
  type ProjectStage,
  type ProjectView,
  type RewindResponse,
  type StoryDecisionRequest,
  type StoryView,
  type UpdateProjectRequest,
} from '@gcu/shared';
import type { z } from 'zod';
import { projectScope, type Actor } from '../actor.js';
import { currentSignal, runWithSignal } from '../call-scope.js';
import { publish } from '../events/bus.js';
import { JOB_RETRY_LIMIT, QUEUES, type JobQueue, type ProjectJob } from '../jobs/queue.js';
import type { Logger } from '../logger.js';
import { HttpProblem } from '../problems.js';
import {
  buildBrief,
  conversationState,
  conversationView,
  type ApprovedBrief,
  latestStory,
  loadTurns,
  projectConfig,
  projectSummaries,
  projectView,
  slotEvents,
  storyContent,
  storyView,
  type AnswerPayload,
  type ConversationState,
  type EditPayload,
  type ProjectRow,
  type QuestionPayload,
  type StoryContent,
  type StoryRow,
  type SystemPayload,
  type TurnRow,
} from './views.js';

type Tx = Prisma.TransactionClient;
type CreateRequest = z.output<typeof CreateProjectRequest>;
type EditRequest = z.output<typeof ProposeEditRequest>;

export interface ProjectDeps {
  db: Db;
  gateway: ModelGateway;
  /** Resolves role profiles; used for the planner's prices in the plan estimate. */
  config: GatewayConfigPort;
  queue: JobQueue;
  logger: Logger;
}

const DEFAULT_TITLE = 'Untitled story';
/** Interactive writes hold the project lock briefly; model calls always happen before the transaction. */
export const TX_OPTIONS = { maxWait: 10_000, timeout: 20_000 } as const;
const STORY_CHAT_STAGES: ProjectStage[] = ['STORY_CHAT', 'STORY_REVIEW'];
/** Stages in which the story may be edited inline. */
const EDITABLE_STAGES: ProjectStage[] = [
  'STORY_CHAT',
  'STORY_REVIEW',
  'EXTRACTING',
  'INTENT_CHAT',
  'INTENT_REVIEW',
  'PLAN_REVIEW',
  'NEEDS_PERSON',
];
/** Stages that mean the story was already approved (approval reopens on edit). */
const POST_APPROVAL: ProjectStage[] = ['EXTRACTING', 'INTENT_CHAT', 'INTENT_REVIEW', 'PLAN_REVIEW', 'NEEDS_PERSON'];

export function stale(code: string, title: string, detail?: string): HttpProblem {
  return new HttpProblem(409, code, title, detail);
}

export function docOf(row: StoryRow): StoryDoc {
  const c = storyContent(row);
  return { title: c.title, logline: c.logline, scenes: c.scenes, summary: row.summary };
}

/** Serialises conversation and story writes for one project, across every process. */
export async function lockProject(tx: Tx, projectId: string): Promise<ProjectRow> {
  await tx.$executeRaw`SELECT 1 FROM projects WHERE id = ${projectId}::uuid FOR UPDATE`;
  return tx.project.findUniqueOrThrow({ where: { id: projectId } });
}

async function syncSlots(tx: Tx, project: ProjectRow, flow: Flow, slots: readonly SlotRecord[]): Promise<void> {
  // A rewind can remove follow-ups the agent had added; the table mirrors the replay exactly.
  await tx.slotState.deleteMany({
    where: { projectId: project.id, flow, slotKey: { notIn: slots.map((s) => s.slotKey) } },
  });
  for (const s of slots) {
    const data = {
      value: s.value,
      status: s.status,
      topic: s.topic,
      hint: s.hint,
      ord: s.ord,
      dependsOn: { paraIds: s.paraIds, sceneNos: s.sceneNos },
      updatedTurnId: s.updatedTurnId,
    };
    await tx.slotState.upsert({
      where: { projectId_flow_slotKey: { projectId: project.id, flow, slotKey: s.slotKey } },
      create: { tenantId: project.tenantId, projectId: project.id, flow, slotKey: s.slotKey, ...data },
      update: data,
    });
  }
}

/** Writes a question turn, preceded by skip turns for the slots it made pointless. Returns the next free seq. */
async function writeQuestion(
  tx: Tx,
  project: ProjectRow,
  flow: Flow,
  seq: number,
  next: NextQuestion,
  causedBy: string | null,
): Promise<number> {
  for (const s of next.skipped) {
    await tx.conversationTurn.create({
      data: {
        tenantId: project.tenantId,
        projectId: project.id,
        flow,
        seq: seq++,
        kind: 'skip',
        slotKey: s.slotKey,
        causedBy,
        payload: { text: `No longer needed: ${s.topic}.`, status: 'skipped' },
      },
    });
  }
  await tx.conversationTurn.create({
    data: {
      tenantId: project.tenantId,
      projectId: project.id,
      flow,
      seq: seq++,
      kind: 'question',
      slotKey: next.slotKey,
      payload: next.payload as unknown as Prisma.InputJsonValue,
      targets: next.targets,
    },
  });
  return seq;
}

function withSkips(slots: SlotRecord[], next: NextQuestion): SlotRecord[] {
  const skipped = new Set(next.skipped.map((s) => s.slotKey));
  const updated = slots.map((s) => (skipped.has(s.slotKey) ? { ...s, status: 'skipped' as const } : s));
  // Follow-ups the agent added join the slot table, open, in the order they were added.
  return [...updated, ...next.registered.map((def, i) => openSlot(def, updated.length + i))];
}

function questionPayload(
  turn: {
    question: string;
    why: string;
    chips: QuestionPayload['chips'];
    proposal: string | null;
    flag: QuestionPayload['flag'];
  },
  topic: string | null,
  done: boolean,
  fallback = false,
): QuestionPayload {
  return {
    question: turn.question,
    why: turn.why,
    chips: turn.chips,
    proposal: turn.proposal,
    flag: turn.flag,
    done,
    topic,
    ...(fallback ? { fallback } : {}),
  };
}

type NextQuestion = {
  slotKey: string;
  payload: QuestionPayload;
  targets: { paraIds: string[]; sceneNos: number[] };
  /** Open slots the model judged pointless after the last answer; written as skip turns. */
  skipped: SlotRecord[];
  /** A follow-up decision the agent added; stored with the question so replay and rewind include it. */
  registered: SlotDef[];
};

const INTENT_STAGES: ProjectStage[] = ['INTENT_CHAT', 'INTENT_REVIEW'];

export class ProjectService {
  constructor(private readonly d: ProjectDeps) {}

  #ctx(project: ProjectRow, requestId: string): CallContext {
    return { tenantId: project.tenantId, projectId: project.id, step: 'project', requestId, signal: currentSignal() };
  }

  async #project(actor: Actor, id: string): Promise<ProjectRow> {
    const row = await this.d.db.project.findFirst({ where: { id, ...projectScope(actor), deletedAt: null } });
    if (!row) throw new HttpProblem(404, 'not_found', 'Project not found');
    return row;
  }

  async #conversationView(project: ProjectRow, flow: Flow, db: Tx | Db = this.d.db): Promise<ConversationView> {
    const [turns, story] = await Promise.all([loadTurns(db, project.id, flow), latestStory(db, project.id)]);
    const config = projectConfig(project);
    return conversationView(
      flow,
      conversationState(turns),
      flow === 'story' ? config.storyTurns : config.intentTurns,
      story?.version ?? null,
    );
  }

  /**
   * The next question for a flow, or the closing checkpoint turn when the stop rule says so. In the intent chat,
   * flagged issues are always asked, even past the question cap: the creator decides every one (KICKOFF.md section 4).
   */
  async #nextQuestion(
    project: ProjectRow,
    requestId: string,
    flow: Flow,
    slots: SlotRecord[],
    asked: number,
    summary: string,
    lastAnswer: { topic: string; text: string } | null,
    changed: boolean,
    extra: { story?: StoryDoc } = {},
  ): Promise<NextQuestion> {
    const config = projectConfig(project);
    const maxTurns = flow === 'story' ? config.storyTurns : config.intentTurns;
    const closing = (skipped: SlotRecord[] = [], text: string | null = null): NextQuestion => {
      const f = finalTurn(flow, changed, text);
      return {
        slotKey: FINAL_SLOT,
        payload: questionPayload({ ...f, proposal: null, flag: null }, null, true),
        targets: { paraIds: [], sceneNos: [] },
        skipped,
        registered: [],
      };
    };
    const openIssues = slots.filter((s) => s.status === 'open' && s.issue);
    const capped = asked >= maxTurns;
    // Past the cap only issues remain to ask; everything else is left as the creator has it.
    const askable = capped
      ? slots.map((s) => (s.status === 'open' && !s.issue ? { ...s, status: 'skipped' as const } : s))
      : slots;
    if (shouldStop({ slots: askable, asked: capped && openIssues.length ? 0 : asked, maxTurns })) return closing();

    const res = await nextTurn(this.d.gateway, this.#ctx(project, requestId), {
      flow,
      summary,
      story: flow === 'story' ? extra.story : undefined,
      slots: askable,
      lastAnswer,
      chipsPerQuestion: config.chipsPerQuestion,
      questionsAllowed: Math.max(openIssues.length, maxTurns - asked),
      // A follow-up digs into the answer just given, and only while there is room left for it.
      followUpsAllowed: lastAnswer !== null && !capped && maxTurns - asked > 1,
      language: config.language,
    });
    const skipped = irrelevantSlots(res.turn, askable);
    let turn = res.turn;
    let fallback = res.fallback;
    if (turn.done) {
      if (!openIssues.length) return closing(skipped, turn.closing);
      // The model may not close the chat while an issue is undecided.
      turn = fallbackTurn(openIssues[0]!);
      fallback = true;
    }
    const registered: SlotDef[] = turn.newSlot && !fallback ? [followUpDef(turn.newSlot)] : [];
    const slot = slots.find((s) => s.slotKey === turn.slotKey) ?? followUpSlot(turn.newSlot!, slots.length);
    return {
      registered,
      slotKey: slot.slotKey,
      payload: {
        ...questionPayload(
          {
            ...turn,
            proposal: turn.proposal ?? slot.issue?.proposal ?? null,
            flag: turn.flag ?? slot.issue?.kind ?? null,
          },
          slot.topic,
          false,
          fallback,
        ),
        ...(registered.length ? { registers: registered } : {}),
      },
      targets: { paraIds: slot.paraIds, sceneNos: slot.sceneNos },
      skipped,
    };
  }

  // ---------- Projects ----------

  async list(actor: Actor): Promise<ProjectListResponse> {
    const rows = await this.d.db.project.findMany({
      where: { ...projectScope(actor), deletedAt: null },
      orderBy: { updatedAt: 'desc' },
      take: 200,
    });
    const projects = await projectSummaries(this.d.db, actor.tenantId, rows);
    const shots = projects.reduce((n, p) => n + (p.shotCount ?? 0), 0);
    const cost = projects.reduce((n, p) => n + p.costUsd, 0);
    const locked = projects.filter((p) => ['LOCKED', 'RENDERING', 'COMPLETED'].includes(p.stage)).length;
    return {
      projects,
      totals: {
        projects: projects.length,
        inProgress: projects.length - locked,
        locked,
        shotsPlanned: shots,
        avgCostPerShot: shots > 0 ? Math.round((cost / shots) * 1e6) / 1e6 : null,
      },
    };
  }

  /** A cheap existence and ownership check (e.g. before opening an event stream). */
  async assertExists(actor: Actor, id: string): Promise<void> {
    await this.#project(actor, id);
  }

  async get(actor: Actor, id: string): Promise<ProjectView> {
    return projectView(this.d.db, await this.#project(actor, id));
  }

  async create(actor: Actor, req: CreateRequest): Promise<ProjectView> {
    const { db } = this.d;
    // The same file attached twice is one upload.
    const uploadIds = [...new Set(req.inputs.flatMap((i) => (i.kind === 'upload' ? [i.uploadId] : [])))];
    const uploads = uploadIds.length
      ? await db.upload.findMany({
          where: { id: { in: uploadIds }, tenantId: actor.tenantId, createdBy: actor.userId },
        })
      : [];
    for (const id of uploadIds) {
      const u = uploads.find((x) => x.id === id);
      if (!u) throw new HttpProblem(422, 'upload_not_found', 'One of the files was not found; upload it again');
      if (u.status !== 'ready') throw new HttpProblem(422, 'upload_not_ready', `${u.fileName} is not processed yet`);
      if (u.projectId) throw new HttpProblem(422, 'upload_in_use', `${u.fileName} already belongs to a project`);
    }

    const inputs = req.inputs.map((input, ord) => {
      if (input.kind === 'upload') {
        const u = uploads.find((x) => x.id === input.uploadId)!;
        return {
          kind: u.kind,
          storageKey: u.storageKey,
          fileName: u.fileName,
          sizeBytes: u.sizeBytes,
          extractedText: u.extractedText,
          isIntentEvidence: input.isIntentEvidence ?? u.kind === 'audio',
          uploadId: u.id,
          ord,
        };
      }
      return {
        kind: input.kind,
        fileName: input.kind === 'text' ? (input.fileName ?? null) : null,
        extractedText: input.text,
        isIntentEvidence: input.kind === 'text' ? input.isIntentEvidence : false,
        ord,
      };
    });

    const settings = await db.workspaceSettings.findUnique({ where: { tenantId: actor.tenantId } });
    const defaults = WorkspaceDefaults.safeParse(settings?.defaults);
    const config = { ...(defaults.success ? defaults.data : RECOMMENDED_DEFAULTS), format: req.format };

    let title = req.title?.trim() || '';
    if (!title && req.entryPath === 'story') {
      const first = inputs.find((i) => !i.isIntentEvidence && i.kind !== 'idea' && i.extractedText);
      title = (first?.extractedText && parseStoryText(first.extractedText).title) || '';
    }
    const activity: ProjectActivity = req.entryPath === 'idea' ? 'drafting' : 'ingesting';

    const project = await db.$transaction(async (tx) => {
      const row = await tx.project.create({
        data: {
          tenantId: actor.tenantId,
          ownerId: actor.userId,
          title: title || DEFAULT_TITLE,
          entryPath: req.entryPath,
          detailLevel: req.detailLevel,
          configSnapshot: config as unknown as Prisma.InputJsonValue,
          stage: 'INTAKE',
          activity,
        },
      });
      await tx.input.createMany({ data: inputs.map((i) => ({ ...i, tenantId: actor.tenantId, projectId: row.id })) });
      if (uploadIds.length) {
        const linked = await tx.upload.updateMany({
          where: { id: { in: uploadIds }, tenantId: actor.tenantId, projectId: null },
          data: { projectId: row.id },
        });
        if (linked.count !== uploadIds.length)
          throw new HttpProblem(409, 'upload_in_use', 'A file was used by another project meanwhile');
      }
      await this.d.queue.send(QUEUES.ingest, { tenantId: actor.tenantId, projectId: row.id }, tx);
      return row;
    }, TX_OPTIONS);
    return projectView(db, project);
  }

  async update(actor: Actor, id: string, patch: UpdateProjectRequest): Promise<ProjectView> {
    const project = await this.#project(actor, id);
    const config = {
      ...(project.configSnapshot as object),
      ...(patch.format !== undefined ? { format: patch.format } : {}),
    };
    const row = await this.d.db.project.update({
      where: { id: project.id },
      data: {
        ...(patch.title ? { title: patch.title } : {}),
        ...(patch.detailLevel ? { detailLevel: patch.detailLevel } : {}),
        configSnapshot: config as Prisma.InputJsonValue,
      },
    });
    return projectView(this.d.db, row);
  }

  /**
   * Deletes a project for the workspace (a soft delete: data stays recoverable for the retention period and is
   * audited). Background jobs for it stop at their next step, because every job skips deleted projects.
   */
  async remove(actor: Actor, id: string): Promise<void> {
    const project = await this.#project(actor, id);
    await this.d.db.$transaction(async (tx) => {
      await lockProject(tx, project.id);
      await tx.project.update({ where: { id: project.id }, data: { deletedAt: new Date(), activity: null } });
      await tx.auditLog.create({
        data: {
          tenantId: project.tenantId,
          actorId: actor.userId,
          action: 'project.delete',
          target: `project:${project.id}`,
          diff: { title: project.title, stage: project.stage },
        },
      });
      await publish(tx, project.id, 'project.deleted', {});
    }, TX_OPTIONS);
  }

  /** Re-queues the step that failed after its automatic retries. */
  async retry(actor: Actor, id: string): Promise<ProjectView> {
    const project = await this.#project(actor, id);
    if (!project.problem) throw new HttpProblem(409, 'nothing_to_retry', 'Nothing failed on this project');
    const story = project.stage === 'EXTRACTING' ? await latestStory(this.d.db, project.id) : null;
    // Extraction is saved before the intent step starts, so a failure after it only reruns the intent step.
    const queue =
      project.stage === 'INTAKE'
        ? QUEUES.ingest
        : project.stage === 'EXTRACTING'
          ? story?.extraction
            ? QUEUES.intent
            : QUEUES.extract
          : null;
    if (!queue) throw new HttpProblem(409, 'nothing_to_retry', 'This step cannot be retried from here');
    const row = await this.d.db.$transaction(async (tx) => {
      const updated = await tx.project.update({
        where: { id: project.id },
        data: {
          problem: Prisma.DbNull,
          activity:
            queue === QUEUES.ingest
              ? project.entryPath === 'idea'
                ? 'drafting'
                : 'ingesting'
              : queue === QUEUES.intent
                ? 'preparing_intent'
                : 'extracting',
        },
      });
      await this.d.queue.send(
        queue,
        { tenantId: project.tenantId, projectId: project.id, ...(story ? { target: `v${story.version}` } : {}) },
        tx,
      );
      await publish(tx, project.id, 'activity.changed', { activity: updated.activity });
      return updated;
    });
    return projectView(this.d.db, row);
  }

  // ---------- Background jobs ----------

  /** Runs a job, recording a problem for a person once its automatic retries are used up (KICKOFF.md section 4). */
  async runJob(
    name: string,
    job: ProjectJob,
    retryCount: number,
    run: () => Promise<void>,
    signal?: AbortSignal,
  ): Promise<void> {
    try {
      await (signal ? runWithSignal(signal, run) : run());
    } catch (e) {
      // The job expired (or the worker is stopping): pg-boss retries it; it is not a failure for a person yet.
      if (signal?.aborted) throw e;
      const permanent = isGatewayError(e) && !e.retryable && !e.failover;
      if (!permanent && retryCount < JOB_RETRY_LIMIT) throw e;
      const message = isGatewayError(e)
        ? e.message
        : e instanceof HttpProblem
          ? e.body.title
          : 'Something went wrong on our side';
      const code = isGatewayError(e) ? e.kind : e instanceof HttpProblem ? e.body.code : 'internal_error';
      this.d.logger.error({ err: e, job: name, projectId: job.projectId, retryCount }, 'project job failed');
      await this.d.db.$transaction(async (tx) => {
        await tx.project.update({
          where: { id: job.projectId },
          data: { activity: null, problem: { code, message, at: new Date().toISOString() } },
        });
        await publish(tx, job.projectId, 'error', { code, message });
      });
    }
  }

  async ingest(job: ProjectJob): Promise<void> {
    const { db } = this.d;
    const project = await db.project.findFirst({
      where: { id: job.projectId, tenantId: job.tenantId, deletedAt: null },
    });
    // Idempotent: a repeated or late job finds the project already past intake and does nothing.
    if (!project || project.stage !== 'INTAKE') return;
    const config = projectConfig(project);
    const inputs = await db.input.findMany({ where: { projectId: project.id }, orderBy: { ord: 'asc' } });
    const evidence = inputs.filter((i) => i.isIntentEvidence && i.extractedText).map((i) => i.extractedText!);
    const material = inputs.filter((i) => !i.isIntentEvidence && i.extractedText).map((i) => i.extractedText!);
    const requestId = `job:${project.id}:ingest`;

    if (project.entryPath === 'idea') {
      const draft = await draftStory(
        this.d.gateway,
        { ...this.#ctx(project, requestId), step: 'story_draft' },
        {
          idea: material.join('\n\n'),
          evidence,
          language: config.language,
        },
      );
      const systemId = randomUUID();
      const slots = replaySlots([{ kind: 'register', turnId: systemId, slots: draft.slots }]);
      const first = await this.#nextQuestion(project, requestId, 'story', slots, 0, draft.story.summary, null, false, {
        story: draft.story,
      });
      const n = draft.story.scenes.length;
      const opening = `I’ve drafted ${n === 1 ? 'a short scene' : `${n} short scenes`} from your idea. ${n === 1 ? 'It’s' : 'They’re'} on the left. A few quick questions and it’s ready.`;
      const firstStage: ProjectStage = first.slotKey === FINAL_SLOT ? 'STORY_REVIEW' : 'STORY_CHAT';

      await db.$transaction(async (tx) => {
        const locked = await lockProject(tx, project.id);
        if (locked.stage !== 'INTAKE') return;
        const content: StoryContent = {
          title: draft.story.title,
          logline: draft.story.logline,
          scenes: draft.story.scenes,
        };
        await tx.storyVersion.create({
          data: {
            tenantId: project.tenantId,
            projectId: project.id,
            version: 1,
            content: content as unknown as Prisma.InputJsonValue,
            summary: draft.story.summary,
            source: 'draft',
          },
        });
        await tx.conversationTurn.create({
          data: {
            id: systemId,
            tenantId: project.tenantId,
            projectId: project.id,
            flow: 'story',
            seq: 0,
            kind: 'system',
            payload: { text: opening, slots: draft.slots } satisfies SystemPayload as unknown as Prisma.InputJsonValue,
          },
        });
        await tx.conversationTurn.create({
          data: {
            tenantId: project.tenantId,
            projectId: project.id,
            flow: 'story',
            seq: 1,
            kind: 'question',
            slotKey: first.slotKey,
            payload: first.payload as unknown as Prisma.InputJsonValue,
            targets: first.targets,
          },
        });
        await syncSlots(tx, locked, 'story', slots);
        await tx.project.update({
          where: { id: project.id },
          data: {
            stage: firstStage,
            activity: null,
            problem: Prisma.DbNull,
            logline: draft.story.logline,
            ...(locked.title === DEFAULT_TITLE ? { title: draft.story.title } : {}),
          },
        });
        await publish(tx, project.id, 'story.version', { version: 1 });
        await publish(tx, project.id, 'stage.changed', { stage: firstStage });
      }, TX_OPTIONS);
      return;
    }

    const parsed = parseStoryText(material.join('\n\n'));
    if (parsed.scenes.length === 0) {
      throw new HttpProblem(422, 'empty_story', 'We could not find any story text in what you added');
    }
    await db.$transaction(async (tx) => {
      const locked = await lockProject(tx, project.id);
      if (locked.stage !== 'INTAKE') return;
      const content: StoryContent = {
        title: locked.title !== DEFAULT_TITLE ? locked.title : (parsed.title ?? DEFAULT_TITLE),
        logline: parsed.preamble[0] ?? '',
        scenes: withParaIds(parsed.scenes),
      };
      // The finished-story path has no story chat: the creator's text is the approved story (KICKOFF.md section 4).
      await tx.storyVersion.create({
        data: {
          tenantId: project.tenantId,
          projectId: project.id,
          version: 1,
          content: content as unknown as Prisma.InputJsonValue,
          source: 'draft',
          approvedAt: new Date(),
        },
      });
      await tx.project.update({
        where: { id: project.id },
        data: { stage: 'EXTRACTING', activity: 'extracting', problem: Prisma.DbNull, title: content.title },
      });
      await this.d.queue.send(QUEUES.extract, { tenantId: project.tenantId, projectId: project.id, target: 'v1' }, tx);
      await publish(tx, project.id, 'story.version', { version: 1 });
      await publish(tx, project.id, 'stage.changed', { stage: 'EXTRACTING' });
    }, TX_OPTIONS);
  }

  async extract(job: ProjectJob): Promise<void> {
    const { db } = this.d;
    const project = await db.project.findFirst({
      where: { id: job.projectId, tenantId: job.tenantId, deletedAt: null },
    });
    if (!project || project.stage !== 'EXTRACTING') return;
    const version = Number(job.target?.replace(/^v/, ''));
    const story = await db.storyVersion.findUnique({
      where: { projectId_version: { projectId: project.id, version } },
    });
    if (!story) return;
    const config = projectConfig(project);
    const result = await extractStory(
      this.d.gateway,
      this.#ctx(project, `job:${project.id}:extract`),
      docOf(story),
      config.language,
    );

    await db.$transaction(async (tx) => {
      const locked = await lockProject(tx, project.id);
      const latest = await latestStory(tx, project.id);
      // A story edit during extraction made this result stale; the edit reopened approval instead.
      if (locked.stage !== 'EXTRACTING' || latest?.version !== version) return;
      const content = storyContent(story);
      await tx.storyVersion.update({
        where: { id: story.id },
        data: {
          extraction: {
            characters: result.characters,
            locations: result.locations,
          } as unknown as Prisma.InputJsonValue,
          summary: story.summary || result.summary,
          content: { ...content, logline: content.logline || result.logline } as unknown as Prisma.InputJsonValue,
        },
      });
      await tx.dialogueLine.deleteMany({ where: { projectId: project.id, storyVersion: version } });
      await tx.dialogueLine.createMany({
        data: result.lines.map((l, ord) => ({
          tenantId: project.tenantId,
          projectId: project.id,
          storyVersion: version,
          lineId: l.lineId,
          speakerId: l.speakerId,
          paraId: l.paraId,
          text: l.text,
          ord,
        })),
      });
      await tx.project.update({
        where: { id: project.id },
        data: { activity: 'preparing_intent', problem: Prisma.DbNull, logline: result.logline },
      });
      await this.d.queue.send(
        QUEUES.intent,
        { tenantId: project.tenantId, projectId: project.id, target: `v${version}` },
        tx,
      );
      await publish(tx, project.id, 'activity.changed', { activity: 'preparing_intent' });
    }, TX_OPTIONS);
  }

  /**
   * Opens the intent chat: derives what the story and notes already settle, scans for issues, and asks the first
   * question. When the chat already exists (the story was edited and re-approved), it only asks again what the edit
   * reopened.
   */
  async prepareIntent(job: ProjectJob): Promise<void> {
    const { db } = this.d;
    const project = await db.project.findFirst({
      where: { id: job.projectId, tenantId: job.tenantId, deletedAt: null },
    });
    if (!project || project.stage !== 'EXTRACTING') return;
    const version = Number(job.target?.replace(/^v/, ''));
    const story = await db.storyVersion.findUnique({
      where: { projectId_version: { projectId: project.id, version } },
    });
    if (!story?.extraction) return;
    const requestId = `job:${project.id}:intent`;
    const existing = conversationState(await loadTurns(db, project.id, 'intent'));

    if (existing.turns.length > 0) {
      const next = existing.open
        ? null
        : await this.#nextQuestion(
            project,
            requestId,
            'intent',
            existing.slots,
            existing.asked,
            story.summary,
            null,
            false,
          );
      await db.$transaction(async (tx) => {
        const locked = await lockProject(tx, project.id);
        if (locked.stage !== 'EXTRACTING' || (await latestStory(tx, project.id))?.version !== version) return;
        const fresh = conversationState(await loadTurns(tx, project.id, 'intent'));
        if (next) await writeQuestion(tx, locked, 'intent', fresh.nextSeq, next, null);
        await syncSlots(tx, locked, 'intent', next ? withSkips(fresh.slots, next) : fresh.slots);
        const closing = (fresh.open?.slotKey ?? next?.slotKey) === FINAL_SLOT;
        await tx.project.update({
          where: { id: project.id },
          data: { stage: closing ? 'INTENT_REVIEW' : 'INTENT_CHAT', activity: null, problem: Prisma.DbNull },
        });
        await publish(tx, project.id, 'stage.changed', { stage: closing ? 'INTENT_REVIEW' : 'INTENT_CHAT' });
      }, TX_OPTIONS);
      return;
    }

    const config = projectConfig(project);
    const extraction = story.extraction as { characters: Character[]; locations: Location[] };
    const inputs = await db.input.findMany({
      where: { projectId: project.id, isIntentEvidence: true },
      orderBy: { ord: 'asc' },
    });
    const evidence = inputs.map((i) => i.extractedText).filter((t): t is string => Boolean(t));
    const input: IntentContext = {
      story: docOf(story),
      characters: extraction.characters,
      locations: extraction.locations,
      evidence,
      format: config.format,
      language: config.language,
    };
    const ctx = this.#ctx(project, requestId);
    const derived = await deriveIntent(this.d.gateway, ctx, input);
    const issues = await flagIssues(this.d.gateway, ctx, input, derived.knownFacts);
    const defs = [...derived.slots, ...issues];
    const systemId = randomUUID();
    const slots = replaySlots([{ kind: 'register', turnId: systemId, slots: defs }]);
    const first = await this.#nextQuestion(project, requestId, 'intent', slots, 0, story.summary, null, false);
    const read = evidence.length ? 'your story and your notes' : 'your story';
    const opening = derived.knownFacts.length
      ? `I’ve read ${read}. Here’s what I already know; I just need a few more things, and each question depends on your last answer.`
      : `I’ve read ${read}. A few questions about how the film should look and feel; each one depends on your last answer.`;

    await db.$transaction(async (tx) => {
      const locked = await lockProject(tx, project.id);
      if (locked.stage !== 'EXTRACTING' || (await latestStory(tx, project.id))?.version !== version) return;
      const payload: SystemPayload = {
        text: opening,
        slots: defs,
        knownFacts: derived.knownFacts,
        intentParagraphs: derived.intentParagraphs,
      };
      await tx.conversationTurn.create({
        data: {
          id: systemId,
          tenantId: project.tenantId,
          projectId: project.id,
          flow: 'intent',
          seq: 0,
          kind: 'system',
          payload: payload as unknown as Prisma.InputJsonValue,
        },
      });
      await writeQuestion(tx, locked, 'intent', 1, first, null);
      await syncSlots(tx, locked, 'intent', withSkips(slots, first));
      const stage = first.slotKey === FINAL_SLOT ? 'INTENT_REVIEW' : 'INTENT_CHAT';
      await tx.project.update({ where: { id: project.id }, data: { stage, activity: null, problem: Prisma.DbNull } });
      await publish(tx, project.id, 'stage.changed', { stage });
    }, TX_OPTIONS);
  }

  // ---------- Intent ----------

  async brief(actor: Actor, id: string): Promise<BriefView> {
    const project = await this.#project(actor, id);
    return this.#brief(project);
  }

  async #brief(project: ProjectRow): Promise<BriefView> {
    const { db } = this.d;
    const config = projectConfig(project);
    const [turns, story, profile] = await Promise.all([
      loadTurns(db, project.id, 'intent'),
      latestStory(db, project.id),
      this.d.config.resolveProfile(project.tenantId, 'planner'),
    ]);
    const lines = story
      ? await db.dialogueLine.count({ where: { projectId: project.id, storyVersion: story.version } })
      : 0;
    const estimate = story
      ? estimatePlan({
          story: docOf(story),
          dialogueLines: lines,
          shotMinSec: config.shotMinSec,
          shotMaxSec: config.shotMaxSec,
          pricing: profile?.primary.pricing ?? null,
        })
      : { shots: 0, runningTimeSec: 0, usd: null, seconds: 0 };
    return buildBrief(project, conversationState(turns), config.intentTurns, estimate);
  }

  /** The intentApproved checkpoint: approve to build the shot plan, or add a note to the brief. */
  async decideIntent(actor: Actor, id: string, req: IntentDecisionRequest, requestId: string): Promise<ProjectView> {
    const { db } = this.d;
    const project = await this.#project(actor, id);
    if (!INTENT_STAGES.includes(project.stage))
      throw new HttpProblem(409, 'wrong_stage', 'The brief is not waiting for approval');
    const state = conversationState(await loadTurns(db, project.id, 'intent'));

    if (req.decision === 'reject') {
      const updated = await db.$transaction(async (tx) => {
        const locked = await lockProject(tx, project.id);
        const fresh = conversationState(await loadTurns(tx, project.id, 'intent'));
        await tx.conversationTurn.create({
          data: {
            tenantId: project.tenantId,
            projectId: project.id,
            flow: 'intent',
            seq: fresh.nextSeq,
            kind: 'system',
            payload: {
              text: `Added to the brief: “${req.comment}”`,
              note: req.comment,
            } satisfies SystemPayload as unknown as Prisma.InputJsonValue,
          },
        });
        await publish(tx, project.id, 'flow.changed', { flow: 'intent' });
        return locked;
      }, TX_OPTIONS);
      return projectView(db, updated);
    }

    if (state.open?.slotKey !== FINAL_SLOT) {
      throw new HttpProblem(
        409,
        'intent_not_finished',
        'Finish the questions first',
        'Every flagged issue needs your decision.',
      );
    }
    const config = projectConfig(project);
    if (!config.format) throw new HttpProblem(409, 'format_needed', 'Choose a format before building the shot plan');
    const story = (await latestStory(db, project.id))!;
    const brief = buildBrief(project, state, config.intentTurns, {
      shots: 0,
      runningTimeSec: 0,
      usd: null,
      seconds: 0,
    });
    const answered = (rows: BriefView['fromChat']) =>
      rows
        .filter((r) => r.status === 'answered' && r.value)
        .map((r) => ({ slotKey: r.slotKey, label: r.label, value: r.value! }));
    const answers = answered(brief.fromChat);
    const decisions = answered(brief.decisions);
    const intentParagraphs = await writeIntentSummary(this.d.gateway, this.#ctx(project, requestId), {
      story: docOf(story),
      knownFacts: brief.knownFacts,
      answers,
      decisions,
      notes: brief.notes,
      language: config.language,
    });
    const approved: ApprovedBrief = {
      intentParagraphs,
      knownFacts: brief.knownFacts,
      answers,
      decisions,
      notes: brief.notes,
      format: config.format,
    };

    const updated = await db.$transaction(async (tx) => {
      const locked = await lockProject(tx, project.id);
      const fresh = conversationState(await loadTurns(tx, project.id, 'intent'));
      if (!INTENT_STAGES.includes(locked.stage) || fresh.open?.id !== state.open!.id) {
        throw stale('stale_turn', 'The brief changed in another tab', 'Refresh and approve again.');
      }
      const row = await tx.project.update({
        where: { id: project.id },
        data: {
          intentBrief: approved as unknown as Prisma.InputJsonValue,
          intentApprovedAt: new Date(),
          stage: 'PLANNING',
          activity: 'planning',
          problem: Prisma.DbNull,
        },
      });
      await this.d.queue.send(
        QUEUES.plan,
        { tenantId: project.tenantId, projectId: project.id, target: `v${story.version}` },
        tx,
      );
      await publish(tx, project.id, 'stage.changed', { stage: 'PLANNING' });
      return row;
    }, TX_OPTIONS);
    return projectView(db, updated);
  }

  // ---------- Story ----------

  async story(actor: Actor, id: string, version?: number): Promise<StoryView> {
    const project = await this.#project(actor, id);
    const latest = await latestStory(this.d.db, project.id);
    if (!latest) throw new HttpProblem(404, 'no_story', 'The story is not ready yet');
    if (version === undefined || version === latest.version) return storyView(latest, latest.version);
    const row = await this.d.db.storyVersion.findUnique({
      where: { projectId_version: { projectId: project.id, version } },
    });
    if (!row) throw new HttpProblem(404, 'not_found', `Version ${version} does not exist`);
    return storyView(row, latest.version);
  }

  async conversation(actor: Actor, id: string, flow: Flow): Promise<ConversationView> {
    return this.#conversationView(await this.#project(actor, id), flow);
  }

  async answer(actor: Actor, id: string, flow: Flow, req: AnswerRequest, requestId: string): Promise<AnswerResponse> {
    const { db } = this.d;
    const project = await this.#project(actor, id);
    const stages = flow === 'story' ? STORY_CHAT_STAGES : INTENT_STAGES;
    if (!stages.includes(project.stage)) {
      throw new HttpProblem(
        409,
        'wrong_stage',
        flow === 'story' ? 'The story chat is closed' : 'The intent chat is not open',
      );
    }
    const config = projectConfig(project);
    const [turns, storyRow] = await Promise.all([loadTurns(db, project.id, flow), latestStory(db, project.id)]);
    if (!storyRow) throw new HttpProblem(409, 'no_story', 'The story is not ready yet');
    const state = conversationState(turns);
    if (!state.open || state.open.id !== req.turnId) {
      throw stale('stale_turn', 'This question was already answered', 'Refresh to see the latest conversation.');
    }
    const open = state.open;
    const q = open.payload as unknown as QuestionPayload;
    let chipIndex: number | null = null;
    let text: string;
    let value: string;
    if (req.chipIndex !== undefined) {
      const chip = q.chips[req.chipIndex];
      if (!chip) throw new HttpProblem(422, 'invalid_chip', 'That answer is not one of the options');
      if (chip.action) throw new HttpProblem(422, 'use_action', `“${chip.label}” is an action, not an answer`);
      chipIndex = req.chipIndex;
      text = chip.label;
      value = chip.value === '@proposal' ? (q.proposal ?? chip.label) : chip.value || chip.label;
      // "keep" means "leave the story as written" and only the story chat acts on it; in the brief, record the answer.
      if (flow === 'intent' && value.trim().toLowerCase() === 'keep') value = chip.label;
    } else {
      text = value = req.text!;
    }

    await publish(db, project.id, 'turn.typing', { flow });
    const isFinal = open.slotKey === FINAL_SLOT;
    const slot = state.slots.find((s) => s.slotKey === open.slotKey) ?? null;
    const ctx = this.#ctx(project, requestId);
    // Story answers change the story; intent answers only record the creator's decision.
    const applied =
      flow === 'story' && value.trim().toLowerCase() !== 'keep'
        ? await applyToStory(this.d.gateway, ctx, {
            story: docOf(storyRow),
            decision: value,
            topic: slot?.topic ?? null,
            targetParaIds: slot?.paraIds ?? [],
            language: config.language,
          })
        : null;
    const changed = applied && applied.changedParaIds.length > 0 ? applied : null;
    const format = flow === 'intent' && open.slotKey === FORMAT_SLOT ? matchFormat(value) : null;

    const answerId = randomUUID();
    const slotsAfter = isFinal
      ? state.slots
      : replaySlots([...slotEventsWith(state), { kind: 'answer', turnId: answerId, slotKey: open.slotKey!, value }]);
    const askedAfter = state.asked + (isFinal ? 0 : 1);
    const summary = changed?.summary ?? storyRow.summary;
    const next = await this.#nextQuestion(
      project,
      requestId,
      flow,
      slotsAfter,
      // A change asked for at the closing turn never reopens the questions.
      isFinal ? Number.MAX_SAFE_INTEGER : askedAfter,
      summary,
      isFinal ? null : { topic: slot?.topic ?? '', text: value },
      isFinal || Boolean(changed),
      { story: changed ? { ...docOf(storyRow), scenes: changed.scenes, summary } : docOf(storyRow) },
    );
    const finalSlots = withSkips(slotsAfter, next);

    const result = await db.$transaction(async (tx) => {
      const locked = await lockProject(tx, project.id);
      const fresh = conversationState(await loadTurns(tx, project.id, flow));
      const latest = await latestStory(tx, project.id);
      if (fresh.open?.id !== open.id || latest?.version !== storyRow.version || !stages.includes(locked.stage)) {
        throw stale(
          'stale_turn',
          'The conversation moved on in another tab',
          'Refresh to see the latest conversation.',
        );
      }
      let newStory: StoryRow | null = null;
      if (changed) {
        newStory = await tx.storyVersion.create({
          data: {
            tenantId: project.tenantId,
            projectId: project.id,
            version: storyRow.version + 1,
            parentVersion: storyRow.version,
            content: { ...storyContent(storyRow), scenes: changed.scenes } as unknown as Prisma.InputJsonValue,
            summary: changed.summary,
            source: 'turn',
            sourceTurnId: answerId,
          },
        });
      }
      const answer: AnswerPayload = {
        replyTo: open.id,
        chipIndex,
        text,
        value,
        storyVersionBefore: storyRow.version,
        storyVersionAfter: newStory?.version ?? storyRow.version,
        changedParaIds: changed?.changedParaIds ?? [],
      };
      await tx.conversationTurn.create({
        data: {
          id: answerId,
          tenantId: project.tenantId,
          projectId: project.id,
          flow,
          seq: fresh.nextSeq,
          kind: 'answer',
          slotKey: open.slotKey,
          payload: answer as unknown as Prisma.InputJsonValue,
          targets: { paraIds: changed?.changedParaIds ?? [], sceneNos: [] },
        },
      });
      await writeQuestion(tx, locked, flow, fresh.nextSeq + 1, next, answerId);
      await syncSlots(tx, locked, flow, finalSlots);
      const closing = next.slotKey === FINAL_SLOT;
      await tx.project.update({
        where: { id: project.id },
        data: {
          stage:
            flow === 'story' ? (closing ? 'STORY_REVIEW' : 'STORY_CHAT') : closing ? 'INTENT_REVIEW' : 'INTENT_CHAT',
          ...(format
            ? { configSnapshot: { ...(locked.configSnapshot as object), format } as Prisma.InputJsonValue }
            : {}),
        },
      });
      await publish(tx, project.id, 'turn.created', { flow });
      if (newStory) await publish(tx, project.id, 'story.version', { version: newStory.version });
      if (flow === 'intent') await publish(tx, project.id, 'flow.changed', { flow, slotKey: open.slotKey });
      return { newStory, locked };
    }, TX_OPTIONS);

    const latestVersion = result.newStory?.version ?? storyRow.version;
    return {
      conversation: await this.#conversationView(result.locked, flow),
      story: result.newStory ? storyView(result.newStory, latestVersion) : null,
      changedParaIds: changed?.changedParaIds ?? [],
    };
  }

  /** "Change answer" on a question or "Undo edit": supersede from that point, restore the story, ask again. */
  async rewind(actor: Actor, id: string, flow: Flow, turnId: string, requestId: string): Promise<RewindResponse> {
    const { db } = this.d;
    const project = await this.#project(actor, id);
    const stages = flow === 'story' ? STORY_CHAT_STAGES : INTENT_STAGES;
    if (!stages.includes(project.stage)) {
      throw new HttpProblem(
        409,
        'wrong_stage',
        flow === 'story' ? 'The story chat is closed' : 'The intent chat is not open',
      );
    }
    const turns = await loadTurns(db, project.id, flow);
    const state = conversationState(turns);
    const target = state.turns.find((t) => t.id === turnId);
    if (!target) throw stale('stale_turn', 'That turn is no longer in the conversation');

    let cut: TurnRow;
    let restoreVersion: number | null;
    if (target.kind === 'edit') {
      cut = target;
      restoreVersion = (target.payload as unknown as EditPayload).storyVersionBefore;
    } else {
      const questionId = target.kind === 'answer' ? (target.payload as unknown as AnswerPayload).replyTo : target.id;
      const answer = state.turns.find(
        (t) => t.kind === 'answer' && (t.payload as unknown as AnswerPayload).replyTo === questionId,
      );
      if (!answer) throw new HttpProblem(409, 'not_answered', 'That question has not been answered yet');
      cut = answer;
      // Only story answers change the story; rewinding the intent chat never touches it.
      restoreVersion = flow === 'story' ? (answer.payload as unknown as AnswerPayload).storyVersionBefore : null;
    }

    const kept = turns.filter((t) => t.seq < cut.seq);
    const after = conversationState(kept);
    const storyRow = (await latestStory(db, project.id))!;
    const restored =
      restoreVersion && restoreVersion !== storyRow.version
        ? await db.storyVersion.findUnique({
            where: { projectId_version: { projectId: project.id, version: restoreVersion } },
          })
        : null;
    const summary = restored?.summary ?? storyRow.summary;
    // After undoing an edit, the conversation may need a fresh question.
    const next = after.open
      ? null
      : await this.#nextQuestion(project, requestId, flow, after.slots, after.asked, summary, null, false, {
          story: docOf(restored ?? storyRow),
        });
    const slotsAfter = next ? withSkips(after.slots, next) : after.slots;
    const formatSlot = slotsAfter.find((s) => s.slotKey === FORMAT_SLOT);

    const result = await db.$transaction(async (tx) => {
      const locked = await lockProject(tx, project.id);
      const latest = await latestStory(tx, project.id);
      const current = await tx.conversationTurn.findUnique({ where: { id: cut.id } });
      // Any turn written since the read above (another tab answered) makes this rewind stale.
      const moved =
        conversationState(await loadTurns(tx, project.id, flow)).nextSeq !== conversationState(turns).nextSeq;
      if (
        !current ||
        current.supersededAt ||
        moved ||
        latest?.version !== storyRow.version ||
        !stages.includes(locked.stage)
      ) {
        throw stale(
          'stale_turn',
          'The conversation moved on in another tab',
          'Refresh to see the latest conversation.',
        );
      }
      await tx.conversationTurn.updateMany({
        where: { projectId: project.id, flow, seq: { gte: cut.seq }, supersededAt: null },
        data: { supersededAt: new Date() },
      });
      let newStory: StoryRow | null = null;
      if (restored) {
        newStory = await tx.storyVersion.create({
          data: {
            tenantId: project.tenantId,
            projectId: project.id,
            version: storyRow.version + 1,
            parentVersion: storyRow.version,
            content: restored.content as Prisma.InputJsonValue,
            summary: restored.summary,
            source: 'turn',
            sourceTurnId: cut.id,
          },
        });
      }
      if (next) await writeQuestion(tx, locked, flow, conversationState(turns).nextSeq, next, cut.id);
      await syncSlots(tx, locked, flow, slotsAfter);
      const closing = (after.open?.slotKey ?? next?.slotKey) === FINAL_SLOT;
      await tx.project.update({
        where: { id: project.id },
        data: {
          stage:
            flow === 'story' ? (closing ? 'STORY_REVIEW' : 'STORY_CHAT') : closing ? 'INTENT_REVIEW' : 'INTENT_CHAT',
          // The format follows the format slot as it now stands.
          ...(flow === 'intent' && formatSlot
            ? {
                configSnapshot: {
                  ...(locked.configSnapshot as object),
                  format: formatSlot.status === 'answered' && formatSlot.value ? matchFormat(formatSlot.value) : null,
                } as Prisma.InputJsonValue,
              }
            : {}),
        },
      });
      await publish(tx, project.id, 'flow.changed', { flow, rewoundTo: cut.id });
      if (newStory) await publish(tx, project.id, 'story.version', { version: newStory.version });
      return { locked, newStory };
    }, TX_OPTIONS);

    return {
      conversation: await this.#conversationView(result.locked, flow),
      story: result.newStory ? storyView(result.newStory, result.newStory.version) : null,
    };
  }

  // ---------- Inline edits ----------

  async proposeEdit(actor: Actor, id: string, req: EditRequest, requestId: string): Promise<EditProposalView> {
    const { db } = this.d;
    const project = await this.#project(actor, id);
    if (!EDITABLE_STAGES.includes(project.stage))
      throw new HttpProblem(409, 'wrong_stage', 'The story cannot be edited at this stage');
    const storyRow = await latestStory(db, project.id);
    if (!storyRow) throw new HttpProblem(409, 'no_story', 'The story is not ready yet');
    if (storyRow.version !== req.baseVersion) {
      throw stale(
        'stale_version',
        'The story changed since you started this edit',
        `The latest version is ${storyRow.version}.`,
      );
    }
    const doc = docOf(storyRow);
    const para = findParagraph(doc.scenes, req.paraId);
    if (!para) throw new HttpProblem(422, 'unknown_paragraph', 'That paragraph is not in this version of the story');

    let baseText = para.text;
    let selection = req.selection ?? null;
    if (req.refineOf) {
      const prev = await db.storyEdit.findFirst({
        where: { id: req.refineOf, projectId: project.id, paraId: req.paraId, baseVersion: req.baseVersion },
      });
      if (!prev) throw new HttpProblem(404, 'not_found', 'The proposal to refine was not found');
      // Refining works on the whole proposed paragraph.
      baseText = prev.proposedText;
      selection = null;
    } else if (selection && para.text.slice(selection.start, selection.end) !== selection.text) {
      throw new HttpProblem(
        422,
        'selection_mismatch',
        'The selected words do not match the paragraph; select them again',
      );
    }

    const earlier =
      req.attempt > 0
        ? await db.storyEdit.findMany({
            where: {
              projectId: project.id,
              paraId: req.paraId,
              baseVersion: req.baseVersion,
              instruction: req.instruction,
            },
            orderBy: { createdAt: 'desc' },
            take: 3,
            select: { proposedText: true },
          })
        : [];
    const storySlots = conversationState(await loadTurns(db, project.id, 'story')).slots;
    const config = projectConfig(project);
    const input = {
      story: doc,
      paraId: req.paraId,
      baseText,
      selection,
      instruction: req.instruction,
      attempt: req.attempt,
      earlierVariants: earlier.map((e) => e.proposedText),
      openSlots: storySlots.filter((s) => s.status === 'open'),
      language: config.language,
    };
    const ctx = this.#ctx(project, requestId);
    const storyText = storyPlainText(doc);
    let result = await proposeEdit(this.d.gateway, ctx, input);
    let names = newNames(result.proposedText, storyText, req.instruction);
    if (names.length) {
      // Retried once with the rule spelled out; if names remain, the creator sees a warning (KICKOFF.md section 4).
      result = await proposeEdit(this.d.gateway, ctx, {
        ...input,
        instruction: `${req.instruction}\n(Do not introduce new names such as ${names.join(', ')}.)`,
      });
      names = newNames(result.proposedText, storyText, req.instruction);
    }
    const warnings = names.length
      ? [`Adds ${names.length === 1 ? 'a new name' : 'new names'}: ${names.join(', ')}`]
      : [];

    const plans = await db.plan.count({ where: { projectId: project.id } });
    const reopensApproval = POST_APPROVAL.includes(project.stage);
    const row = await db.storyEdit.create({
      data: {
        tenantId: project.tenantId,
        projectId: project.id,
        baseVersion: req.baseVersion,
        paraId: req.paraId,
        selection: selection ?? Prisma.DbNull,
        instruction: req.instruction,
        attempt: req.attempt,
        proposedText: result.proposedText,
        meta: { warnings, answers: result.answers },
      },
    });
    await publish(db, project.id, 'story.edit.proposed', { proposalId: row.id, paraId: req.paraId });
    return {
      proposalId: row.id,
      paraId: req.paraId,
      baseVersion: req.baseVersion,
      instruction: req.instruction,
      attempt: req.attempt,
      proposedText: result.proposedText,
      diff: wordDiff(para.text, result.proposedText),
      warnings,
      impact: { reopensApproval, planWillRebuild: plans > 0 },
    };
  }

  async discardEdit(actor: Actor, id: string, proposalId: string): Promise<void> {
    const project = await this.#project(actor, id);
    // "Discard costs nothing and records nothing" (KICKOFF.md section 4).
    await this.d.db.storyEdit.deleteMany({ where: { id: proposalId, projectId: project.id, status: 'proposed' } });
  }

  async acceptEdit(actor: Actor, id: string, proposalId: string, requestId: string): Promise<AcceptEditResponse> {
    const { db } = this.d;
    const project = await this.#project(actor, id);
    if (!EDITABLE_STAGES.includes(project.stage))
      throw new HttpProblem(409, 'wrong_stage', 'The story cannot be edited at this stage');
    const edit = await db.storyEdit.findFirst({ where: { id: proposalId, projectId: project.id } });
    if (!edit || edit.status !== 'proposed')
      throw new HttpProblem(404, 'not_found', 'That proposal is no longer available');
    const storyRow = (await latestStory(db, project.id))!;
    if (storyRow.version !== edit.baseVersion) {
      throw stale(
        'stale_version',
        'The story changed since this proposal was made',
        'Ask for the edit again on the latest version.',
      );
    }
    const content = storyContent(storyRow);
    const para = findParagraph(content.scenes, edit.paraId)!;
    const scenes = content.scenes.map((s) => ({
      ...s,
      paragraphs: s.paragraphs.map((p) =>
        p.paraId === edit.paraId ? { paraId: p.paraId, text: edit.proposedText } : p,
      ),
    }));
    const config = projectConfig(project);
    const newDoc: StoryDoc = { ...docOf(storyRow), scenes };
    let summary = storyRow.summary;
    try {
      summary = await summarizeStory(this.d.gateway, this.#ctx(project, requestId), newDoc, config.language);
    } catch (e) {
      // The edit is still valid with the previous summary; the next answered turn refreshes it.
      this.d.logger.warn({ err: e, projectId: project.id }, 'summary refresh after edit failed');
    }

    const [storyTurns, intentTurns, plans] = await Promise.all([
      loadTurns(db, project.id, 'story'),
      loadTurns(db, project.id, 'intent'),
      db.plan.count({ where: { projectId: project.id } }),
    ]);
    const storyState = conversationState(storyTurns);
    const intentState = conversationState(intentTurns);
    const meta = edit.meta as { answers?: Array<{ slotKey: string; value: string }> };
    const impact = editImpact({
      paraId: edit.paraId,
      sceneNo: para.sceneNo,
      storySlots: storyState.slots,
      intentSlots: intentState.slots,
      answers: meta.answers ?? [],
      storyApproved: POST_APPROVAL.includes(project.stage),
      planExists: plans > 0,
    });
    const editTurnId = randomUUID();
    const covered = impact.covered.map((s) => s.slotKey);
    const filled = impact.filled.map((f) => ({ slotKey: f.slot.slotKey, value: f.value }));
    const hasStoryChat = storyState.turns.length > 0;
    const slotsAfter = replaySlots([
      ...slotEventsWith(storyState),
      { kind: 'edit', turnId: editTurnId, covered, filled },
    ]);
    const openInvalid =
      hasStoryChat &&
      storyState.open &&
      storyState.open.slotKey !== FINAL_SLOT &&
      slotsAfter.find((s) => s.slotKey === storyState.open!.slotKey)?.status !== 'open';
    const replacement =
      openInvalid && STORY_CHAT_STAGES.includes(project.stage)
        ? await this.#nextQuestion(project, requestId, 'story', slotsAfter, storyState.asked, summary, null, true, {
            story: { ...newDoc, summary },
          })
        : null;

    const result = await db.$transaction(async (tx) => {
      const locked = await lockProject(tx, project.id);
      const latest = await latestStory(tx, project.id);
      const current = await tx.storyEdit.findUnique({ where: { id: edit.id } });
      if (
        latest?.version !== edit.baseVersion ||
        current?.status !== 'proposed' ||
        !EDITABLE_STAGES.includes(locked.stage)
      ) {
        throw stale(
          'stale_version',
          'The story changed since this proposal was made',
          'Ask for the edit again on the latest version.',
        );
      }
      const newStory = await tx.storyVersion.create({
        data: {
          tenantId: project.tenantId,
          projectId: project.id,
          version: edit.baseVersion + 1,
          parentVersion: edit.baseVersion,
          content: { ...content, scenes } as unknown as Prisma.InputJsonValue,
          summary,
          source: 'edit',
        },
      });
      await tx.storyEdit.update({
        where: { id: edit.id },
        data: { status: 'accepted', resultVersion: newStory.version },
      });

      if (hasStoryChat) {
        const fresh = conversationState(await loadTurns(tx, project.id, 'story'));
        let seq = fresh.nextSeq;
        const editPayload: EditPayload = {
          editId: edit.id,
          paraId: edit.paraId,
          instruction: edit.instruction,
          text: `Edited scene ${para.sceneNo}: “${edit.instruction}”`,
          storyVersionBefore: edit.baseVersion,
          storyVersionAfter: newStory.version,
          covered,
          filled,
          changedParaIds: [edit.paraId],
        };
        await tx.conversationTurn.create({
          data: {
            id: editTurnId,
            tenantId: project.tenantId,
            projectId: project.id,
            flow: 'story',
            seq: seq++,
            kind: 'edit',
            payload: editPayload as unknown as Prisma.InputJsonValue,
            targets: { paraIds: [edit.paraId], sceneNos: [para.sceneNo] },
          },
        });
        for (const s of impact.covered) {
          await tx.conversationTurn.create({
            data: {
              tenantId: project.tenantId,
              projectId: project.id,
              flow: 'story',
              seq: seq++,
              kind: 'skip',
              slotKey: s.slotKey,
              causedBy: editTurnId,
              payload: { text: `Skipping ${s.topic}: covered by your edit.`, status: 'covered_by_edit' },
            },
          });
        }
        if (replacement && fresh.open) {
          await tx.conversationTurn.update({ where: { id: fresh.open.id }, data: { supersededAt: new Date() } });
          await tx.conversationTurn.create({
            data: {
              tenantId: project.tenantId,
              projectId: project.id,
              flow: 'story',
              seq,
              kind: 'question',
              slotKey: replacement.slotKey,
              payload: replacement.payload as unknown as Prisma.InputJsonValue,
              targets: replacement.targets,
            },
          });
        }
        await syncSlots(tx, locked, 'story', slotsAfter);
      }

      let rewound = 0;
      if (impact.intentToReask.length) {
        const keys = impact.intentToReask.map((s) => s.slotKey);
        const live = conversationState(await loadTurns(tx, project.id, 'intent')).turns;
        const answers = live.filter((t) => t.kind === 'answer' && t.slotKey && keys.includes(t.slotKey));
        const questionIds = answers.map((a) => (a.payload as unknown as AnswerPayload).replyTo);
        const res = await tx.conversationTurn.updateMany({
          where: { id: { in: [...answers.map((a) => a.id), ...questionIds] }, supersededAt: null },
          data: { supersededAt: new Date() },
        });
        rewound = answers.length;
        if (res.count)
          await syncSlots(tx, locked, 'intent', conversationState(await loadTurns(tx, project.id, 'intent')).slots);
      }

      const stage: ProjectStage | undefined = impact.reopenApproval
        ? 'STORY_REVIEW'
        : replacement?.slotKey === FINAL_SLOT
          ? 'STORY_REVIEW'
          : undefined;
      const updated = await tx.project.update({
        where: { id: project.id },
        data: {
          ...(stage ? { stage, activity: null } : {}),
          ...(impact.planRebuild ? { planNeedsRebuild: true } : {}),
        },
      });
      await publish(tx, project.id, 'story.version', { version: newStory.version });
      await publish(tx, project.id, 'flow.changed', {
        covered,
        filled: filled.map((f) => f.slotKey),
        reopenedApproval: impact.reopenApproval,
        rewoundIntentTurns: rewound,
        planMarkedForRebuild: impact.planRebuild,
      });
      if (stage) await publish(tx, project.id, 'stage.changed', { stage });
      return { newStory, updated, rewound };
    }, TX_OPTIONS);

    return {
      story: storyView(result.newStory, result.newStory.version),
      changedParaIds: [edit.paraId],
      effects: {
        coveredSlots: impact.covered.map((s) => ({ slotKey: s.slotKey, topic: s.topic })),
        filledSlots: impact.filled.map((f) => ({ slotKey: f.slot.slotKey, topic: f.slot.topic, value: f.value })),
        reopenedApproval: impact.reopenApproval,
        rewoundIntentTurns: result.rewound,
        planMarkedForRebuild: impact.planRebuild,
      },
      conversation: await this.#conversationView(result.updated, 'story'),
      project: await projectView(db, result.updated),
    };
  }

  // ---------- Story checkpoint ----------

  async decideStory(actor: Actor, id: string, req: StoryDecisionRequest, requestId: string): Promise<ProjectView> {
    const { db } = this.d;
    const project = await this.#project(actor, id);
    if (!STORY_CHAT_STAGES.includes(project.stage))
      throw new HttpProblem(409, 'wrong_stage', 'The story is not waiting for approval');
    const storyRow = (await latestStory(db, project.id))!;
    if (storyRow.version !== req.version) {
      throw stale('stale_version', 'The story changed since you read it', `The latest version is ${storyRow.version}.`);
    }

    if (req.decision === 'approve') {
      const updated = await db.$transaction(async (tx) => {
        const locked = await lockProject(tx, project.id);
        const latest = await latestStory(tx, project.id);
        if (!STORY_CHAT_STAGES.includes(locked.stage) || latest?.version !== req.version) {
          throw stale('stale_version', 'The story changed since you read it');
        }
        await tx.storyVersion.update({ where: { id: storyRow.id }, data: { approvedAt: new Date() } });
        const row = await tx.project.update({
          where: { id: project.id },
          data: { stage: 'EXTRACTING', activity: 'extracting', problem: Prisma.DbNull },
        });
        await this.d.queue.send(
          QUEUES.extract,
          { tenantId: project.tenantId, projectId: project.id, target: `v${req.version}` },
          tx,
        );
        await publish(tx, project.id, 'stage.changed', { stage: 'EXTRACTING' });
        return row;
      }, TX_OPTIONS);
      return projectView(db, updated);
    }

    // Rejecting with a comment applies it as a change, like any other request in the chat (KICKOFF.md section 4).
    const config = projectConfig(project);
    await publish(db, project.id, 'turn.typing', { flow: 'story' });
    const applied = await applyToStory(this.d.gateway, this.#ctx(project, requestId), {
      story: docOf(storyRow),
      decision: req.comment,
      topic: null,
      targetParaIds: [],
      language: config.language,
    });
    const updated = await db.$transaction(async (tx) => {
      const locked = await lockProject(tx, project.id);
      const latest = await latestStory(tx, project.id);
      // Approved in another tab meanwhile: this rejection must not undo that approval.
      if (latest?.version !== storyRow.version || !STORY_CHAT_STAGES.includes(locked.stage)) {
        throw stale('stale_version', 'The story changed since you read it');
      }
      if (applied.changedParaIds.length) {
        const newStory = await tx.storyVersion.create({
          data: {
            tenantId: project.tenantId,
            projectId: project.id,
            version: storyRow.version + 1,
            parentVersion: storyRow.version,
            content: { ...storyContent(storyRow), scenes: applied.scenes } as unknown as Prisma.InputJsonValue,
            summary: applied.summary,
            source: 'turn',
          },
        });
        const fresh = conversationState(await loadTurns(tx, project.id, 'story'));
        const payload: EditPayload = {
          editId: null,
          paraId: null,
          instruction: req.comment,
          text: `Changed the story: “${req.comment}”`,
          storyVersionBefore: storyRow.version,
          storyVersionAfter: newStory.version,
          covered: [],
          filled: [],
          changedParaIds: applied.changedParaIds,
        };
        await tx.conversationTurn.create({
          data: {
            tenantId: project.tenantId,
            projectId: project.id,
            flow: 'story',
            seq: fresh.nextSeq,
            kind: 'edit',
            payload: payload as unknown as Prisma.InputJsonValue,
            targets: { paraIds: applied.changedParaIds, sceneNos: [] },
          },
        });
        await publish(tx, project.id, 'story.version', { version: newStory.version });
        await publish(tx, project.id, 'turn.created', { flow: 'story' });
      }
      return tx.project.update({ where: { id: locked.id }, data: { stage: 'STORY_REVIEW' } });
    }, TX_OPTIONS);
    return projectView(db, updated);
  }
}

/** Slot events of the live turns, so an in-flight change can be appended before it is written. */
function slotEventsWith(state: ConversationState) {
  return slotEvents(state.turns);
}
