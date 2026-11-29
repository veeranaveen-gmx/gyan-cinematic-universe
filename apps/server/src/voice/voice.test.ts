import {
  GatewayError,
  ModelGateway,
  ZERO_USAGE,
  type AdapterRequest,
  type ProviderAdapter,
  type SpeechRequest,
  type TranscribeRequest,
} from '@gcu/core';
import { createDb, DEFAULT_OWNER_ID, DEFAULT_TENANT_ID, seedDatabase, type Db } from '@gcu/db';
import { Plan, RECOMMENDED_BUDGET, type VoiceExportView, type VoiceView } from '@gcu/shared';
import { boyWhoCriedWolfLedger, boyWhoCriedWolfPlan } from '@gcu/shared/fixtures';
import { encryptSecret } from '@gcu/shared/server';
import { unzipSync } from 'fflate';
import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';
import { apiRoutes } from '../api.js';
import { buildApp } from '../app.js';
import { ExportService } from '../export/service.js';
import { PrismaGatewayStore } from '../gateway/store.js';
import { QUEUES, type JobQueue, type ProjectJob, type QueueName } from '../jobs/queue.js';
import { createLogger } from '../logger.js';
import { LookService } from '../look/service.js';
import { PlanService } from '../projects/plan-service.js';
import { ProjectService } from '../projects/service.js';
import type { ObjectStorage } from '../storage/s3.js';
import { signInInjects } from '../test/auth.js';
import { pcmToWav } from './audio.js';
import { VoiceService } from './service.js';

const url = inject('testDatabaseUrl');
const appSecret = Buffer.alloc(32, 5);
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

/** One second of silence per 8 characters of text, as a 24 kHz WAV. */
function speech(text: string, slow = 1): Uint8Array {
  const sec = Math.max(0.5, (text.length / 8) * 0.25 * slow);
  return pcmToWav(new Uint8Array(Math.round(sec * 24_000) * 2));
}

/** A stand-in for Vertex: speaks silence of a plausible length, transcribes back the words, casts and reviews. */
class FakeVertex implements ProviderAdapter {
  readonly provider = 'vertex' as const;
  readonly imageInput = true;
  spoken: SpeechRequest[] = [];
  heard = new Map<number, string>();
  /** The next transcriptions to garble (the voice "fluffed" a word). */
  fluff = 0;
  failNextSpeak: GatewayError | null = null;
  reviews = 0;
  listModels() {
    return Promise.resolve([]);
  }
  speak(_conn: unknown, req: SpeechRequest) {
    this.spoken.push(req);
    if (this.failNextSpeak) {
      const e = this.failNextSpeak;
      this.failNextSpeak = null;
      return Promise.reject(e);
    }
    const audio = speech(req.text);
    this.heard.set(audio.byteLength, req.text);
    return Promise.resolve({
      audio,
      mimeType: 'audio/wav',
      finish: 'stop' as const,
      servedModel: req.model,
      requestId: 'tts',
      usage: { ...ZERO_USAGE, inputTokens: 100, outputTokens: 75 },
    });
  }
  transcribe(_conn: unknown, req: TranscribeRequest) {
    let text = this.heard.get(req.audio.byteLength) ?? 'unknown';
    if (this.fluff > 0) {
      this.fluff--;
      text = `Um, ${text}`;
    }
    return Promise.resolve({
      text,
      servedModel: req.model,
      requestId: 'stt',
      usage: { ...ZERO_USAGE, inputTokens: 80, outputTokens: 12 },
    });
  }
  generate(_conn: unknown, req: AdapterRequest) {
    const content = req.messages[0]!.content;
    let body: unknown;
    if (content.startsWith('Preset voices:')) {
      const ids = [...content.split('Speaking characters:')[1]!.matchAll(/^([a-z0-9_-]+): /gm)].map((m) => m[1]!);
      const rejected = new Set(
        [...content.matchAll(/Rejected voices \(never give these back\): ([^.]+)\./g)].flatMap((m) =>
          m[1]!.split(', '),
        ),
      );
      const free = ['Puck', 'Charon', 'Kore', 'Leda', 'Orus', 'Fenrir', 'Gacrux', 'Sulafat'].filter(
        (p) => !rejected.has(p),
      );
      body = {
        picks: ids.map((characterId, i) => ({
          characterId,
          preset: free[i]!,
          voiceNotes: `${characterId}'s voice, steady`,
          reason: 'Fits the part.',
        })),
      };
    } else {
      this.reviews++;
      body = {
        emotionHeard: 'playful, mock panic',
        matchesDirection: true,
        voiceMatchesCharacter: true,
        verdict: 'approve',
        note: 'Lands the direction.',
      };
    }
    return Promise.resolve({
      text: JSON.stringify(body),
      finish: 'stop' as const,
      servedModel: req.model,
      requestId: 'rev',
      usage: { ...ZERO_USAGE, inputTokens: 1500, outputTokens: 200 },
    });
  }
}

describe.skipIf(!url)('Voice: casting, line takes, review, export (database)', () => {
  let db: Db;
  let app: Awaited<ReturnType<typeof buildApp>>;
  let voice: VoiceService;
  const queue = new RecordingQueue();
  const vertex = new FakeVertex();
  const files = new Map<string, Uint8Array>();
  const storage: ObjectStorage = {
    presignPut: (key) =>
      Promise.resolve({ url: `memory://put/${key}`, headers: {}, expiresAt: new Date().toISOString() }),
    presignGet: (key) => Promise.resolve(`memory://${key}`),
    head: (key) =>
      Promise.resolve(files.has(key) ? { sizeBytes: files.get(key)!.byteLength, contentType: 'audio/mpeg' } : null),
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
  const base = () => `/v1/projects/${projectId}/voice`;
  /** Runs queued voice jobs, like the worker, until none are left. */
  const work = async () => {
    for (let round = 0; round < 20; round++) {
      let ran = 0;
      for (const [name, fn] of [
        [QUEUES.voiceCast, (j: ProjectJob) => voice.cast(j)],
        [QUEUES.voiceTake, (j: ProjectJob) => voice.audition(j)],
        [QUEUES.voiceLine, (j: ProjectJob) => voice.line(j)],
      ] as const) {
        for (const job of queue.drain(name)) {
          ran++;
          await voice.runJob(name, job, 2, () => fn(job));
        }
      }
      if (!ran) return;
    }
  };
  const view = async () => {
    const r = await call<VoiceView>('GET', base());
    if (r.status !== 200) throw new Error(`GET voice ${r.status}: ${JSON.stringify(r.body)}`);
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
    voice = new VoiceService({ db, gateway, config: store, plans, queue, storage, appSecret, logger });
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
        look: new LookService({ db, gateway, config: store, plans, queue, storage, appSecret, logger }),
        voice,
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
    // Words are checked by Vertex transcription in this workspace (the default transcriber is OpenAI's).
    const transcribeModel = await db.model.findFirstOrThrow({
      where: { tenantId: null, provider: 'vertex', modelId: 'gemini-3.5-transcribe' },
    });
    await db.agentProfile.create({
      data: {
        tenantId: DEFAULT_TENANT_ID,
        role: 'transcriber',
        primaryModelId: transcribeModel.id,
        promptVersion: 'test',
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
    if (db) {
      if (projectId) await db.project.delete({ where: { id: projectId } });
      await db.agentProfile.deleteMany({ where: { tenantId: DEFAULT_TENANT_ID, role: 'transcriber' } });
      await db.providerConnection.deleteMany({ where: { tenantId: DEFAULT_TENANT_ID, provider: 'vertex' } });
      await db.workspaceSettings.update({
        where: { tenantId: DEFAULT_TENANT_ID },
        data: { budget: RECOMMENDED_BUDGET },
      });
    }
    await app?.close();
    await db?.$disconnect();
  });

  it('casts, auditions, performs every line, checks words, retakes with a note and exports', async () => {
    // Before it starts: every line of the plan is listed in script order, nothing is spoken.
    let v = await view();
    expect(v.phase).toBe('not_started');
    expect(v.lines.length).toBeGreaterThan(0);
    expect(v.lines[0]!.lineKey).toMatch(/^S01_SH\d{2}_L01$/);
    expect(v.estimates.lines).toBeGreaterThan(0); // TTS, transcription and review are all priced
    const speakers = [...new Set(v.lines.map((l) => l.speakerId))];
    expect(v.cast.map((c) => c.characterId)).toEqual(speakers);

    // Lines wait for an approved cast.
    expect((await call('POST', `${base()}/start`)).status).toBe(200);
    expect((await call('POST', `${base()}/lines`, {})).body.code).toBe('cast_not_approved');

    // Casting: one pass picks a different preset for every speaker, then each is auditioned.
    await work();
    v = await view();
    expect(v.phase).toBe('casting');
    expect(v.cast.every((c) => c.status === 'ready' && c.audition?.url)).toBe(true);
    expect(new Set(v.cast.map((c) => c.preset)).size).toBe(v.cast.length);

    // The creator turns one voice down with a note: a different voice is cast, never the rejected one.
    const first = v.cast[0]!;
    expect(
      (
        await call('POST', `${base()}/cast/${first.characterId}/decision`, {
          decision: 'reject',
          comment: 'Younger, please',
        })
      ).status,
    ).toBe(200);
    await work();
    v = await view();
    const recast = v.cast.find((c) => c.characterId === first.characterId)!;
    expect(recast.status).toBe('ready');
    expect(recast.preset).not.toBe(first.preset);
    expect(recast.audition?.version).toBe(2);

    // A preset chosen by hand is auditioned too.
    const second = v.cast[1];
    if (second) {
      expect(
        (await call('PUT', `${base()}/cast/${second.characterId}`, { mode: 'preset', preset: 'Zephyr' })).status,
      ).toBe(200);
      await work();
      v = await view();
      expect(v.cast.find((c) => c.characterId === second.characterId)!.preset).toBe('Zephyr');
    }

    for (const c of v.cast) {
      expect((await call('POST', `${base()}/cast/${c.characterId}/decision`, { decision: 'approve' })).status).toBe(
        200,
      );
    }
    v = await view();
    expect(v.phase).toBe('lines');
    expect(v.canStartLines).toBe(true);

    // Lines: the first take of the first line fluffs a word, so it is checked by transcription and not reviewed.
    vertex.fluff = 1;
    const reviewsBefore = vertex.reviews;
    expect((await call('POST', `${base()}/lines`, {})).status).toBe(200);
    await work();
    v = await view();
    expect(v.lines.every((l) => l.status === 'ready')).toBe(true);
    const l1 = v.lines[0]!;
    expect(l1.takes).toHaveLength(2);
    expect(l1.takes.find((t) => t.take === 1)!.wordsExact).toBe(false);
    expect(l1.takes.find((t) => t.take === 1)!.review).toBeNull();
    expect(l1.current?.take).toBe(2); // the exact take is chosen
    expect(l1.current?.wordsExact).toBe(true);
    expect(l1.current?.review?.verdict).toBe('approve');
    expect(vertex.reviews - reviewsBefore).toBe(v.lines.length * 2 - 1);
    // Every take is spoken in its character's approved voice and carries the plan's direction.
    const take = v.lines[0]!.current!;
    expect(take.direction).toContain(`Delivery: ${l1.delivery.replace(/[.\s]+$/, '')}`);
    expect(take.url).toMatch(/\.mp3$/);

    // The creator prefers take 1 of the second line, then retakes the third with a note: only that line is redone.
    const l2 = v.lines[1]!;
    const other = l2.takes.find((t) => !t.chosen)!;
    expect((await call('POST', `${base()}/takes/${other.id}/choose`)).status).toBe(200);
    const target = v.lines[2] ?? v.lines[1]!;
    const spokenBefore = vertex.spoken.length;
    expect(
      (await call('POST', `${base()}/lines/${target.lineKey}/decision`, { decision: 'reject', comment: 'More scared' }))
        .status,
    ).toBe(200);
    await work();
    expect(vertex.spoken.length - spokenBefore).toBe(2);
    v = await view();
    const redone = v.lines.find((l) => l.lineKey === target.lineKey)!;
    expect(redone.current?.version).toBe(2);
    expect(redone.current?.direction).toContain("Director's note for this take: More scared");
    if (target.lineKey !== l2.lineKey) expect(v.lines[1]!.current?.id).toBe(other.id);

    // A failed line is marked for a person and can be tried again.
    const failing = v.lines[0]!;
    expect(
      (await call('POST', `${base()}/lines/${failing.lineKey}/decision`, { decision: 'reject', comment: 'Slower' }))
        .status,
    ).toBe(200);
    vertex.failNextSpeak = new GatewayError('bad_request', 'The voice model refused this text');
    await work();
    v = await view();
    expect(v.lines[0]!.status).toBe('failed');
    expect(v.lines[0]!.takes.some((t) => t.error?.includes('refused'))).toBe(true);
    expect((await call('POST', `${base()}/lines/${failing.lineKey}/retry`)).status).toBe(200);
    await work();
    v = await view();
    expect(v.lines[0]!.status).toBe('ready');

    // Approve every line in script order; the step is done.
    for (const l of v.lines) {
      const r = await call('POST', `${base()}/lines/${l.lineKey}/decision`, { decision: 'approve' });
      expect(r.status, JSON.stringify(r.body)).toBe(200);
    }
    v = await view();
    expect(v.phase).toBe('done');
    expect(v.cost.approvedLines).toBe(v.lines.length);
    expect(v.cost.totalUsd).toBeGreaterThan(0);
    expect(v.cost.perApprovedLine).toBeGreaterThan(0);

    // Export: one MP3 per line named by shot, the review PDF, the cast and the usage log.
    const ex = await call<VoiceExportView>('POST', `${base()}/export`);
    expect(ex.status).toBe(200);
    expect(ex.body.files).toBe(v.lines.length);
    const zipKey = [...files.keys()].find((k) => k.includes('/voice/exports/'))!;
    const zip = unzipSync(files.get(zipKey)!);
    for (const l of v.lines) expect(zip[`lines/${l.lineKey}.mp3`]?.byteLength).toBeGreaterThan(100);
    expect(new TextDecoder().decode(zip['voice-review.pdf']!.slice(0, 5))).toBe('%PDF-');
    const csv = new TextDecoder().decode(zip['usage-log.csv']!);
    expect(csv).toContain('line_take');
    expect(csv).toContain('line_transcribe');
    expect(csv).toContain('PER APPROVED LINE');
  });

  it('refuses another project’s upload token and explains the custom-voice quota', async () => {
    const v = await view();
    const ticket = await call<{ token: string }>('POST', `${base()}/uploads`, {
      characterId: v.cast[0]!.characterId,
      part: 'source',
      contentType: 'audio/wav',
      sizeBytes: 1000,
    });
    expect(ticket.status).toBe(200);
    const forged = `${ticket.body.token.split('.')[0]}.AAAA`;
    const r = await call('POST', `${base()}/recorded`, {
      characterId: v.cast[0]!.characterId,
      sourceToken: forged,
      consentToken: ticket.body.token,
      permission: true,
    });
    expect(r.status).toBe(422);
  });
});
