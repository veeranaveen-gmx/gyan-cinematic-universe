import {
  GatewayError,
  ModelGateway,
  ZERO_USAGE,
  type AdapterRequest,
  type ImageRequest,
  type ProviderAdapter,
} from '@gcu/core';
import { createDb, DEFAULT_OWNER_ID, DEFAULT_TENANT_ID, seedDatabase, type Db } from '@gcu/db';
import { Plan, RECOMMENDED_BUDGET, type LookExportView, type LookUploadTicket, type LookView } from '@gcu/shared';
import { boyWhoCriedWolfLedger, boyWhoCriedWolfPlan } from '@gcu/shared/fixtures';
import { encryptSecret } from '@gcu/shared/server';
import { unzipSync } from 'fflate';
import sharp from 'sharp';
import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';
import { apiRoutes } from '../api.js';
import { buildApp } from '../app.js';
import { ExportService } from '../export/service.js';
import { PrismaGatewayStore } from '../gateway/store.js';
import {
  JOB_RETRY_LIMIT,
  QUEUES,
  RATE_LIMIT_RETRY_LIMIT,
  retryLimitFor,
  type JobQueue,
  type ProjectJob,
  type QueueName,
} from '../jobs/queue.js';
import { createLogger } from '../logger.js';
import { PlanService } from '../projects/plan-service.js';
import { ProjectService } from '../projects/service.js';
import type { ObjectStorage } from '../storage/s3.js';
import { signInInjects } from '../test/auth.js';
import { LookService } from './service.js';
import { VoiceService } from '../voice/service.js';

const url = inject('testDatabaseUrl');
const appSecret = Buffer.alloc(32, 4);
const plan = Plan.parse(boyWhoCriedWolfPlan);

class RecordingQueue implements JobQueue {
  sent: Array<{ name: QueueName; job: ProjectJob }> = [];
  send(name: QueueName, job: Omit<ProjectJob, 'v'>): Promise<void> {
    this.sent.push({ name, job: { ...job, v: 1 } });
    return Promise.resolve();
  }
  drain(name: QueueName): ProjectJob[] {
    const jobs = this.sent.filter((s) => s.name === name).map((s) => s.job);
    this.sent = this.sent.filter((s) => s.name !== name);
    return jobs;
  }
}

/** A stand-in for Vertex: draws a small PNG of the requested shape and reviews boards with one verdict per panel. */
class FakeVertex implements ProviderAdapter {
  readonly provider = 'vertex' as const;
  readonly imageInput = true;
  drawn: ImageRequest[] = [];
  reviews: AdapterRequest[] = [];
  failNext: GatewayError | null = null;
  verdictFor: (shotId: string) => 'approve' | 'check' | 'fix' = (id) => (id.endsWith('SH03') ? 'check' : 'approve');
  listModels() {
    return Promise.resolve([]);
  }
  async generateImage(_conn: unknown, req: ImageRequest) {
    this.drawn.push(req);
    if (this.failNext) {
      const e = this.failNext;
      this.failNext = null;
      throw e;
    }
    const [w, h] = req.aspectRatio === '2:3' ? [64, 96] : [96, 54];
    const png = await sharp({ create: { width: w, height: h, channels: 3, background: '#c96' } })
      .png()
      .toBuffer();
    return {
      images: [{ mimeType: 'image/png', data: new Uint8Array(png) }],
      text: '',
      finish: 'stop' as const,
      servedModel: req.model,
      requestId: 'img',
      usage: { ...ZERO_USAGE, inputTokens: 1500, outputTokens: 1120, imageOutputTokens: 1120, images: 1 },
    };
  }
  generate(_conn: unknown, req: AdapterRequest) {
    this.reviews.push(req);
    const ids = [...req.messages[0]!.content.matchAll(/^(S\d{2}_SH\d{2}):/gm)].map((m) => m[1]!);
    return Promise.resolve({
      text: JSON.stringify({
        panels: ids.map((shotId) => ({
          shotId,
          verdict: this.verdictFor(shotId),
          note:
            this.verdictFor(shotId) === 'approve' ? 'Matches the plan and the references.' : 'Check the shawl colour.',
        })),
        across: ['Theo is consistent in every panel.'],
        result: 'Board approved.',
      }),
      finish: 'stop' as const,
      servedModel: req.model,
      requestId: 'rev',
      usage: { ...ZERO_USAGE, inputTokens: 9000, outputTokens: 800 },
    });
  }
}

describe.skipIf(!url)('Look: characters, locations and shot images (database)', () => {
  let db: Db;
  let app: Awaited<ReturnType<typeof buildApp>>;
  let look: LookService;
  const queue = new RecordingQueue();
  const vertex = new FakeVertex();
  const files = new Map<string, Uint8Array>();
  const storage: ObjectStorage = {
    presignPut: (key) =>
      Promise.resolve({ url: `memory://put/${key}`, headers: {}, expiresAt: new Date().toISOString() }),
    presignGet: (key) => Promise.resolve(`memory://${key}`),
    head: (key) =>
      Promise.resolve(files.has(key) ? { sizeBytes: files.get(key)!.byteLength, contentType: 'image/png' } : null),
    putBytes: (key, bytes) => {
      files.set(key, new Uint8Array(bytes));
      return Promise.resolve();
    },
    getBytes: (key) =>
      files.has(key) ? Promise.resolve(files.get(key)!) : Promise.reject(new Error(`missing ${key}`)),
  };
  let projectId = '';

  const call = async <T>(method: 'GET' | 'POST' | 'PUT', path: string, body?: unknown) => {
    const res = await app.inject({ method, url: path, ...(body !== undefined ? { payload: body as object } : {}) });
    return { status: res.statusCode, body: res.json() as T & { code?: string; title?: string } };
  };
  const base = () => `/v1/projects/${projectId}/look`;
  /** Runs queued image and board jobs, like the worker, until none are left. */
  const work = async () => {
    for (let round = 0; round < 10; round++) {
      const images = queue.drain(QUEUES.lookImage);
      for (const job of images) await look.runJob(QUEUES.lookImage, job, 2, () => look.generate(job));
      const boards = queue.drain(QUEUES.lookBoard);
      for (const job of boards) await look.runJob(QUEUES.lookBoard, job, 2, () => look.board(job));
      if (!images.length && !boards.length) return;
    }
  };
  const view = async () => {
    const r = await call<LookView>('GET', base());
    if (r.status !== 200) throw new Error(`GET look ${r.status}: ${JSON.stringify(r.body)}`);
    return r.body;
  };

  beforeAll(async () => {
    db = createDb(url!);
    await seedDatabase(db);
    const logger = createLogger('test');
    logger.level = 'silent';
    const store = new PrismaGatewayStore(db, appSecret, logger);
    const gateway = new ModelGateway({
      adapters: { vertex },
      config: store,
      budget: store,
      usage: store,
      logger,
      backoff: { baseMs: 1, capMs: 2 },
    });
    const plans = new PlanService({ db, gateway, queue, logger });
    look = new LookService({ db, gateway, config: store, plans, queue, storage, appSecret, logger });
    app = await buildApp({
      logger,
      health: { checkDatabase: async () => {} },
      routes: apiRoutes({
        db,
        appSecret,
        gateway,
        store,
        projects: new ProjectService({ db, gateway, config: store, queue, logger }),
        plans,
        exports: new ExportService({ db, plans, storage, logger }),
        look,
        voice: new VoiceService({ db, gateway, config: store, plans, queue, storage, appSecret, logger }),
        queue,
        hub: null,
        storage,
      }),
    });
    await signInInjects(app, db);
    // Vertex connected with a (fake) service account key; budgets high enough for the whole flow.
    await db.providerConnection.create({
      data: {
        tenantId: DEFAULT_TENANT_ID,
        provider: 'vertex',
        apiKeyEncrypted: encryptSecret('{"type":"service_account"}', appSecret),
        keyLast4: 'abcd',
        status: 'connected',
      },
    });
    await db.workspaceSettings.update({
      where: { tenantId: DEFAULT_TENANT_ID },
      data: { budget: { monthlyUsd: 500, alertPercent: 80, perProjectUsd: 100 } },
    });
    // A project with the sample plan locked, as Track 01 leaves it.
    const project = await db.project.create({
      data: {
        tenantId: DEFAULT_TENANT_ID,
        ownerId: DEFAULT_OWNER_ID,
        title: plan.title,
        entryPath: 'story',
        stage: 'COMPLETED',
      },
    });
    projectId = project.id;
    await db.dialogueLine.createMany({
      data: boyWhoCriedWolfLedger.map((l, i) => ({
        tenantId: DEFAULT_TENANT_ID,
        projectId,
        storyVersion: 1,
        lineId: l.lineId,
        speakerId: l.speakerId,
        text: l.text,
        ord: i,
      })),
    });
    for (const [i, s] of plan.scenes.entries()) {
      await db.scene.create({
        data: {
          tenantId: DEFAULT_TENANT_ID,
          projectId,
          sceneNo: i + 1,
          version: 1,
          status: 'valid',
          content: {
            plan: { title: s.title, timeOfDay: s.timeOfDay, locationIds: s.locationIds },
            scene: s,
            feedback: null,
          },
        },
      });
    }
    await db.plan.create({
      data: {
        tenantId: DEFAULT_TENANT_ID,
        projectId,
        version: 1,
        storyVersion: 1,
        status: 'locked',
        lockedAt: new Date(),
        sceneVersions: plan.scenes.map((_, i) => ({ sceneNo: i + 1, version: 1 })),
        header: {
          title: plan.title,
          logline: plan.logline,
          intentSummary: plan.intentSummary,
          format: { label: '16:9 · 24 fps', aspectRatio: '16:9', fps: 24 },
          characters: plan.characters,
          locations: plan.locations,
          scenePlan: [],
          continuity: [],
          editedShotIds: [],
          ready: true,
        },
      },
    });
  });

  afterAll(async () => {
    // Leave the shared test database as other test files expect it: no extra project, connection or budget.
    if (db) {
      if (projectId) await db.project.delete({ where: { id: projectId } });
      await db.providerConnection.deleteMany({ where: { tenantId: DEFAULT_TENANT_ID, provider: 'vertex' } });
      await db.workspaceSettings.update({
        where: { tenantId: DEFAULT_TENANT_ID },
        data: { budget: RECOMMENDED_BUDGET },
      });
    }
    await app?.close();
    await db?.$disconnect();
  });

  it('runs the whole track: library, Scene 1 first, a one-panel fix, final images, export', async () => {
    // Before it starts: the plan is listed, nothing is drawn.
    let v = await view();
    expect(v.phase).toBe('not_started');
    expect(v.library).toHaveLength(plan.characters.length + plan.locations.length);
    expect(v.estimates.library).toBeGreaterThan(0); // the illustrator (Gemini 3 Pro Image) is priced

    // Library: one reference per character and location, drawn in parallel, each approved.
    v = (await call<LookView>('POST', `${base()}/start`, {})).body;
    expect(v.phase).toBe('library');
    expect(queue.sent.filter((s) => s.name === QUEUES.lookImage)).toHaveLength(v.library.length);
    await work();
    v = await view();
    expect(v.library.every((i) => i.current?.status === 'ready')).toBe(true);
    const sheet = vertex.drawn.find((d) => d.aspectRatio === '2:3' && d.prompt.includes('Character: Theo'))!;
    expect(sheet.system).toContain('character reference sheet');
    // A character sheet knows the film and every moment the character is in.
    expect(sheet.prompt).toContain(`Film: "${plan.title}"`);
    expect(sheet.prompt).toContain('Where Theo appears in the film');
    const usage = await db.usageEvent.findMany({ where: { projectId, step: 'library_character' } });
    expect(usage).toHaveLength(plan.characters.length);
    expect(usage[0]).toMatchObject({ images: 1, modelId: 'gemini-3-pro-image' });
    expect(usage[0]!.costUsd.toNumber()).toBeCloseTo(0.003 + 0.1344, 4);

    // Fix one reference with a comment: only that one is redrawn, with the previous version attached.
    const theo = v.library.find((i) => i.subject === 'theo')!;
    const fixed = await call<LookView>('POST', `${base()}/images/${theo.current!.id}/decision`, {
      decision: 'reject',
      comment: 'Make his tunic mustard yellow, not orange',
    });
    expect(fixed.status).toBe(200);
    vertex.drawn = [];
    await work();
    expect(vertex.drawn).toHaveLength(1);
    expect(vertex.drawn[0]!.prompt).toContain('Make his tunic mustard yellow, not orange');
    expect(vertex.drawn[0]!.references.map((r) => r.label)).toEqual(['Previous version, to change only as requested']);
    v = await view();
    expect(v.library.find((i) => i.subject === 'theo')!.current).toMatchObject({ version: 2, status: 'ready' });

    // Boards cannot start before every reference is approved.
    const early = await call('POST', `${base()}/boards`, { sceneIds: ['S01'] });
    expect(early).toMatchObject({ status: 409, body: { code: 'board_blocked' } });
    for (const item of v.library) {
      expect(
        (await call('POST', `${base()}/images/${item.current!.id}/decision`, { decision: 'approve' })).status,
      ).toBe(200);
    }

    // Scene 1 fixes the look before the other scenes are boarded.
    const s2First = await call('POST', `${base()}/boards`, { sceneIds: ['S02'] });
    expect(s2First).toMatchObject({ status: 409, body: { code: 'board_blocked' } });
    v = (await call<LookView>('POST', `${base()}/boards`, { sceneIds: ['S01'] })).body;
    const s1Shots = plan.scenes[0]!.shots;
    expect(v.boards[0]!.status).toBe('drawing');
    vertex.drawn = [];
    await work();
    // Every panel was drawn with the approved references of its characters and location attached.
    const p1 = vertex.drawn.find((d) => d.prompt.includes(`shot ${s1Shots[0]!.shotId}, scene`))!;
    expect(p1.references.some((r) => r.label.startsWith('Reference: '))).toBe(true);
    // Every panel carries the film (logline, intent, world, scenes), its scene shot by shot and its neighbours.
    expect(p1.prompt).toContain(plan.logline);
    expect(p1.prompt).toContain(`Creator's intent: ${plan.intentSummary[0]}`);
    expect(p1.prompt).toContain(`${s1Shots[0]!.shotId} ${s1Shots[0]!.framing.toLowerCase()}:`);
    expect(p1.prompt).toContain('[THIS SHOT]');
    expect(p1.prompt).toContain(`Shot after this one: ${s1Shots[1]!.shotId}`);
    v = await view();
    const board1 = v.boards[0]!;
    expect(board1.status).toBe('ready');
    expect(board1.board?.review).toMatchObject({ result: 'Board approved.' });
    expect(board1.panels.map((p) => p.current?.review)).toEqual(
      s1Shots.map((s) => expect.objectContaining({ shotId: s.shotId })),
    );
    // The reviewer saw the references, then every panel, then the plan.
    expect(vertex.reviews.at(-1)!.messages[0]!.images!.filter((i) => i.label.startsWith('Panel '))).toHaveLength(
      s1Shots.length,
    );

    // Fix one panel: only it is redrawn, then the board is recomposed and reviewed again.
    const target = board1.panels[1]!;
    vertex.drawn = [];
    await call('POST', `${base()}/images/${target.current!.id}/decision`, {
      decision: 'reject',
      comment: 'Lower camera angle',
    });
    expect((await view()).boards[0]!.status).toBe('drawing');
    await work();
    expect(vertex.drawn).toHaveLength(1);
    v = await view();
    expect(v.boards[0]!.status).toBe('ready');
    expect(v.boards[0]!.board!.version).toBe(2);
    expect(v.boards[0]!.panels[1]!.current!.version).toBe(2);

    // A panel cannot be approved alone; the board is.
    const lone = await call('POST', `${base()}/images/${v.boards[0]!.panels[0]!.current!.id}/decision`, {
      decision: 'approve',
    });
    expect(lone).toMatchObject({ status: 409, body: { code: 'approve_board' } });
    expect(
      (await call('POST', `${base()}/images/${v.boards[0]!.board!.id}/decision`, { decision: 'approve' })).status,
    ).toBe(200);
    v = await view();
    expect(v.boards[0]!.status).toBe('approved');
    expect(v.boards[0]!.panels.every((p) => p.current?.status === 'approved')).toBe(true);
    expect(v.boards[1]!.blockedBy).toBeNull();

    // Final images follow the approved panel; a "check" note from the review is carried into the prompt.
    vertex.drawn = [];
    expect((await call<LookView>('POST', `${base()}/keyframes`, { sceneIds: ['S01'] })).status).toBe(200);
    await work();
    expect(vertex.drawn).toHaveLength(s1Shots.length);
    expect(vertex.drawn.every((d) => d.size === '2K')).toBe(true);
    const sh03 = vertex.drawn.find((d) => d.prompt.includes('Draw now: shot S01_SH03'))!;
    expect(sh03.prompt).toContain('Notes from the storyboard review: Check the shawl colour.');
    expect(sh03.references.at(-1)!.label).toBe('Approved storyboard panel: keep this composition');
    v = await view();
    for (const k of v.keyframes.filter((k) => k.sceneId === 'S01')) {
      await call('POST', `${base()}/images/${k.current!.id}/decision`, { decision: 'approve' });
    }
    v = await view();
    expect(v.cost.approvedFinals).toBe(s1Shots.length);
    expect(v.cost.perApprovedFinal).toBeGreaterThan(0);
    expect(v.cost.unpriced).toBe(false); // every default model ships with its price

    // Export: the sample pack's layout, approved images only, review notes and the usage log.
    const exp = await call<LookExportView>('POST', `${base()}/export`, {});
    expect(exp.status).toBe(200);
    const zipKey = [...files.keys()].find((k) => k.endsWith('.zip'))!;
    const zip = unzipSync(files.get(zipKey)!);
    const names = Object.keys(zip);
    expect(names).toEqual(
      expect.arrayContaining([
        'library/characters/theo.png',
        `library/locations/${plan.locations[0]!.locationId}.png`,
        'storyboards/S01_storyboard.png',
        'storyboards/S01_storyboard_review.pdf',
        `keyframes/${s1Shots[0]!.shotId}.png`,
        'keyframes/settings.json',
        'usage-log.csv',
      ]),
    );
    expect(names.some((n) => n.startsWith('storyboards/S02'))).toBe(false);
    const csv = new TextDecoder().decode(zip['usage-log.csv']);
    expect(csv.split('\n')[0]).toBe(
      'time,shot_id,step,model,input_tokens,output_tokens,images,gpu_seconds,cost_usd,note',
    );
    expect(csv).toContain('PER APPROVED FINAL IMAGE');
    expect(new TextDecoder().decode(zip['storyboards/S01_storyboard_review.pdf']!.slice(0, 5))).toBe('%PDF-');
  });

  it('uses a creator’s own reference image, checked as an image, ready to approve', async () => {
    const res = await call<LookUploadTicket>('POST', `${base()}/uploads`, {
      kind: 'location',
      subject: plan.locations[1]!.locationId,
      contentType: 'image/png',
      sizeBytes: 0 + 1,
    });
    expect(res.status).toBe(200);
    const claims = JSON.parse(Buffer.from(res.body.token.split('.')[0]!, 'base64url').toString()) as { key: string };
    // Not an image: refused.
    files.set(claims.key, new Uint8Array([1]));
    const bad = await call('POST', `${base()}/uploads/confirm`, { token: res.body.token });
    expect(bad).toMatchObject({ status: 422, body: { code: 'not_an_image' } });
    // A tampered token: refused.
    const forged = await call('POST', `${base()}/uploads/confirm`, { token: `${res.body.token}x` });
    expect(forged).toMatchObject({ status: 422, body: { code: 'invalid_token' } });

    const png = await sharp({ create: { width: 40, height: 20, channels: 3, background: '#4a7' } })
      .png()
      .toBuffer();
    const ok = await call<LookUploadTicket>('POST', `${base()}/uploads`, {
      kind: 'location',
      subject: plan.locations[1]!.locationId,
      contentType: 'image/png',
      sizeBytes: png.byteLength,
    });
    const key = (JSON.parse(Buffer.from(ok.body.token.split('.')[0]!, 'base64url').toString()) as { key: string }).key;
    files.set(key, new Uint8Array(png));
    const v = (await call<LookView>('POST', `${base()}/uploads/confirm`, { token: ok.body.token })).body;
    const loc = v.library.find((i) => i.subject === plan.locations[1]!.locationId)!;
    expect(loc.current).toMatchObject({ source: 'uploaded', status: 'ready', width: 40, height: 20 });
  });

  it('marks one image failed after its retries without stopping the rest, and retries it on request', async () => {
    const v0 = await view();
    const ben = v0.library.find((i) => i.subject === plan.characters[1]!.characterId)!;
    await call('POST', `${base()}/images/${ben.current!.id}/decision`, {
      decision: 'reject',
      comment: 'Shorter beard',
    });
    vertex.failNext = new GatewayError('filtered', 'the provider blocked this image');
    await work();
    let v = await view();
    const failed = v.library.find((i) => i.subject === ben.subject)!.current!;
    expect(failed).toMatchObject({ status: 'failed', error: 'the provider blocked this image' });
    const project = await db.project.findUniqueOrThrow({ where: { id: projectId } });
    expect(project.problem).toBeNull(); // one image failing never blocks the project

    expect((await call('POST', `${base()}/images/${failed.id}/retry`, {})).status).toBe(200);
    await work();
    v = await view();
    expect(v.library.find((i) => i.subject === ben.subject)!.current).toMatchObject({ status: 'ready', id: failed.id });
  });

  it('waits out a per-minute limit for longer than other errors before giving up', async () => {
    const job: ProjectJob = { v: 1, tenantId: DEFAULT_TENANT_ID, projectId };
    const limited = () => Promise.reject(new GatewayError('rate_limited', 'slow down'));
    const broken = () => Promise.reject(new GatewayError('server_error', 'provider error'));
    // Past the usual retry limit, a 429 is handed back to the queue for another wait...
    await expect(look.runJob(QUEUES.lookImage, job, JOB_RETRY_LIMIT, limited)).rejects.toThrow('slow down');
    // ...while any other error stops there, and the limit itself stops at its own cap.
    await expect(look.runJob(QUEUES.lookImage, job, JOB_RETRY_LIMIT, broken)).resolves.toBeUndefined();
    await expect(look.runJob(QUEUES.lookImage, job, RATE_LIMIT_RETRY_LIMIT, limited)).resolves.toBeUndefined();
    expect(retryLimitFor(new GatewayError('rate_limited', 'x'))).toBe(RATE_LIMIT_RETRY_LIMIT);
    expect(retryLimitFor(new Error('x'))).toBe(JOB_RETRY_LIMIT);
  });
});
