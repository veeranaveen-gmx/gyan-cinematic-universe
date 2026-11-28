import { createHash } from 'node:crypto';
import { Prisma, type Db } from '@gcu/db';
import type { DocumentView, PlanView, ProjectView, UsageReport } from '@gcu/shared';
import { getDocumentProxy } from 'unpdf';
import { projectScope, type Actor } from '../actor.js';
import { publish } from '../events/bus.js';
import { QUEUES, type JobQueue, type ProjectJob } from '../jobs/queue.js';
import type { Logger } from '../logger.js';
import { HttpProblem } from '../problems.js';
import type { PlanService } from '../projects/plan-service.js';
import { lockProject, TX_OPTIONS } from '../projects/service.js';
import { projectConfig, projectView, type ProjectRow } from '../projects/views.js';
import type { ObjectStorage } from '../storage/s3.js';
import { renderPlanPdf, TEMPLATE_VERSION, type PdfOptions } from './pdf.js';
import { usageReport, type CodeStep } from './usage.js';

export interface ExportDeps {
  db: Db;
  plans: PlanService;
  storage: ObjectStorage | null;
  logger: Logger;
}

function slug(title: string): string {
  return (
    title
      .replace(/[^\p{L}\p{N}]+/gu, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 80) || 'Plan'
  );
}

/** The fields of a plan that change what the PDF shows; the cache key for re-rendering. */
function inputHash(plan: PlanView, opts: PdfOptions): string {
  const { latestVersion: _l, gates: _g, needsRebuild: _n, building: _b, ...content } = plan;
  return createHash('sha256')
    .update(TEMPLATE_VERSION)
    .update(JSON.stringify(opts))
    .update(JSON.stringify(content))
    .digest('hex');
}

/** Export (KICKOFF.md Phase 6): the deterministic PDF of the locked plan, and the usage log. */
export class ExportService {
  constructor(private readonly d: ExportDeps) {}

  async #project(actor: Actor, id: string): Promise<ProjectRow> {
    const row = await this.d.db.project.findFirst({ where: { id, ...projectScope(actor), deletedAt: null } });
    if (!row) throw new HttpProblem(404, 'not_found', 'Project not found');
    return row;
  }

  #options(project: ProjectRow): PdfOptions {
    const config = projectConfig(project);
    return { paper: config.paper, approvedFooter: config.approvedFooter };
  }

  /** Renders the locked plan once per content hash; a repeat with the same inputs reuses the stored PDF. */
  async render(job: ProjectJob): Promise<void> {
    const { db } = this.d;
    const project = await db.project.findFirst({
      where: { id: job.projectId, tenantId: job.tenantId, deletedAt: null },
    });
    if (!project || (project.stage !== 'LOCKED' && project.stage !== 'RENDERING')) return;
    const version = Number(job.target);
    const plan = await this.d.plans.view(project, version);
    if (plan.status !== 'locked') return;
    const opts = this.#options(project);
    const hash = inputHash(plan, opts);

    const existing = await db.document.findUnique({
      where: { projectId_inputHash: { projectId: project.id, inputHash: hash } },
    });
    if (!existing) {
      if (!this.d.storage)
        throw new HttpProblem(503, 'storage_not_configured', 'File storage is not set up, so the PDF cannot be saved');
      await db.project.update({ where: { id: project.id }, data: { stage: 'RENDERING' } });
      await publish(db, project.id, 'stage.changed', { stage: 'RENDERING' });
      const bytes = await renderPlanPdf(plan, opts);
      const pages = (await getDocumentProxy(new Uint8Array(bytes))).numPages;
      const key = `tenants/${project.tenantId}/projects/${project.id}/pdf/v${version}-${hash.slice(0, 12)}.pdf`;
      await this.d.storage.putBytes(key, new Uint8Array(bytes), 'application/pdf');
      await db.document.create({
        data: {
          tenantId: project.tenantId,
          projectId: project.id,
          planVersion: version,
          storageKey: key,
          pageCount: pages,
          inputHash: hash,
          sha256: createHash('sha256').update(bytes).digest('hex'),
        },
      });
    }
    await db.$transaction(async (tx) => {
      const locked = await lockProject(tx, project.id);
      if (locked.stage !== 'LOCKED' && locked.stage !== 'RENDERING') return;
      await tx.project.update({ where: { id: project.id }, data: { stage: 'COMPLETED', activity: null } });
      await publish(tx, project.id, 'pdf.ready', { version });
      await publish(tx, project.id, 'stage.changed', { stage: 'COMPLETED' });
    }, TX_OPTIONS);
  }

  /** Re-queues the PDF render after it failed past its retries. */
  async retry(actor: Actor, id: string, queue: JobQueue): Promise<ProjectView> {
    const { db } = this.d;
    const project = await this.#project(actor, id);
    if (!project.problem) throw new HttpProblem(409, 'nothing_to_retry', 'Nothing failed on this project');
    const plan = await db.plan.findFirst({
      where: { projectId: project.id, status: 'locked' },
      orderBy: { version: 'desc' },
    });
    if (!plan) throw new HttpProblem(409, 'nothing_to_retry', 'There is no locked plan to render');
    const updated = await db.$transaction(async (tx) => {
      await lockProject(tx, project.id);
      const row = await tx.project.update({
        where: { id: project.id },
        data: { problem: Prisma.DbNull, stage: 'LOCKED' },
      });
      await queue.send(
        QUEUES.render,
        { tenantId: project.tenantId, projectId: project.id, target: String(plan.version) },
        tx,
      );
      await publish(tx, project.id, 'stage.changed', { stage: 'LOCKED' });
      return row;
    }, TX_OPTIONS);
    return projectView(db, updated);
  }

  async latestDocument(actor: Actor, id: string): Promise<DocumentView> {
    const project = await this.#project(actor, id);
    const doc = await this.d.db.document.findFirst({
      where: { projectId: project.id },
      orderBy: [{ planVersion: 'desc' }, { createdAt: 'desc' }],
    });
    if (!doc) throw new HttpProblem(404, 'no_document', 'The PDF is not ready yet');
    if (!this.d.storage) throw new HttpProblem(503, 'storage_not_configured', 'File storage is not set up');
    const fileName = `Shot-Planner_${slug(project.title)}_v${doc.planVersion}.pdf`;
    const [url, head] = await Promise.all([
      this.d.storage.presignGet(doc.storageKey, fileName),
      this.d.storage.head(doc.storageKey),
    ]);
    return {
      planVersion: doc.planVersion,
      fileName,
      pageCount: doc.pageCount,
      sizeBytes: head?.sizeBytes ?? 0,
      paper: this.#options(project).paper,
      url,
      expiresAt: new Date(Date.now() + 15 * 60 * 1000).toISOString(),
      createdAt: doc.createdAt.toISOString(),
    };
  }

  async usage(actor: Actor, id: string): Promise<UsageReport> {
    const { db } = this.d;
    const project = await this.#project(actor, id);
    const [events, user, inputs, firstStory, scenes, docs] = await Promise.all([
      db.usageEvent.findMany({
        where: { tenantId: project.tenantId, projectId: project.id },
        orderBy: { createdAt: 'asc' },
      }),
      db.user.findUnique({ where: { id: actor.userId }, select: { timeZone: true } }),
      db.input.findMany({ where: { projectId: project.id, kind: 'pdf' }, select: { createdAt: true, fileName: true } }),
      db.storyVersion.findFirst({
        where: { projectId: project.id, version: 1 },
        select: { createdAt: true, source: true },
      }),
      db.scene.findMany({
        where: { projectId: project.id, status: { in: ['valid', 'invalid', 'needs_person'] } },
        select: { createdAt: true, sceneNo: true, version: true },
      }),
      db.document.findMany({ where: { projectId: project.id }, select: { createdAt: true, planVersion: true } }),
    ]);
    // Steps done by code cost nothing and appear in the log at $0 (KICKOFF.md section 9).
    const code: CodeStep[] = [
      ...inputs.map((i) => ({ at: i.createdAt, step: 'read_pdf', note: `${i.fileName ?? 'PDF'} read without AI` })),
      ...(project.entryPath === 'story' && firstStory
        ? [{ at: firstStory.createdAt, step: 'split_story', note: 'scenes and paragraphs found in code' }]
        : []),
      ...scenes.map((s) => ({
        at: s.createdAt,
        step: 'quality_gates',
        note: `scene ${s.sceneNo} v${s.version} checked in code`,
      })),
      ...docs.map((d) => ({ at: d.createdAt, step: 'render_pdf', note: `plan v${d.planVersion} rendered in code` })),
    ];
    // Before the first plan there are no shots to share costs across.
    const plan: PlanView | null = await this.d.plans.view(project).catch(() => null);
    return usageReport(
      events.map((e) => ({
        createdAt: e.createdAt,
        shotId: e.shotId,
        step: e.step,
        modelId: e.modelId,
        inputTokens: e.inputTokens,
        outputTokens: e.outputTokens,
        images: e.images,
        gpuSeconds: e.gpuSeconds.toNumber(),
        costUsd: e.costUsd.toNumber(),
        note: e.note,
      })),
      code,
      plan,
      user?.timeZone ?? 'UTC',
    );
  }
}
