import { readFileSync } from 'node:fs';
import { GatewayError, ModelGateway, ZERO_USAGE, type AdapterRequest, type ProviderAdapter } from '@gcu/core';
import { createDb, DEFAULT_OWNER_ID, DEFAULT_TENANT_ID, Prisma, seedDatabase, type Db } from '@gcu/db';
import type {
  AcceptEditResponse,
  AnswerResponse,
  BriefView,
  ConversationView,
  DocumentView,
  PlanView,
  UsageReport,
  EditProposalView,
  ProjectView,
  StoryView,
} from '@gcu/shared';
import { encryptSecret, keyLast4 } from '@gcu/shared/server';
import { afterAll, beforeAll, beforeEach, describe, expect, inject, it } from 'vitest';
import { apiRoutes } from '../api.js';
import { buildApp } from '../app.js';
import { signInInjects } from '../test/auth.js';
import { PrismaGatewayStore } from '../gateway/store.js';
import type { JobQueue, ProjectJob, QueueName } from '../jobs/queue.js';
import { createLogger } from '../logger.js';
import { LookService } from '../look/service.js';
import { VoiceService } from '../voice/service.js';
import { ExportService } from '../export/service.js';
import type { ObjectStorage } from '../storage/s3.js';
import { PlanService } from './plan-service.js';
import { ProjectService } from './service.js';

const url = inject('testDatabaseUrl');
const appSecret = Buffer.alloc(32, 9);
const pdfText = readFileSync(
  new URL('../../../../packages/core/src/test/fixtures/full-story.pdf.txt', import.meta.url),
  'utf8',
);

/** A stand-in model that answers each structured request by its schema name, deterministically. */
const calls: string[] = [];
function reply(req: AdapterRequest): unknown {
  const content = req.messages[0]?.content ?? '';
  const name = req.structured?.name ?? 'text';
  calls.push(name);
  switch (name) {
    case 'story_draft':
      return {
        title: 'The Boy Who Cried Wolf',
        logline: 'A bored shepherd boy fools his village twice.',
        summary: 'A boy cries wolf twice; the third time nobody comes.',
        scenes: [
          { title: 'The first cry', paragraphs: ['A boy watched the sheep.', '“Wolf!” the boy shouted, laughing.'] },
          { title: 'The real wolf', paragraphs: ['A wolf came at dusk.', 'Nobody came, and the boy cried.'] },
        ],
        slots: [
          { slotKey: 'name', topic: 'his name', hint: 'Keeps him consistent.', sceneNo: 1, paragraphNos: [1] },
          { slotKey: 'tone', topic: 'the tone of the tricks', hint: 'Sets the mood.', sceneNo: 1, paragraphNos: [2] },
          { slotKey: 'ending', topic: 'the ending', hint: 'The last beat.', sceneNo: 2, paragraphNos: [2] },
        ],
      };
    case 'chat_turn': {
      const open = /Open decisions:\n- ([a-z_0-9]+):/.exec(content)?.[1];
      const irrelevant = open !== 'phone_framing' && content.includes('- phone_framing:') ? ['phone_framing'] : [];
      const last = /The creator's last answer \([^)]*\): (.*)/.exec(content)?.[1] ?? '';
      if (last.includes('wrap up')) {
        return {
          slotKey: open ?? 'none',
          question: 'Q?',
          why: 'W.',
          chips: [{ label: 'Keep', value: 'keep', suggested: true }],
          proposal: null,
          flag: null,
          irrelevant: [],
          newSlot: null,
          closing: 'Lovely. The story reads well now; give it a last look and approve it.',
          done: true,
        };
      }
      if (last.includes('dig deeper') && content.includes('Follow-ups allowed: yes')) {
        return {
          slotKey: 'wolf_distance',
          question: 'How close does the wolf get to Theo?',
          why: 'It sets how frightening scene 3 is.',
          chips: [
            { label: 'It stays at the trees', value: 'The wolf stays at the tree line', suggested: true },
            { label: 'It reaches the flock', value: 'The wolf reaches the flock', suggested: false },
          ],
          proposal: null,
          flag: null,
          irrelevant: [],
          newSlot: {
            slotKey: 'wolf_distance',
            topic: 'how close the wolf gets',
            label: 'Wolf distance',
            hint: 'Sets the fear.',
            sceneNos: [2],
          },
          closing: null,
          done: false,
        };
      }
      return {
        newSlot: null,
        closing: null,
        irrelevant,
        slotKey: open ?? 'none',
        question: `About ${open}?`,
        why: 'It matters.',
        chips: [
          { label: 'Yes, change it', value: `Change ${open}`, suggested: true },
          { label: 'Keep it', value: 'keep', suggested: false },
        ],
        proposal: null,
        flag: null,
        done: false,
      };
    }
    case 'story_change': {
      const target =
        /Most likely paragraphs to change: (p_[a-z0-9]+)/.exec(content)?.[1] ?? /\[(p_[a-z0-9]+)\]/.exec(content)?.[1];
      const text = new RegExp(`\\[${target}\\] (.*)`).exec(content)?.[1] ?? 'Changed.';
      return { changes: [{ paraId: target, text: `${text} Changed.` }], summary: 'Changed summary.' };
    }
    case 'story_edit':
      return { text: 'The boy, bored, watched the flock.', answers: [] };
    case 'story_summary':
      return { summary: 'Summary after the edit.' };
    case 'story_extraction': {
      const para = /\[(p_[a-z0-9]+)\] “Wolf!”/.exec(content)?.[1];
      return {
        logline: 'A boy cries wolf.',
        summary: 'Extracted summary.',
        characters: [
          {
            characterId: 'boy',
            name: 'The boy',
            role: 'Shepherd',
            look: 'Ten, freckles',
            personalityAndVoice: 'Cheeky',
          },
        ],
        locations: [{ locationId: 'hill', name: 'The hill', description: 'Green slope' }],
        lines: para ? [{ speakerId: 'boy', paraId: para, text: 'Wolf!' }] : [],
      };
    }
    case 'intent_derivation':
      return {
        knownFacts: [{ label: 'Look', value: 'Warm, hand-painted', source: 'note' }],
        intentParagraphs: ['A warm, hand-painted animated look.'],
        slots: [
          {
            slotKey: 'wolf_look',
            label: 'The wolf',
            topic: 'the wolf',
            hint: 'How scary.',
            sceneNos: [3],
            paraIds: [],
            initialValue: null,
          },
          {
            slotKey: 'phone_framing',
            label: 'Phone framing',
            topic: 'phone framing',
            hint: 'Only for vertical.',
            sceneNos: [],
            paraIds: [],
            initialValue: null,
          },
          {
            slotKey: 'tone',
            label: 'Tone',
            topic: 'the tone',
            hint: 'Known.',
            sceneNos: [],
            paraIds: [],
            initialValue: 'Funny, not mean',
          },
        ],
      };
    case 'issue_scan':
      return {
        issues: [
          {
            kind: 'missing',
            topic: 'Ben',
            label: 'Ben',
            problem: 'Ben has no look.',
            quote: null,
            paraId: null,
            proposal: 'Broad, black beard, leather apron.',
          },
        ],
      };
    case 'scene_plan': {
      const scenes = [...content.matchAll(/^Scene (\d+) · (.*)$/gm)];
      const target = Number(/Target: about (\d+) shots/.exec(content)?.[1] ?? 6);
      const per = Math.floor(target / scenes.length);
      return {
        characters: [
          {
            characterId: 'boy',
            name: 'The boy',
            role: 'Shepherd',
            look: 'Ten, freckles, mustard tunic',
            personalityAndVoice: 'Cheeky',
          },
        ],
        locations: [{ locationId: 'hill', name: 'The hill', description: 'Green slope, dry-stone wall' }],
        scenes: scenes.map((m, i) => ({
          title: m[2],
          summary: `Scene ${m[1]} summary.`,
          locationIds: ['hill'],
          characterIds: ['boy'],
          timeOfDay: 'morning',
          lineIds: [],
          shotCount: i === scenes.length - 1 ? target - per * (scenes.length - 1) : per,
          opening: 'Morning light on the hill.',
          closing: 'The boy alone on the wall.',
        })),
      };
    }
    case 'scene_shots': {
      const shot = (n: number) => ({
        durationSec: 4,
        framing: 'Wide',
        camera: 'Static, eye level',
        characterIds: ['boy'],
        locationId: 'hill',
        whatWeSee: `The boy stands on the stone wall above the flock, beat ${n}.`,
        dialogue: [],
        emotion: 'Bored mischief',
        sound: 'Wind over grass, distant bleating',
      });
      const planned = Number(/Planned shots: (\d+)\./.exec(content)?.[1] ?? 2);
      return { shots: Array.from({ length: planned }, (_, i) => shot(i + 1)) };
    }
    case 'continuity_check':
      return {
        issues: [
          {
            shotIds: ['S01_SH02', 'S02_SH01'],
            problem: 'The crook switches hands.',
            suggestion: 'Keep it in his right hand.',
          },
        ],
      };
    case 'feedback_scenes':
      return { sceneNos: [1] };
    case 'intent_summary':
      return { intentParagraphs: ['A warm, hand-painted look.', 'Gentle ending; the film is about trust.'] };
    default:
      throw new Error(`unexpected request ${name}`);
  }
}

const openai: ProviderAdapter = {
  provider: 'openai',
  listModels: () => Promise.resolve([]),
  generate: (_conn, req) =>
    Promise.resolve({
      text: JSON.stringify(reply(req)),
      finish: 'stop',
      servedModel: req.model,
      requestId: 'r',
      usage: { ...ZERO_USAGE, inputTokens: 100, outputTokens: 50 },
    }),
};

class RecordingQueue implements JobQueue {
  sent: Array<{ name: QueueName; job: ProjectJob }> = [];
  send(name: QueueName, job: Omit<ProjectJob, 'v'>): Promise<void> {
    this.sent.push({ name, job: { ...job, v: 1 } });
    return Promise.resolve();
  }
  take(name: QueueName): ProjectJob {
    const i = this.sent.findIndex((s) => s.name === name);
    expect(i, `a ${name} job was queued`).toBeGreaterThanOrEqual(0);
    return this.sent.splice(i, 1)[0]!.job;
  }
}

describe.skipIf(!url)('projects API (database)', () => {
  let db: Db;
  let app: Awaited<ReturnType<typeof buildApp>>;
  let service: ProjectService;
  let plans: PlanService;
  let exports: ExportService;
  const files = new Map<string, Uint8Array>();
  const memoryStorage: ObjectStorage = {
    presignPut: () => Promise.reject(new Error('not used')),
    presignGet: (key) => Promise.resolve(`memory://${key}`),
    head: (key) =>
      Promise.resolve(
        files.has(key) ? { sizeBytes: files.get(key)!.byteLength, contentType: 'application/pdf' } : null,
      ),
    putBytes: (key, bytes) => {
      files.set(key, bytes);
      return Promise.resolve();
    },
    getBytes: (key) => Promise.resolve(files.get(key)!),
  };
  const queue = new RecordingQueue();

  beforeAll(async () => {
    db = createDb(url!);
    const logger = createLogger('test');
    logger.level = 'silent';
    const store = new PrismaGatewayStore(db, appSecret, logger);
    const gateway = new ModelGateway({ adapters: { openai }, config: store, budget: store, usage: store, logger });
    service = new ProjectService({ db, gateway, config: store, queue, logger });
    plans = new PlanService({ db, gateway, queue, logger });
    exports = new ExportService({ db, plans, storage: memoryStorage, logger });
    app = await buildApp({
      logger,
      health: { checkDatabase: async () => {} },
      routes: apiRoutes({
        db,
        appSecret,
        gateway,
        store,
        projects: service,
        plans,
        exports,
        look: new LookService({ db, gateway, config: store, plans, queue, storage: null, appSecret, logger }),
        voice: new VoiceService({ db, gateway, config: store, plans, queue, storage: null, appSecret, logger }),
        queue,
        hub: null,
        storage: null,
      }),
    });
    await seedDatabase(db);
    await signInInjects(app, db);
    await db.providerConnection.deleteMany({ where: { tenantId: DEFAULT_TENANT_ID } });
    await db.providerConnection.create({
      data: {
        tenantId: DEFAULT_TENANT_ID,
        provider: 'openai',
        status: 'connected',
        apiKeyEncrypted: encryptSecret('sk-test-key-1234', appSecret),
        keyLast4: keyLast4('sk-test-key-1234'),
      },
    });
    // Other test files may have changed the workspace budget; give this file room to spend.
    await db.workspaceSettings.update({
      where: { tenantId: DEFAULT_TENANT_ID },
      data: { budget: { monthlyUsd: 1000, alertPercent: 80, perProjectUsd: 100 } },
    });
    store.invalidate(DEFAULT_TENANT_ID);
  });

  afterAll(async () => {
    await app?.close();
    await db?.$disconnect();
  });

  beforeEach(() => {
    calls.length = 0;
    queue.sent = [];
  });

  const post = <T>(path: string, payload: unknown, headers: Record<string, string> = {}) =>
    app
      .inject({ method: 'POST', url: path, payload: payload as object, headers })
      .then((r) => ({ status: r.statusCode, body: r.json<T>() }));
  const get = <T>(path: string) => app.inject({ method: 'GET', url: path }).then((r) => r.json<T>());

  it('runs the co-writing path: idea → draft → answers → inline edit → undo → approve → extraction', async () => {
    const created = await post<ProjectView>('/v1/projects', {
      entryPath: 'idea',
      inputs: [{ kind: 'idea', text: 'The boy who cried wolf, warm and hand-painted.' }],
      format: '16:9 · 24 fps',
    });
    expect(created.status).toBe(201);
    expect(created.body).toMatchObject({
      stage: 'INTAKE',
      activity: 'drafting',
      entryPath: 'idea',
      format: '16:9 · 24 fps',
    });
    const id = created.body.id;

    await service.ingest(queue.take('project.ingest.v2'));
    const project = await get<ProjectView>(`/v1/projects/${id}`);
    expect(project).toMatchObject({
      stage: 'STORY_CHAT',
      activity: null,
      title: 'The Boy Who Cried Wolf',
      storyVersion: 1,
    });

    let convo = await get<ConversationView>(`/v1/projects/${id}/conversations/story`);
    expect(convo.turns.map((t) => t.kind)).toEqual(['system', 'question']);
    expect(convo.turns[0]!.text).toMatch(/drafted 2 short scenes/);
    expect(convo).toMatchObject({ questionsLeft: 3, done: false, storyVersion: 1 });
    expect(convo.turns[1]!.chips.filter((c) => c.suggested)).toHaveLength(1);

    // Answer "name" with the suggested chip: the story changes and the next question arrives.
    const first = await post<AnswerResponse>(`/v1/projects/${id}/conversations/story/answers`, {
      turnId: convo.openTurnId,
      chipIndex: 0,
    });
    expect(first.status).toBe(200);
    expect(first.body.story?.version).toBe(2);
    expect(first.body.changedParaIds).toHaveLength(1);
    expect(first.body.conversation.questionsLeft).toBe(2);
    const stale = await post(`/v1/projects/${id}/conversations/story/answers`, {
      turnId: convo.openTurnId,
      chipIndex: 0,
    });
    expect(stale.status).toBe(409);

    // Inline edit on the paragraph the open "tone" question targets: the question is covered by the edit.
    const story = await get<StoryView>(`/v1/projects/${id}/story`);
    const tonePara = story.scenes[0]!.paragraphs[1]!;
    const proposal = await post<EditProposalView>(`/v1/projects/${id}/story/edits`, {
      baseVersion: 2,
      paraId: tonePara.paraId,
      instruction: 'make it gentler',
    });
    expect(proposal.status).toBe(200);
    expect(proposal.body.diff.some((d) => d.op === 'insert')).toBe(true);
    const staleEdit = await post(`/v1/projects/${id}/story/edits`, {
      baseVersion: 1,
      paraId: tonePara.paraId,
      instruction: 'x',
    });
    expect(staleEdit.status).toBe(409);

    const accepted = await post<AcceptEditResponse>(
      `/v1/projects/${id}/story/edits/${proposal.body.proposalId}/accept`,
      {},
    );
    expect(accepted.status).toBe(200);
    expect(accepted.body.story.version).toBe(3);
    expect(accepted.body.effects.coveredSlots.map((s) => s.slotKey)).toEqual(['tone']);
    convo = accepted.body.conversation;
    const kinds = convo.turns.map((t) => t.kind);
    expect(kinds.slice(-3)).toEqual(['edit', 'skip', 'question']);
    expect(convo.turns.find((t) => t.kind === 'skip')?.text).toBe(
      'Skipping the tone of the tricks: covered by your edit.',
    );
    expect(convo.turns.at(-1)?.slotKey).toBe('ending');

    // Undo the edit: the story returns to version 2's text and "tone" is open again.
    const editTurn = convo.turns.find((t) => t.kind === 'edit')!;
    const undone = await post<{ conversation: ConversationView; story: StoryView }>(
      `/v1/projects/${id}/conversations/story/rewind`,
      {
        turnId: editTurn.id,
      },
    );
    expect(undone.status).toBe(200);
    expect(undone.body.story.version).toBe(4);
    expect(undone.body.story.scenes[0]!.paragraphs[1]!.text).toBe(tonePara.text);
    convo = undone.body.conversation;
    expect(convo.turns.at(-1)?.slotKey).toBe('tone');

    // Keep the remaining answers as they are: no story change, no extra model call to apply.
    for (let i = 0; i < 2; i++) {
      calls.length = 0;
      const res = await post<AnswerResponse>(`/v1/projects/${id}/conversations/story/answers`, {
        turnId: convo.openTurnId,
        chipIndex: 1,
      });
      expect(res.body.story).toBeNull();
      expect(calls).not.toContain('story_change');
      convo = res.body.conversation;
    }
    expect(convo.done).toBe(true);
    expect(convo.turns.at(-1)?.chips[0]).toMatchObject({ label: 'Approve story', action: 'approve_story' });
    expect((await get<ProjectView>(`/v1/projects/${id}`)).stage).toBe('STORY_REVIEW');

    const action = await post(`/v1/projects/${id}/conversations/story/answers`, {
      turnId: convo.openTurnId,
      chipIndex: 0,
    });
    expect(action.status).toBe(422);

    const approved = await post<ProjectView>(`/v1/projects/${id}/story/approve`, { decision: 'approve', version: 4 });
    expect(approved.body).toMatchObject({ stage: 'EXTRACTING', activity: 'extracting' });
    await service.extract(queue.take('project.extract.v2'));
    const extracted = await get<ProjectView>(`/v1/projects/${id}`);
    expect(extracted).toMatchObject({
      stage: 'EXTRACTING',
      activity: 'preparing_intent',
      approvedStoryVersion: 4,
      logline: 'A boy cries wolf.',
    });
    await service.prepareIntent(queue.take('project.intent.v2'));
    expect((await get<ProjectView>(`/v1/projects/${id}`)).stage).toBe('INTENT_CHAT');
    const lines = await db.dialogueLine.findMany({ where: { projectId: id } });
    expect(lines.map((l) => [l.lineId, l.text])).toEqual([['L01', 'Wolf!']]);

    const usage = await db.usageEvent.findMany({ where: { projectId: id } });
    expect(new Set(usage.map((u) => u.step))).toEqual(
      new Set([
        'story_draft',
        'story_turn',
        'story_apply',
        'story_edit',
        'story_summary',
        'extract_story',
        'derive_intent',
        'flag_issues',
        'intent_turn',
      ]),
    );
  });

  it('lets the story narrator add a follow-up decision and write its own closing message', async () => {
    const created = await post<ProjectView>('/v1/projects', {
      entryPath: 'idea',
      inputs: [{ kind: 'idea', text: 'A boy and a wolf.' }],
    });
    const id = created.body.id;
    await service.ingest(queue.take('project.ingest.v2'));
    let convo = await get<ConversationView>(`/v1/projects/${id}/conversations/story`);

    // A vague answer: the agent adds a follow-up and asks it next, without any new kind of turn in the UI.
    const vague = await post<AnswerResponse>(`/v1/projects/${id}/conversations/story/answers`, {
      turnId: convo.openTurnId,
      text: 'make the wolf scarier, dig deeper',
    });
    expect(vague.status).toBe(200);
    convo = vague.body.conversation;
    const followUp = convo.turns.find((t) => t.id === convo.openTurnId)!;
    expect(followUp).toMatchObject({ kind: 'question', slotKey: 'wolf_distance', topic: 'how close the wolf gets' });
    expect(convo.turns.filter((t) => t.kind === 'system')).toHaveLength(1);
    const slot = await db.slotState.findUnique({
      where: { projectId_flow_slotKey: { projectId: id, flow: 'story', slotKey: 'wolf_distance' } },
    });
    expect(slot).toMatchObject({ status: 'open', topic: 'how close the wolf gets' });

    // It survives a reload (replayed from the turns) and disappears with "Change answer".
    expect((await get<ConversationView>(`/v1/projects/${id}/conversations/story`)).openTurnId).toBe(followUp.id);
    const answerTurn = convo.turns.find((t) => t.kind === 'answer')!;
    const rewound = await post<{ conversation: ConversationView }>(`/v1/projects/${id}/conversations/story/rewind`, {
      turnId: answerTurn.id,
    });
    expect(rewound.body.conversation.turns.some((t) => t.slotKey === 'wolf_distance')).toBe(false);

    // The agent finishes in its own words; the closing turn still carries the approve action.
    convo = rewound.body.conversation;
    const done = await post<AnswerResponse>(`/v1/projects/${id}/conversations/story/answers`, {
      turnId: convo.openTurnId,
      text: 'that is all, wrap up',
    });
    const closing = done.body.conversation.turns.at(-1)!;
    expect(closing.question).toBe('Lovely. The story reads well now; give it a last look and approve it.');
    expect(closing.chips[0]).toMatchObject({ action: 'approve_story' });
  });

  it('parses a finished story without a model, then extracts it', async () => {
    const created = await post<ProjectView>('/v1/projects', {
      entryPath: 'story',
      inputs: [
        { kind: 'text', text: pdfText, fileName: '02_full-story.pdf' },
        { kind: 'text', text: 'Warm, hand-painted. Theo is funny, not mean.', isIntentEvidence: true },
      ],
    });
    expect(created.body).toMatchObject({ title: 'The Boy Who Cried Wolf', activity: 'ingesting' });
    await service.ingest(queue.take('project.ingest.v2'));
    expect(calls).toEqual([]);
    const story = await get<StoryView>(`/v1/projects/${created.body.id}/story`);
    expect(story.scenes.map((s) => s.title)).toEqual(['The first cry', 'The second trick', 'The real wolf']);
    expect(story.approvedAt).not.toBeNull();
    expect((await get<ProjectView>(`/v1/projects/${created.body.id}`)).stage).toBe('EXTRACTING');
  });

  it('runs the intent chat: known facts, format first, irrelevant slots skipped, issues decided, brief, approval', async () => {
    const created = await post<ProjectView>('/v1/projects', {
      entryPath: 'story',
      inputs: [
        { kind: 'text', text: pdfText },
        { kind: 'text', text: 'Warm, hand-painted.', isIntentEvidence: true },
      ],
      format: null,
    });
    const id = created.body.id;
    await service.ingest(queue.take('project.ingest.v2'));
    await service.extract(queue.take('project.extract.v2'));
    await service.prepareIntent(queue.take('project.intent.v2'));
    expect((await get<ProjectView>(`/v1/projects/${id}`)).stage).toBe('INTENT_CHAT');

    let convo = await get<ConversationView>(`/v1/projects/${id}/conversations/intent`);
    expect(convo.turns[0]!.text).toMatch(/your story and your notes/);
    expect(convo.turns.at(-1)?.slotKey).toBe('format');
    let brief = await get<BriefView>(`/v1/projects/${id}/brief`);
    expect(brief.knownFacts).toEqual([{ label: 'Look', value: 'Warm, hand-painted', source: 'note' }]);
    expect(brief.fromChat.find((r) => r.slotKey === 'format')?.status).toBe('coming_up');
    expect(brief.fromChat.some((r) => r.slotKey === 'tone')).toBe(false);
    expect(brief.decisions[0]).toMatchObject({
      flag: 'missing',
      status: 'coming_up',
      proposal: 'Broad, black beard, leather apron.',
    });

    // A format answer that names a supported format sets the project's format.
    const format = await post<AnswerResponse>(`/v1/projects/${id}/conversations/intent/answers`, {
      turnId: convo.openTurnId,
      text: '16:9 · 24 fps',
    });
    expect(format.status).toBe(200);
    expect((await get<ProjectView>(`/v1/projects/${id}`)).format).toBe('16:9 · 24 fps');
    convo = format.body.conversation;
    expect(convo.turns.some((t) => t.kind === 'skip' && t.slotKey === 'phone_framing')).toBe(true);

    // Answer until the closing turn; the issue turn carries its flag and proposal.
    while (!convo.done) {
      const open = convo.turns.find((t) => t.id === convo.openTurnId)!;
      if (open.slotKey === 'issue_1')
        expect(open).toMatchObject({ flag: 'missing', proposal: 'Broad, black beard, leather apron.' });
      const res = await post<AnswerResponse>(`/v1/projects/${id}/conversations/intent/answers`, {
        turnId: convo.openTurnId,
        chipIndex: 0,
      });
      expect(res.status).toBe(200);
      expect(res.body.story).toBeNull();
      convo = res.body.conversation;
    }
    expect(convo.turns.at(-1)?.chips.map((c) => c.action)).toEqual(['approve_intent', 'show_brief']);
    expect((await get<ProjectView>(`/v1/projects/${id}`)).stage).toBe('INTENT_REVIEW');

    brief = await get<BriefView>(`/v1/projects/${id}/brief`);
    expect(brief.decisions[0]?.status).toBe('answered');
    expect(brief.fromChat.find((r) => r.slotKey === 'phone_framing')?.status).toBe('skipped');
    expect(brief.estimate.shots).toBeGreaterThan(5);

    // Change the wolf answer: the question is asked again, nothing else is lost.
    const wolfAnswer = convo.turns.find((t) => t.kind === 'answer' && t.slotKey === 'wolf_look')!;
    const rewound = await post<{ conversation: ConversationView }>(`/v1/projects/${id}/conversations/intent/rewind`, {
      turnId: wolfAnswer.id,
    });
    expect(rewound.body.conversation.turns.at(-1)?.slotKey).toBe('wolf_look');
    expect((await get<ProjectView>(`/v1/projects/${id}`)).stage).toBe('INTENT_CHAT');
    const notDone = await post(`/v1/projects/${id}/intent/approve`, { decision: 'approve' });
    expect(notDone.status).toBe(409);
    convo = rewound.body.conversation;
    while (!convo.done) {
      convo = (
        await post<AnswerResponse>(`/v1/projects/${id}/conversations/intent/answers`, {
          turnId: convo.openTurnId,
          chipIndex: 0,
        })
      ).body.conversation;
    }

    const note = await post(`/v1/projects/${id}/intent/approve`, {
      decision: 'reject',
      comment: 'Keep the wolf off-screen until scene 3.',
    });
    expect(note.status).toBe(200);
    expect((await get<BriefView>(`/v1/projects/${id}/brief`)).notes).toEqual([
      'Keep the wolf off-screen until scene 3.',
    ]);

    const approved = await post<ProjectView>(`/v1/projects/${id}/intent/approve`, { decision: 'approve' });
    expect(approved.body).toMatchObject({ stage: 'PLANNING', activity: 'planning' });
    brief = await get<BriefView>(`/v1/projects/${id}/brief`);
    expect(brief.approvedAt).not.toBeNull();
    expect(brief.intentParagraphs).toEqual(['A warm, hand-painted look.', 'Gentle ending; the film is about trust.']);

    // ---- Breakdown: scene plan, scenes written in parallel, finalize, review ----
    const runBuild = async () => {
      const writes = queue.sent.filter((s) => s.name === 'project.write_scene.v2').map((s) => s.job);
      queue.sent = queue.sent.filter((s) => s.name !== 'project.write_scene.v2');
      await Promise.all(writes.map((job) => plans.writeScene(job)));
      await plans.finalize(queue.take('project.finalize_plan.v2'));
    };
    await plans.plan(queue.take('project.plan.v2'));
    expect((await get<ProjectView>(`/v1/projects/${id}`)).stage).toBe('WRITING_SHOTS');
    const building = await get<PlanView>(`/v1/projects/${id}/plan`);
    expect(building.building).toEqual({ done: 0, total: 3 });
    await runBuild();
    let plan = await get<PlanView>(`/v1/projects/${id}/plan`);
    expect((await get<ProjectView>(`/v1/projects/${id}`)).stage).toBe('PLAN_REVIEW');
    expect(plan).toMatchObject({
      version: 1,
      building: null,
      needsRebuild: false,
      stats: { scenes: 3 },
    });
    expect(plan.scenes.every((s) => s.status === 'valid')).toBe(true);
    expect(plan.gates.filter((g) => !g.passed).map((g) => g.id)).toEqual(['approved']);
    expect(plan.continuity[0]?.shotIds).toEqual(['S01_SH02', 'S02_SH01']);
    const writeUsage = await db.usageEvent.findFirst({ where: { projectId: id, step: 'write_scene' } });
    expect(writeUsage?.shotId).toMatch(/^S0\d_SH01-S0\d_SH\d{2}$/);
    // The sample story is about 17 shots; the plan keeps to that budget and uses the planner's final sheets.
    expect(plan.stats.shots).toBeGreaterThanOrEqual(13);
    expect(plan.stats.shots).toBeLessThanOrEqual(22);
    expect(plan.stats.runningTimeSec).toBe(plan.stats.shots * 4);
    expect(plan.characters[0]?.look).toBe('Ten, freckles, mustard tunic');

    // Shot edits create a new version of one scene; a stale or locked edit is refused.
    const stalePatch = await app.inject({
      method: 'PATCH',
      url: `/v1/projects/${id}/shots/S01_SH01`,
      payload: { planVersion: 9, changes: { camera: 'Slow push-in' } },
    });
    expect(stalePatch.statusCode).toBe(409);
    // A long note in the creator's own words is fine: style limits apply only to what the model writes.
    const wordy = await app.inject({
      method: 'PATCH',
      url: `/v1/projects/${id}/shots/S01_SH02`,
      payload: {
        planVersion: 1,
        changes: {
          camera: 'Handheld, drifting slowly from the wall to the flock and back again as the boy waits and waits',
        },
      },
    });
    expect(
      wordy
        .json<PlanView>()
        .gates.filter((g) => !g.passed)
        .map((g) => g.id),
    ).toEqual(['approved']);
    const tooLong = await app.inject({
      method: 'PATCH',
      url: `/v1/projects/${id}/shots/S01_SH01`,
      payload: { planVersion: 2, changes: { durationSec: 9 } },
    });
    plan = tooLong.json<PlanView>();
    expect(plan.version).toBe(3);
    expect(plan.editedShotIds).toEqual(['S01_SH02', 'S01_SH01']);
    expect(plan.gates.find((g) => g.id === 'duration')).toMatchObject({ passed: false, detail: 'check S01_SH01' });
    const blocked = await post(`/v1/projects/${id}/plan/approve`, { decision: 'approve', version: 3 });
    expect(blocked).toMatchObject({ status: 409, body: { code: 'gates_failing' } });

    // Reject with a comment: only the affected scene is rewritten.
    const rejected = await post<ProjectView>(`/v1/projects/${id}/plan/approve`, {
      decision: 'reject',
      version: 3,
      comment: 'Scene 1 should open on the flock.',
    });
    expect(rejected.body.stage).toBe('WRITING_SHOTS');
    expect(queue.sent.filter((s) => s.name === 'project.write_scene.v2')).toHaveLength(1);
    await runBuild();
    plan = await get<PlanView>(`/v1/projects/${id}/plan`);
    expect(plan.version).toBe(4);
    expect(plan.scenes.map((s) => s.version)).toEqual([4, 1, 1]);
    expect(plan.editedShotIds).toEqual([]);
    expect(plan.gates.filter((g) => !g.passed).map((g) => g.id)).toEqual(['approved']);

    const locked = await post<ProjectView>(`/v1/projects/${id}/plan/approve`, { decision: 'approve', version: 4 });
    expect(locked.body.stage).toBe('LOCKED');
    // The dashboard counts the plan's scenes and shots, not the story's.
    const listed = (
      await get<{ projects: ProjectView[]; totals: { shotsPlanned: number } }>('/v1/projects')
    ).projects.find((p) => p.id === id)!;
    expect(listed).toMatchObject({ sceneCount: 3, shotCount: plan.stats.shots });
    const renderJob = queue.take('project.render.v2');
    expect(renderJob.target).toBe('4');
    plan = await get<PlanView>(`/v1/projects/${id}/plan`);
    expect(plan.status).toBe('locked');
    expect(plan.gates.every((g) => g.passed)).toBe(true);
    const afterLock = await app.inject({
      method: 'PATCH',
      url: `/v1/projects/${id}/shots/S01_SH01`,
      payload: { planVersion: 4, changes: { camera: 'x y' } },
    });
    expect(afterLock.json()).toMatchObject({ code: 'plan_locked' });

    // ---- Export: deterministic PDF, stored once per content hash, and the usage log ----
    await exports.render(renderJob);
    expect((await get<ProjectView>(`/v1/projects/${id}`)).stage).toBe('COMPLETED');
    const doc = await get<DocumentView>(`/v1/projects/${id}/documents/latest`);
    expect(doc).toMatchObject({
      planVersion: 4,
      pageCount: 4,
      paper: 'A4 landscape',
      fileName: 'Shot-Planner_The-Boy-Who-Cried-Wolf_v4.pdf',
    });
    expect(doc.url).toMatch(/^memory:\/\/tenants\/.*\/pdf\/v4-[0-9a-f]{12}\.pdf$/);
    expect(doc.sizeBytes).toBeGreaterThan(10_000);
    await db.project.update({ where: { id }, data: { stage: 'LOCKED' } });
    await exports.render(renderJob);
    expect(await db.document.count({ where: { projectId: id } })).toBe(1);

    const usage = await get<UsageReport>(`/v1/projects/${id}/usage`);
    // gpt-6.2-sol ships with its price, so every call in this flow is priced.
    expect(usage.totals).toMatchObject({ shots: plan.stats.shots, unpriced: false });
    expect(usage.totals.costUsd).toBeGreaterThan(0);
    expect(usage.totals.calls).toBeGreaterThan(5);
    expect(usage.rows.filter((r) => r.code).map((r) => r.step)).toEqual(
      expect.arrayContaining(['split_story', 'quality_gates', 'render_pdf']),
    );
    const csv = await app.inject({ method: 'GET', url: `/v1/projects/${id}/usage.csv` });
    expect(csv.headers['content-type']).toContain('text/csv');
    expect(csv.body.split('\r\n')[0]).toBe(
      'time,shot_id,step,model,input_tokens,output_tokens,images,gpu_seconds,cost_usd,note',
    );
    expect(csv.body).toMatch(/\r\n,,TOTAL,,/);
  });

  it('records a problem when a job keeps failing, and retries it on request', async () => {
    const created = await post<ProjectView>('/v1/projects', {
      entryPath: 'idea',
      inputs: [{ kind: 'idea', text: 'A lighthouse.' }],
    });
    const job = queue.take('project.ingest.v2');
    await expect(
      service.runJob('project.ingest.v2', job, 0, () => Promise.reject(new GatewayError('overloaded', 'busy'))),
    ).rejects.toThrow();
    await service.runJob('project.ingest.v2', job, 2, () => Promise.reject(new GatewayError('overloaded', 'busy')));
    const failed = await get<ProjectView>(`/v1/projects/${created.body.id}`);
    expect(failed).toMatchObject({ activity: null, problem: { code: 'overloaded' } });

    const retried = await post<ProjectView>(`/v1/projects/${created.body.id}/retry`, {});
    expect(retried.body).toMatchObject({ problem: null, activity: 'drafting' });
    expect(queue.sent.map((s) => s.name)).toEqual(['project.ingest.v2']);
  });

  it('replays a repeated create with the same Idempotency-Key instead of creating twice', async () => {
    const before = await db.project.count();
    const body = { entryPath: 'idea', inputs: [{ kind: 'idea', text: 'Paper boats.' }] };
    const headers = { 'idempotency-key': 'create-paper-boats-1' };
    const a = await app.inject({ method: 'POST', url: '/v1/projects', payload: body, headers });
    const b = await app.inject({ method: 'POST', url: '/v1/projects', payload: body, headers });
    expect(b.statusCode).toBe(201);
    expect(b.headers['idempotent-replay']).toBe('true');
    expect(b.json<ProjectView>().id).toBe(a.json<ProjectView>().id);
    expect(await db.project.count()).toBe(before + 1);
    const other = await app.inject({
      method: 'POST',
      url: '/v1/projects',
      payload: { ...body, inputs: [{ kind: 'idea', text: 'x' }] },
      headers,
    });
    expect(other.statusCode).toBe(422);
  });

  it('lets a retry take over an idempotency key abandoned mid-request, and asks a live one to wait', async () => {
    const body = { entryPath: 'idea', inputs: [{ kind: 'idea', text: 'A kite festival.' }] };
    const headers = { 'idempotency-key': 'abandoned-key-0001' };
    const first = await app.inject({ method: 'POST', url: '/v1/projects', payload: body, headers });
    expect(first.statusCode).toBe(201);
    const where = { tenantId_key: { tenantId: DEFAULT_TENANT_ID, key: `${DEFAULT_OWNER_ID}:abandoned-key-0001` } };

    // Still running (the process may be working on it): the retry is asked to wait, as a transient 409.
    await db.idempotencyKey.update({
      where,
      data: { statusCode: null, response: Prisma.DbNull, createdAt: new Date() },
    });
    const live = await app.inject({ method: 'POST', url: '/v1/projects', payload: body, headers });
    expect(live.statusCode).toBe(409);
    expect(live.headers['retry-after']).toBe('5');
    expect(live.json()).toMatchObject({ code: 'request_in_progress' });

    // Abandoned by a crashed process long ago: the retry takes the key over and runs.
    await db.idempotencyKey.update({ where, data: { createdAt: new Date(Date.now() - 11 * 60 * 1000) } });
    const takeover = await app.inject({ method: 'POST', url: '/v1/projects', payload: body, headers });
    expect(takeover.statusCode).toBe(201);
    expect(takeover.json<ProjectView>().id).not.toBe(first.json<ProjectView>().id);
  });

  it('accepts the same upload attached twice', async () => {
    const upload = await db.upload.create({
      data: {
        tenantId: DEFAULT_TENANT_ID,
        createdBy: DEFAULT_OWNER_ID,
        kind: 'pdf',
        fileName: 'story.pdf',
        sizeBytes: 10,
        contentType: 'application/pdf',
        storageKey: 'k',
        status: 'ready',
        extractedText: 'Scene 1\n\nA story.',
      },
    });
    const res = await post<ProjectView>('/v1/projects', {
      entryPath: 'story',
      inputs: [
        { kind: 'upload', uploadId: upload.id },
        { kind: 'upload', uploadId: upload.id },
      ],
    });
    expect(res.status).toBe(201);
  });

  it('deletes a project: gone from the list and every endpoint, audited, and its jobs stop', async () => {
    const created = await post<ProjectView>('/v1/projects', {
      entryPath: 'idea',
      inputs: [{ kind: 'idea', text: 'A lantern festival.' }],
    });
    const id = created.body.id;
    const job = queue.take('project.ingest.v2');
    const del = await app.inject({
      method: 'DELETE',
      url: `/v1/projects/${id}`,
      headers: { 'idempotency-key': 'delete-lantern-0001' },
    });
    expect(del.statusCode).toBe(204);
    expect((await app.inject({ method: 'GET', url: `/v1/projects/${id}` })).statusCode).toBe(404);
    expect((await get<{ projects: ProjectView[] }>('/v1/projects')).projects.some((p) => p.id === id)).toBe(false);
    expect(await db.auditLog.count({ where: { action: 'project.delete', target: `project:${id}` } })).toBe(1);
    // A job queued before the delete finds the project gone and does nothing (no model call is made).
    calls.length = 0;
    await service.ingest(job);
    expect(calls).toEqual([]);
    // Deleting again is a 404, not an error.
    expect((await app.inject({ method: 'DELETE', url: `/v1/projects/${id}` })).statusCode).toBe(404);
  });

  it('lists projects and validates requests', async () => {
    const list = await get<{ projects: ProjectView[]; totals: { projects: number } }>('/v1/projects');
    expect(list.totals.projects).toBe(list.projects.length);
    const bad = await post('/v1/projects', { entryPath: 'story', inputs: [{ kind: 'idea', text: 'only an idea' }] });
    expect(bad.status).toBe(422);
    const uploads = await post('/v1/uploads', {
      kind: 'pdf',
      fileName: 'a.pdf',
      sizeBytes: 10,
      contentType: 'application/pdf',
    });
    expect(uploads).toMatchObject({ status: 503, body: { code: 'storage_not_configured' } });
  });
});
