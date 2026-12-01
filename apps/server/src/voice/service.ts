import { createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import {
  castVoices,
  isGatewayError,
  lineDirection,
  reviewTake,
  sameWords,
  type CallContext,
  type GatewayConfigPort,
  type ImageInput,
  type ModelGateway,
} from '@gcu/core';
import { Prisma, type Db } from '@gcu/db';
import {
  LineReview,
  PRESET_VOICES,
  VOICE_UPLOAD_TYPES,
  type AgentRole,
  type CastView,
  type Character,
  type LineView,
  type PlanView,
  type TakeView,
  type VoiceCastRequest,
  type VoiceCost,
  type VoiceDecisionRequest,
  type VoiceExportView,
  type VoiceLinesRequest,
  type VoiceMode,
  type VoicePhase,
  type VoiceRecordedRequest,
  type VoiceUploadRequest,
  type VoiceUploadTicket,
  type VoiceView,
} from '@gcu/shared';
import { projectScope, type Actor } from '../actor.js';
import { publish } from '../events/bus.js';
import { joinLines } from '../export/pdf.js';
import { JOB_RETRY_LIMIT, QUEUES, retryLimitFor, type JobQueue, type ProjectJob } from '../jobs/queue.js';
import type { Logger } from '../logger.js';
import { HttpProblem } from '../problems.js';
import type { PlanService } from '../projects/plan-service.js';
import { lockProject, TX_OPTIONS } from '../projects/service.js';
import type { ProjectRow } from '../projects/views.js';
import type { ObjectStorage } from '../storage/s3.js';
import { asWav, fitToShot, normaliseRecording, wavInfo, wavToMp3 } from './audio.js';
import { voiceExportZip } from './export.js';

/**
 * Track 03, "Voice" (KICKOFF.md section 11c): cast a voice per speaking character (approved), then perform every line
 * in its direction, two takes a round, each checked cheapest first (words by transcription and length in code, then
 * emotion and voice by an audio model), the best take picked; the creator approves every line in script order or
 * retakes it with a note. Every take is a versioned row; every model call is metered.
 */

type TakeRow = Prisma.VoiceTakeGetPayload<object>;

export interface CastState {
  mode: VoiceMode;
  preset: string | null;
  /** A designed or recorded voice's ID from the provider. */
  voiceId: string | null;
  designPrompt: string;
  /** Kept in every line's direction: age, timbre, pace. */
  voiceNotes: string;
  /** Presets the creator turned down, never offered again. */
  rejected: string[];
  comment: string | null;
  status: 'preparing' | 'ready' | 'approved' | 'failed';
  error: string | null;
  approvedAt: string | null;
}

export interface VoiceState {
  planVersion: number;
  startedAt: string;
  cast: Record<string, CastState>;
}

interface UploadClaims {
  p: string;
  c: string;
  part: string;
  key: string;
  n: number;
  exp: number;
}

export interface VoiceDeps {
  db: Db;
  gateway: ModelGateway;
  config: GatewayConfigPort;
  plans: PlanService;
  queue: JobQueue;
  storage: ObjectStorage | null;
  appSecret: Buffer;
  logger: Logger;
}

/** Usage-log steps of this track. */
export const VOICE_STEPS = [
  'voice_cast',
  'voice_design',
  'voice_audition',
  'line_take',
  'line_transcribe',
  'line_review',
];

/** Takes drawn per round, and the most a round may grow to before a person decides. */
const TAKES_PER_ROUND = 2;
const MAX_TAKES_PER_ROUND = 3;
const MAX_AUDIO_BYTES = 25 * 1024 * 1024;
const UPLOAD_TTL_MS = 15 * 60 * 1000;
const ACTIVE = new Set(['queued', 'generating']);
/** Seconds of audio are 25 tokens each on Gemini TTS; a line is about 3 s. Estimates only. */
const EST = {
  lineSec: 3,
  ttsTokensPerSec: 25,
  ttsIn: 120,
  transcribeIn: 120,
  transcribeOut: 20,
  reviewIn: 1_500,
  reviewOut: 250,
};

export interface PlannedLine {
  lineKey: string;
  shotId: string;
  sceneId: string;
  order: number;
  speakerId: string;
  text: string;
  delivery: string;
  emotion: string;
  shotSec: number;
}

/** Every line of the locked plan in script order, named by shot and place in the shot (S03_SH03_L01). */
export function plannedLines(plan: PlanView): PlannedLine[] {
  const out: PlannedLine[] = [];
  for (const s of plan.scenes) {
    for (const shot of s.scene?.shots ?? []) {
      shot.dialogue.forEach((d, i) => {
        out.push({
          lineKey: `${shot.shotId}_L${String(i + 1).padStart(2, '0')}`,
          shotId: shot.shotId,
          sceneId: s.scene!.sceneId,
          order: out.length + 1,
          speakerId: d.speakerId,
          text: joinLines(d.lineIds.map((id) => plan.dialogue[id]?.text ?? '')),
          delivery: d.delivery,
          emotion: shot.emotion,
          shotSec: shot.durationSec,
        });
      });
    }
  }
  return out;
}

function speakerOf(plan: PlanView, id: string): Character {
  return (
    plan.characters.find((c) => c.characterId === id) ?? {
      characterId: id,
      name: id.charAt(0).toUpperCase() + id.slice(1),
      role: 'Speaking part',
      look: 'Not described',
      personalityAndVoice: 'Not described',
    }
  );
}

/** The audition line: the character's most demanding line (the longest direction, then the longest line). */
function auditionLine(lines: PlannedLine[], speakerId: string): PlannedLine | undefined {
  return [...lines.filter((l) => l.speakerId === speakerId)].sort(
    (a, b) => b.delivery.length - a.delivery.length || b.text.length - a.text.length,
  )[0];
}

function voiceState(project: ProjectRow): VoiceState | null {
  const v = project.voice as Partial<VoiceState> | null;
  if (!v || typeof v.planVersion !== 'number' || !v.cast) return null;
  return { planVersion: v.planVersion, startedAt: v.startedAt ?? new Date(0).toISOString(), cast: v.cast };
}

function money(d: Prisma.Decimal | number): number {
  return Math.round((typeof d === 'number' ? d : d.toNumber()) * 1e6) / 1e6;
}

function latestRound(rows: TakeRow[], kind: string, subject: string): TakeRow[] {
  const mine = rows.filter((r) => r.kind === kind && r.subject === subject);
  const v = Math.max(0, ...mine.map((r) => r.version));
  return mine.filter((r) => r.version === v).sort((a, b) => a.take - b.take);
}

/** The voice a cast entry speaks with: a provider voice ID, else the preset name. */
function voiceOf(c: CastState): string {
  return c.voiceId ?? c.preset ?? 'Kore';
}

export class VoiceService {
  constructor(private readonly d: VoiceDeps) {}

  // ---------------------------------------------------------------- reads

  async #project(actor: Actor, id: string): Promise<ProjectRow> {
    const row = await this.d.db.project.findFirst({ where: { id, ...projectScope(actor), deletedAt: null } });
    if (!row) throw new HttpProblem(404, 'not_found', 'Project not found');
    return row;
  }

  async #lockedPlan(project: ProjectRow, version?: number): Promise<PlanView> {
    const row = await this.d.db.plan.findFirst({
      where: { projectId: project.id, status: 'locked', ...(version ? { version } : {}) },
      orderBy: { version: 'desc' },
    });
    if (!row)
      throw new HttpProblem(409, 'plan_not_locked', 'Approve the shot plan first: lines come from the locked plan');
    return this.d.plans.view(project, row.version);
  }

  #storage(): ObjectStorage {
    if (!this.d.storage)
      throw new HttpProblem(503, 'storage_not_configured', 'File storage is not set up, so audio cannot be saved');
    return this.d.storage;
  }

  async #takeView(r: TakeRow): Promise<TakeView> {
    const review = r.review ? LineReview.safeParse(r.review) : null;
    return {
      id: r.id,
      kind: r.kind === 'audition' ? 'audition' : 'line',
      subject: r.subject,
      version: r.version,
      take: r.take,
      status: r.status,
      url: r.storageKey && this.d.storage ? await this.d.storage.presignGet(r.storageKey) : null,
      durationSec: r.durationSec ? Math.round(r.durationSec.toNumber() * 10) / 10 : null,
      transcript: r.transcript,
      wordsExact: r.wordsExact,
      fitsShot: r.fitsShot,
      fitted: r.fitted,
      review: review?.success ? review.data : null,
      direction: r.direction,
      comment: r.comment,
      chosen: r.chosen,
      costUsd: money(r.costUsd),
      error: r.error,
      createdAt: r.createdAt.toISOString(),
      approvedAt: r.approvedAt?.toISOString() ?? null,
    };
  }

  async view(actor: Actor, id: string): Promise<VoiceView> {
    return this.#view(await this.#project(actor, id));
  }

  async #view(project: ProjectRow): Promise<VoiceView> {
    const state = voiceState(project);
    let plan: PlanView;
    try {
      plan = await this.#lockedPlan(project, state?.planVersion);
    } catch (e) {
      if (e instanceof HttpProblem && e.body.status === 409) return emptyVoiceView(e.body.title);
      throw e;
    }
    const lines = plannedLines(plan);
    const speakers = [...new Set(lines.map((l) => l.speakerId))];
    const rows = state
      ? await this.d.db.voiceTake.findMany({ where: { projectId: project.id, planVersion: state.planVersion } })
      : [];

    const cast: CastView[] = [];
    for (const id of speakers) {
      const c = speakerOf(plan, id);
      const s = state?.cast[id];
      const audition = latestRound(rows, 'audition', id)[0];
      const status: CastView['status'] = !s
        ? 'not_started'
        : s.status === 'approved'
          ? 'approved'
          : s.status === 'failed' || audition?.status === 'failed'
            ? 'failed'
            : s.status === 'preparing' || !audition || ACTIVE.has(audition.status)
              ? 'preparing'
              : 'ready';
      cast.push({
        characterId: id,
        name: c.name,
        description: `${c.role}. ${c.personalityAndVoice}`,
        mode: s?.mode ?? 'preset',
        preset: s?.preset ?? null,
        designPrompt: s?.designPrompt ?? defaultDesignPrompt(c),
        status,
        audition: audition ? await this.#takeView(audition) : null,
        auditionLine: auditionLine(lines, id)?.text ?? '',
        lineCount: lines.filter((l) => l.speakerId === id).length,
        error: s?.error ?? audition?.error ?? null,
        approvedAt: s?.approvedAt ?? null,
      });
    }

    const lineViews: LineView[] = [];
    for (const l of lines) {
      const round = latestRound(rows, 'line', l.lineKey);
      const takes = await Promise.all(round.map((r) => this.#takeView(r)));
      const current = takes.find((t) => t.chosen) ?? takes.find((t) => t.status === 'approved') ?? null;
      const status: LineView['status'] = !round.length
        ? 'not_started'
        : round.some((r) => r.status === 'approved')
          ? 'approved'
          : round.some((r) => ACTIVE.has(r.status))
            ? 'performing'
            : round.every((r) => r.status === 'failed')
              ? 'failed'
              : 'ready';
      lineViews.push({
        ...l,
        speakerName: speakerOf(plan, l.speakerId).name,
        status,
        current,
        takes,
      });
    }

    const castApproved = cast.length > 0 && cast.every((c) => c.status === 'approved');
    const linesApproved = lineViews.every((l) => l.status === 'approved');
    const phase: VoicePhase = !state ? 'not_started' : !castApproved ? 'casting' : !linesApproved ? 'lines' : 'done';
    return {
      planVersion: state?.planVersion ?? plan.version,
      phase,
      cast,
      lines: lineViews,
      presets: PRESET_VOICES,
      cost: await this.#cost(project, rows),
      estimates: await this.#estimates(project.tenantId, speakers.length, lines.length),
      canStartLines: castApproved && lineViews.some((l) => l.status === 'not_started'),
      blockedBy: null,
    };
  }

  async #cost(project: ProjectRow, rows: TakeRow[]): Promise<VoiceCost> {
    const events = await this.d.db.usageEvent.findMany({
      where: { tenantId: project.tenantId, projectId: project.id, step: { in: VOICE_STEPS } },
      select: { costUsd: true, note: true },
    });
    const totalUsd = money(events.reduce((n, e) => n + e.costUsd.toNumber(), 0));
    const approvedLines = rows.filter((r) => r.kind === 'line' && r.status === 'approved').length;
    return {
      totalUsd,
      approvedLines,
      perApprovedLine: approvedLines ? money(totalUsd / approvedLines) : null,
      unpriced: events.some((e) => e.note.includes('unpriced')),
    };
  }

  async #price(tenantId: string, role: AgentRole, inTok: number, outTok: number): Promise<number | null> {
    const p = (await this.d.config.resolveProfile(tenantId, role))?.primary.pricing;
    if (!p || p.inPerMTok === null || p.outPerMTok === null) return null;
    return (inTok * p.inPerMTok + outTok * p.outPerMTok) / 1e6;
  }

  async #estimates(tenantId: string, speakers: number, lines: number): Promise<VoiceView['estimates']> {
    const [tts, words, review] = await Promise.all([
      this.#price(tenantId, 'voice_actor', EST.ttsIn, EST.lineSec * EST.ttsTokensPerSec),
      this.#price(tenantId, 'transcriber', EST.transcribeIn, EST.transcribeOut),
      this.#price(tenantId, 'audio_reviewer', EST.reviewIn, EST.reviewOut),
    ]);
    const round = (n: number | null) => (n === null ? null : Math.round(n * 1000) / 1000);
    const take = tts === null || words === null || review === null ? null : tts + words + review;
    return {
      cast: round(review === null || tts === null ? null : speakers * (review + tts)),
      lines: round(take === null ? null : lines * TAKES_PER_ROUND * take),
    };
  }

  // ---------------------------------------------------------------- casting

  /** Starts the step: one casting pass picks a different preset voice for every speaking character, then auditions. */
  async start(actor: Actor, id: string): Promise<VoiceView> {
    const project = await this.#project(actor, id);
    const plan = await this.#lockedPlan(project);
    this.#storage();
    const lines = plannedLines(plan);
    if (!lines.length) throw new HttpProblem(409, 'no_dialogue', 'This plan has no dialogue to voice');
    await this.d.db.$transaction(async (tx) => {
      const locked = await lockProject(tx, project.id);
      if (voiceState(locked)?.planVersion === plan.version) return;
      const cast: Record<string, CastState> = {};
      for (const sid of new Set(lines.map((l) => l.speakerId))) {
        cast[sid] = {
          mode: 'preset',
          preset: null,
          voiceId: null,
          designPrompt: defaultDesignPrompt(speakerOf(plan, sid)),
          voiceNotes: '',
          rejected: [],
          comment: null,
          status: 'preparing',
          error: null,
          approvedAt: null,
        };
      }
      const state: VoiceState = { planVersion: plan.version, startedAt: new Date().toISOString(), cast };
      await tx.project.update({
        where: { id: project.id },
        data: { voice: state as unknown as Prisma.InputJsonValue },
      });
      await this.d.queue.send(QUEUES.voiceCast, { tenantId: project.tenantId, projectId: project.id, target: '*' }, tx);
      await publish(tx, project.id, 'voice.updated', { phase: 'casting' });
    }, TX_OPTIONS);
    return this.#view(await this.#project(actor, id));
  }

  async #updateCast(
    tx: Prisma.TransactionClient,
    projectId: string,
    characterId: string,
    change: (c: CastState, s: VoiceState) => CastState,
  ): Promise<{ state: VoiceState; cast: CastState }> {
    const locked = await lockProject(tx, projectId);
    const state = voiceState(locked);
    if (!state) throw new HttpProblem(409, 'voice_not_started', 'Start the Voice step first');
    const before = state.cast[characterId];
    if (!before) throw new HttpProblem(404, 'unknown_character', 'This character has no lines to voice');
    const cast = change(before, state);
    const next: VoiceState = { ...state, cast: { ...state.cast, [characterId]: cast } };
    await tx.project.update({ where: { id: projectId }, data: { voice: next as unknown as Prisma.InputJsonValue } });
    return { state: next, cast };
  }

  /** Choose a preset voice, or design one from a written description. Either way a new audition follows. */
  async setCast(actor: Actor, id: string, characterId: string, req: VoiceCastRequest): Promise<VoiceView> {
    const project = await this.#project(actor, id);
    await this.d.db.$transaction(async (tx) => {
      const { state } = await this.#updateCast(tx, project.id, characterId, (c) => {
        if (c.status === 'approved') {
          throw new HttpProblem(409, 'cast_approved', 'This voice is approved; lines already use it');
        }
        return req.mode === 'preset'
          ? { ...c, mode: 'preset', preset: req.preset, voiceId: null, status: 'preparing', error: null }
          : { ...c, mode: 'designed', designPrompt: req.designPrompt, voiceId: null, status: 'preparing', error: null };
      });
      if (req.mode === 'preset')
        await this.#queueAudition(tx, project, state.planVersion, characterId, state.cast[characterId]!);
      else
        await this.d.queue.send(
          QUEUES.voiceCast,
          { tenantId: project.tenantId, projectId: project.id, target: characterId },
          tx,
        );
      await publish(tx, project.id, 'voice.updated', { characterId });
    }, TX_OPTIONS);
    return this.#view(await this.#project(actor, id));
  }

  /** Approve a character's voice, or turn it down with a comment: a different voice is cast and auditioned. */
  async decideCast(actor: Actor, id: string, characterId: string, req: VoiceDecisionRequest): Promise<VoiceView> {
    const project = await this.#project(actor, id);
    await this.d.db.$transaction(async (tx) => {
      const rows = await tx.voiceTake.findMany({
        where: { projectId: project.id, kind: 'audition', subject: characterId },
      });
      const audition = latestRound(rows, 'audition', characterId)[0];
      const { state } = await this.#updateCast(tx, project.id, characterId, (c) => {
        if (req.decision === 'approve') {
          if (audition?.status !== 'ready' && audition?.status !== 'approved') {
            throw new HttpProblem(409, 'not_ready', 'Listen to the audition first; it is not ready yet');
          }
          return { ...c, status: 'approved', approvedAt: new Date().toISOString() };
        }
        return {
          ...c,
          status: 'preparing',
          approvedAt: null,
          comment: req.comment,
          rejected: c.mode === 'preset' && c.preset ? [...new Set([...c.rejected, c.preset])] : c.rejected,
          preset: c.mode === 'preset' ? null : c.preset,
          error: null,
        };
      });
      if (req.decision === 'approve' && audition?.status === 'ready') {
        await tx.voiceTake.update({ where: { id: audition.id }, data: { status: 'approved', approvedAt: new Date() } });
      }
      if (req.decision === 'reject') {
        if (audition && audition.status !== 'superseded') {
          await tx.voiceTake.update({ where: { id: audition.id }, data: { status: 'superseded' } });
        }
        const c = state.cast[characterId]!;
        // A preset is re-cast with the comment; a designed voice is designed again with the comment added.
        if (c.mode === 'designed') {
          await this.#updateCast(tx, project.id, characterId, (x) => ({
            ...x,
            designPrompt: `${x.designPrompt} ${req.comment}`.slice(0, 800),
          }));
        }
        await this.d.queue.send(
          QUEUES.voiceCast,
          { tenantId: project.tenantId, projectId: project.id, target: characterId },
          tx,
        );
      }
      await publish(tx, project.id, 'voice.updated', { characterId });
    }, TX_OPTIONS);
    return this.#view(await this.#project(actor, id));
  }

  async #queueAudition(
    tx: Prisma.TransactionClient,
    project: ProjectRow,
    planVersion: number,
    characterId: string,
    cast: CastState,
  ): Promise<void> {
    const last = await tx.voiceTake.findFirst({
      where: { projectId: project.id, planVersion, kind: 'audition', subject: characterId },
      orderBy: { version: 'desc' },
    });
    if (last && last.status !== 'superseded' && last.status !== 'approved') {
      await tx.voiceTake.update({ where: { id: last.id }, data: { status: 'superseded' } });
    }
    const row = await tx.voiceTake.create({
      data: {
        tenantId: project.tenantId,
        projectId: project.id,
        planVersion,
        kind: 'audition',
        subject: characterId,
        version: (last?.version ?? 0) + 1,
        take: 1,
        voice: voiceOf(cast),
        comment: cast.comment,
      },
    });
    await this.d.queue.send(
      QUEUES.voiceTake,
      { tenantId: project.tenantId, projectId: project.id, target: row.id },
      tx,
    );
  }

  // ---------------------------------------------------------------- lines

  /** Performs the given lines (or every line not yet performed): one round of takes each. Needs the cast approved. */
  async startLines(actor: Actor, id: string, req: VoiceLinesRequest): Promise<VoiceView> {
    const project = await this.#project(actor, id);
    const state = voiceState(project);
    if (!state) throw new HttpProblem(409, 'voice_not_started', 'Start the Voice step first');
    const plan = await this.#lockedPlan(project, state.planVersion);
    const wanted = req.lineKeys ? new Set(req.lineKeys) : null;
    const lines = plannedLines(plan).filter((l) => !wanted || wanted.has(l.lineKey));
    if (wanted && lines.length !== wanted.size)
      throw new HttpProblem(422, 'unknown_line', 'One of these lines is not in the plan');
    const notCast = [...new Set(lines.map((l) => l.speakerId))].filter((s) => state.cast[s]?.status !== 'approved');
    if (notCast.length) {
      throw new HttpProblem(
        409,
        'cast_not_approved',
        `Approve the voice for ${notCast.map((s) => speakerOf(plan, s).name).join(', ')} first`,
      );
    }
    const existing = await this.d.db.voiceTake.findMany({
      where: { projectId: project.id, planVersion: state.planVersion, kind: 'line' },
      select: { subject: true },
    });
    const done = new Set(existing.map((e) => e.subject));
    await this.d.db.$transaction(async (tx) => {
      await lockProject(tx, project.id);
      for (const l of lines) {
        if (done.has(l.lineKey)) continue;
        await this.#queueRound(tx, project, state, l, 1, null);
      }
      await publish(tx, project.id, 'voice.updated', { phase: 'lines' });
    }, TX_OPTIONS);
    return this.#view(await this.#project(actor, id));
  }

  async #queueRound(
    tx: Prisma.TransactionClient,
    project: ProjectRow,
    state: VoiceState,
    line: PlannedLine,
    version: number,
    comment: string | null,
  ): Promise<void> {
    const cast = state.cast[line.speakerId]!;
    const direction = lineDirection({
      voiceNotes: cast.voiceNotes,
      delivery: line.delivery,
      emotion: line.emotion,
      shotSec: line.shotSec,
      comment,
    });
    for (let take = 1; take <= TAKES_PER_ROUND; take++) {
      await tx.voiceTake.create({
        data: {
          tenantId: project.tenantId,
          projectId: project.id,
          planVersion: state.planVersion,
          kind: 'line',
          subject: line.lineKey,
          version,
          take,
          voice: voiceOf(cast),
          direction,
          comment,
        },
      });
    }
    await this.d.queue.send(
      QUEUES.voiceLine,
      { tenantId: project.tenantId, projectId: project.id, target: `${line.lineKey}:${version}` },
      tx,
    );
  }

  /** Approve a line's chosen take, or retake the line with a one-line note (only that line is performed again). */
  async decideLine(actor: Actor, id: string, lineKey: string, req: VoiceDecisionRequest): Promise<VoiceView> {
    const project = await this.#project(actor, id);
    const state = voiceState(project);
    if (!state) throw new HttpProblem(409, 'voice_not_started', 'Start the Voice step first');
    const plan = await this.#lockedPlan(project, state.planVersion);
    const line = plannedLines(plan).find((l) => l.lineKey === lineKey);
    if (!line) throw new HttpProblem(404, 'unknown_line', 'This line is not in the plan');
    await this.d.db.$transaction(async (tx) => {
      await lockProject(tx, project.id);
      const rows = await tx.voiceTake.findMany({
        where: { projectId: project.id, planVersion: state.planVersion, kind: 'line', subject: lineKey },
      });
      const round = latestRound(rows, 'line', lineKey);
      if (!round.length) throw new HttpProblem(409, 'not_performed', 'This line has not been performed yet');
      if (round.some((r) => ACTIVE.has(r.status)))
        throw new HttpProblem(409, 'still_performing', 'This line is still being performed');
      if (req.decision === 'approve') {
        const chosen =
          round.find((r) => r.chosen && r.status === 'ready') ?? round.find((r) => r.status === 'approved');
        if (!chosen) throw new HttpProblem(409, 'no_take', 'There is no usable take to approve; retake the line');
        if (chosen.status === 'ready') {
          await tx.voiceTake.update({ where: { id: chosen.id }, data: { status: 'approved', approvedAt: new Date() } });
        }
      } else {
        await tx.voiceTake.updateMany({
          where: { id: { in: round.map((r) => r.id) }, status: { not: 'superseded' } },
          data: { status: 'superseded', chosen: false },
        });
        await this.#queueRound(tx, project, state, line, round[0]!.version + 1, req.comment);
      }
      await publish(tx, project.id, 'voice.updated', { lineKey });
    }, TX_OPTIONS);
    return this.#view(await this.#project(actor, id));
  }

  /** The creator prefers another take of the same round. */
  async chooseTake(actor: Actor, id: string, takeId: string): Promise<VoiceView> {
    const project = await this.#project(actor, id);
    await this.d.db.$transaction(async (tx) => {
      await lockProject(tx, project.id);
      const take = await tx.voiceTake.findFirst({ where: { id: takeId, projectId: project.id, kind: 'line' } });
      if (!take) throw new HttpProblem(404, 'not_found', 'Take not found');
      if (take.status !== 'ready')
        throw new HttpProblem(409, 'not_ready', 'Only a finished, unapproved take can be chosen');
      await tx.voiceTake.updateMany({
        where: { projectId: project.id, kind: 'line', subject: take.subject, version: take.version },
        data: { chosen: false },
      });
      await tx.voiceTake.update({ where: { id: take.id }, data: { chosen: true } });
      await publish(tx, project.id, 'voice.updated', { lineKey: take.subject });
    }, TX_OPTIONS);
    return this.#view(await this.#project(actor, id));
  }

  /** Tries a failed line round, audition or casting again when a person asks. */
  async retry(actor: Actor, id: string, target: { lineKey?: string; characterId?: string }): Promise<VoiceView> {
    const project = await this.#project(actor, id);
    const state = voiceState(project);
    if (!state) throw new HttpProblem(409, 'voice_not_started', 'Start the Voice step first');
    await this.d.db.$transaction(async (tx) => {
      await lockProject(tx, project.id);
      if (target.lineKey) {
        const rows = await tx.voiceTake.findMany({
          where: { projectId: project.id, planVersion: state.planVersion, kind: 'line', subject: target.lineKey },
        });
        const round = latestRound(rows, 'line', target.lineKey);
        const failed = round.filter((r) => r.status === 'failed');
        if (!failed.length) throw new HttpProblem(409, 'nothing_to_retry', 'Nothing failed on this line');
        await tx.voiceTake.updateMany({
          where: { id: { in: failed.map((r) => r.id) } },
          data: { status: 'queued', error: null },
        });
        await this.d.queue.send(
          QUEUES.voiceLine,
          { tenantId: project.tenantId, projectId: project.id, target: `${target.lineKey}:${round[0]!.version}` },
          tx,
        );
      } else if (target.characterId) {
        const { state: s } = await this.#updateCast(tx, project.id, target.characterId, (c) => ({
          ...c,
          status: 'preparing',
          error: null,
        }));
        const c = s.cast[target.characterId]!;
        if (c.preset || c.voiceId) await this.#queueAudition(tx, project, s.planVersion, target.characterId, c);
        else
          await this.d.queue.send(
            QUEUES.voiceCast,
            { tenantId: project.tenantId, projectId: project.id, target: target.characterId },
            tx,
          );
      }
      await publish(tx, project.id, 'voice.updated', target);
    }, TX_OPTIONS);
    return this.#view(await this.#project(actor, id));
  }

  // ---------------------------------------------------------------- recorded voices

  #sign(payload: object): string {
    const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
    return `${body}.${createHmac('sha256', this.d.appSecret).update(`voice-upload.${body}`).digest('base64url')}`;
  }

  #verify(token: string): UploadClaims {
    const [body, mac] = token.split('.');
    if (!body || !mac) throw new HttpProblem(422, 'invalid_token', 'This upload link is not valid');
    const expected = createHmac('sha256', this.d.appSecret).update(`voice-upload.${body}`).digest();
    const given = Buffer.from(mac, 'base64url');
    if (given.length !== expected.length || !timingSafeEqual(given, expected)) {
      throw new HttpProblem(422, 'invalid_token', 'This upload link is not valid');
    }
    const claims = JSON.parse(Buffer.from(body, 'base64url').toString()) as UploadClaims;
    if (claims.exp < Date.now()) throw new HttpProblem(410, 'upload_expired', 'The upload took too long; try again');
    return claims;
  }

  /** A signed upload slot for a recording of a real voice, or of its speaker's consent statement. */
  async uploadTicket(actor: Actor, id: string, req: VoiceUploadRequest): Promise<VoiceUploadTicket> {
    const project = await this.#project(actor, id);
    const state = voiceState(project);
    if (!state?.cast[req.characterId])
      throw new HttpProblem(404, 'unknown_character', 'This character has no lines to voice');
    if (!(VOICE_UPLOAD_TYPES as readonly string[]).includes(req.contentType)) {
      throw new HttpProblem(422, 'unsupported_type', 'Upload a WAV, MP3, M4A, WebM or Ogg recording');
    }
    const key = `tenants/${project.tenantId}/projects/${project.id}/voice/uploads/${randomUUID()}`;
    const put = await this.#storage().presignPut(key, req.contentType, req.sizeBytes);
    const exp = Date.now() + UPLOAD_TTL_MS;
    return {
      token: this.#sign({ p: project.id, c: req.characterId, part: req.part, key, n: req.sizeBytes, exp }),
      url: put.url,
      headers: put.headers,
      expiresAt: new Date(exp).toISOString(),
    };
  }

  /** Replicates a voice from the creator's own recording and consent statement, then auditions it. */
  async useRecording(actor: Actor, id: string, req: VoiceRecordedRequest): Promise<VoiceView> {
    const project = await this.#project(actor, id);
    const source = this.#verify(req.sourceToken);
    const consent = this.#verify(req.consentToken);
    if (
      source.p !== project.id ||
      consent.p !== project.id ||
      source.c !== req.characterId ||
      consent.c !== req.characterId
    ) {
      throw new HttpProblem(422, 'invalid_token', 'These uploads are not for this character');
    }
    if (source.part !== 'source' || consent.part !== 'consent') {
      throw new HttpProblem(422, 'invalid_token', 'Upload the voice recording and the consent statement separately');
    }
    const storage = this.#storage();
    const toWav = async (key: string) => {
      try {
        return await normaliseRecording(await storage.getBytes(key, MAX_AUDIO_BYTES));
      } catch {
        throw new HttpProblem(422, 'not_audio', 'That file could not be read as a recording');
      }
    };
    const [src, con] = await Promise.all([toWav(source.key), toWav(consent.key)]);
    const srcKey = `${source.key}.wav`;
    const conKey = `${consent.key}.wav`;
    await Promise.all([storage.putBytes(srcKey, src, 'audio/wav'), storage.putBytes(conKey, con, 'audio/wav')]);
    await this.d.db.$transaction(async (tx) => {
      await this.#updateCast(tx, project.id, req.characterId, (c) => ({
        ...c,
        mode: 'recorded',
        voiceId: null,
        status: 'preparing',
        error: null,
        approvedAt: null,
        designPrompt: JSON.stringify({ source: srcKey, consent: conKey }),
      }));
      await this.d.queue.send(
        QUEUES.voiceCast,
        { tenantId: project.tenantId, projectId: project.id, target: req.characterId },
        tx,
      );
      await publish(tx, project.id, 'voice.updated', { characterId: req.characterId });
    }, TX_OPTIONS);
    return this.#view(await this.#project(actor, id));
  }

  // ---------------------------------------------------------------- export

  async export(actor: Actor, id: string): Promise<VoiceExportView> {
    const project = await this.#project(actor, id);
    const state = voiceState(project);
    if (!state) throw new HttpProblem(409, 'voice_not_started', 'Start the Voice step first');
    const view = await this.#view(project);
    const rows = await this.d.db.voiceTake.findMany({
      where: { projectId: project.id, planVersion: state.planVersion },
    });
    const events = await this.d.db.usageEvent.findMany({
      where: { tenantId: project.tenantId, projectId: project.id, step: { in: VOICE_STEPS } },
      orderBy: { createdAt: 'asc' },
    });
    const user = await this.d.db.user.findUnique({ where: { id: actor.userId }, select: { timeZone: true } });
    const storage = this.#storage();
    const zip = await voiceExportZip({
      title: project.title,
      view,
      rows,
      events,
      timeZone: user?.timeZone ?? 'UTC',
      read: (key) => storage.getBytes(key, MAX_AUDIO_BYTES),
    });
    if (zip.files === 0) throw new HttpProblem(409, 'nothing_to_export', 'Approve at least one line first');
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const key = `tenants/${project.tenantId}/projects/${project.id}/voice/exports/${stamp}.zip`;
    await storage.putBytes(key, zip.bytes, 'application/zip');
    const fileName = `Voice_${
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

  /** A failure after the retries marks that item for a person; nothing else stops. */
  async runJob(name: string, job: ProjectJob, retryCount: number, run: () => Promise<void>): Promise<void> {
    try {
      await run();
    } catch (e) {
      const permanent = isGatewayError(e) && !e.retryable && !e.failover;
      // "Voice creations per minute" at 0 is a setting on the Google project, not a queue: waiting cannot clear it.
      const noCustomVoices = isGatewayError(e) && /voice_creations|Voice creations/i.test(e.message);
      if (!permanent && retryCount < (noCustomVoices ? JOB_RETRY_LIMIT : retryLimitFor(e))) throw e;
      const message = isGatewayError(e)
        ? e.kind === 'rate_limited' || e.kind === 'quota'
          ? /voice_creations|Voice creations/i.test(e.message)
            ? 'Google has not enabled custom voices for this project yet (quota "Voice creations per minute" is 0). Request an increase in the Google Cloud console, or choose a preset voice.'
            : 'Google’s per-minute limit for this voice model was reached. Try again in a minute.'
          : e.message
        : e instanceof HttpProblem
          ? e.body.title
          : 'Something went wrong with this voice';
      this.d.logger.error(
        { err: e, job: name, projectId: job.projectId, target: job.target, retryCount },
        'voice job failed',
      );
      await this.#markFailed(name, job, message.slice(0, 500));
    }
  }

  async #markFailed(name: string, job: ProjectJob, message: string): Promise<void> {
    const { db } = this.d;
    await db.$transaction(async (tx) => {
      if (name === QUEUES.voiceCast) {
        const locked = await lockProject(tx, job.projectId);
        const state = voiceState(locked);
        if (state) {
          const ids = job.target === '*' ? Object.keys(state.cast) : [job.target ?? ''];
          for (const cid of ids) {
            const c = state.cast[cid];
            if (c && c.status === 'preparing') state.cast[cid] = { ...c, status: 'failed', error: message };
          }
          await tx.project.update({
            where: { id: job.projectId },
            data: { voice: state as unknown as Prisma.InputJsonValue },
          });
        }
      } else if (name === QUEUES.voiceTake) {
        await tx.voiceTake.updateMany({
          where: { id: job.target, projectId: job.projectId },
          data: { status: 'failed', error: message },
        });
      } else if (name === QUEUES.voiceLine) {
        const [lineKey, v] = (job.target ?? '').split(':');
        await tx.voiceTake.updateMany({
          where: {
            projectId: job.projectId,
            kind: 'line',
            subject: lineKey,
            version: Number(v),
            status: { in: ['queued', 'generating'] },
          },
          data: { status: 'failed', error: message },
        });
      }
      await publish(tx, job.projectId, 'voice.updated', { failed: job.target });
    });
  }

  async #jobProject(job: ProjectJob): Promise<{ project: ProjectRow; state: VoiceState; plan: PlanView } | null> {
    const project = await this.d.db.project.findFirst({
      where: { id: job.projectId, tenantId: job.tenantId, deletedAt: null },
    });
    const state = project ? voiceState(project) : null;
    if (!project || !state) return null;
    return { project, state, plan: await this.#lockedPlan(project, state.planVersion) };
  }

  #ctx(project: ProjectRow, step: string, shotId: string | null, requestId: string): CallContext {
    return { tenantId: project.tenantId, projectId: project.id, step, shotId, requestId };
  }

  /**
   * Casting (voice.cast job). target "*" casts every character still being prepared, together, so all voices differ;
   * a character ID re-casts that one (a turned-down preset, a designed voice, or a recording to replicate).
   */
  async cast(job: ProjectJob): Promise<void> {
    const ctx = await this.#jobProject(job);
    if (!ctx) return;
    const { project, plan } = ctx;
    const state = ctx.state;
    const lines = plannedLines(plan);
    const ids =
      job.target === '*'
        ? Object.keys(state.cast).filter((k) => state.cast[k]!.status === 'preparing')
        : [job.target ?? ''];
    const updates: Record<string, Partial<CastState>> = {};

    const presetIds = ids.filter(
      (cid) => state.cast[cid]?.mode === 'preset' && state.cast[cid]?.status === 'preparing',
    );
    if (presetIds.length) {
      // Voices already taken by other characters are off the table, so every voice stays different.
      const taken = Object.entries(state.cast)
        .filter(([k, c]) => !presetIds.includes(k) && c.preset)
        .map(([, c]) => c.preset!);
      const res = await castVoices(
        this.d.gateway,
        this.#ctx(project, 'voice_cast', null, `job:voice-cast:${project.id}`),
        {
          characters: presetIds.map((cid) => ({
            ...speakerOf(plan, cid),
            lines: lines.filter((l) => l.speakerId === cid).map((l) => `“${l.text}” (${l.delivery})`),
          })),
          rejected: Object.fromEntries(
            presetIds.map((cid) => [
              cid,
              { presets: [...state.cast[cid]!.rejected, ...taken], comment: state.cast[cid]!.comment },
            ]),
          ),
        },
      );
      for (const cid of presetIds) {
        const pick =
          res.value.picks.find((p) => p.characterId === cid) ??
          res.value.picks.find((p) => !Object.values(updates).some((u) => u.preset === p.preset));
        const fallback = PRESET_VOICES.find(
          (v) =>
            ![...state.cast[cid]!.rejected, ...taken, ...Object.values(updates).map((u) => u.preset)].includes(v.name),
        )!.name;
        updates[cid] = {
          preset: pick?.preset ?? fallback,
          voiceNotes: pick?.voiceNotes ?? state.cast[cid]!.voiceNotes,
        };
      }
    }

    for (const cid of ids) {
      const c = state.cast[cid];
      if (!c || c.status !== 'preparing' || c.mode === 'preset') continue;
      const name = `gcu-${project.id.slice(0, 8)}-${cid}`.slice(0, 60);
      if (c.mode === 'designed') {
        const res = await this.d.gateway.createVoice(
          'voice_actor',
          this.#ctx(project, 'voice_design', null, `job:voice-design:${cid}`),
          {
            kind: 'designed',
            displayName: name,
            description: c.designPrompt,
          },
        );
        updates[cid] = { voiceId: res.value.voiceId, voiceNotes: c.voiceNotes || shortNotes(speakerOf(plan, cid)) };
      } else {
        const files = JSON.parse(c.designPrompt || '{}') as { source?: string; consent?: string };
        if (!files.source || !files.consent)
          throw new HttpProblem(409, 'missing_recording', 'Upload the recording and the consent statement');
        const storage = this.#storage();
        const [src, con] = await Promise.all([
          storage.getBytes(files.source, MAX_AUDIO_BYTES),
          storage.getBytes(files.consent, MAX_AUDIO_BYTES),
        ]);
        const res = await this.d.gateway.createVoice(
          'voice_actor',
          this.#ctx(project, 'voice_design', null, `job:voice-replicate:${cid}`),
          {
            kind: 'replicated',
            displayName: name,
            source: { mimeType: 'audio/wav', data: src },
            consent: { mimeType: 'audio/wav', data: con },
          },
        );
        updates[cid] = { voiceId: res.value.voiceId, voiceNotes: c.voiceNotes || shortNotes(speakerOf(plan, cid)) };
      }
    }

    await this.d.db.$transaction(async (tx) => {
      const locked = await lockProject(tx, project.id);
      const fresh = voiceState(locked);
      if (!fresh) return;
      for (const [cid, u] of Object.entries(updates)) {
        const c = fresh.cast[cid];
        if (!c || c.status !== 'preparing') continue;
        fresh.cast[cid] = { ...c, ...u, comment: c.comment };
        await this.#queueAudition(tx, project, fresh.planVersion, cid, fresh.cast[cid]!);
      }
      await tx.project.update({
        where: { id: project.id },
        data: { voice: fresh as unknown as Prisma.InputJsonValue },
      });
      await publish(tx, project.id, 'voice.updated', { phase: 'casting' });
    }, TX_OPTIONS);
  }

  /** Speaks a take, measures it and stores the MP3 (voice.take job: auditions). */
  async audition(job: ProjectJob): Promise<void> {
    const ctx = await this.#jobProject(job);
    if (!ctx) return;
    const row = await this.d.db.voiceTake.findFirst({ where: { id: job.target ?? '', projectId: ctx.project.id } });
    if (!row || !ACTIVE.has(row.status)) return;
    const cast = ctx.state.cast[row.subject];
    if (!cast) return;
    const line = auditionLine(plannedLines(ctx.plan), row.subject);
    if (!line) return;
    const direction = lineDirection({
      voiceNotes: cast.voiceNotes,
      delivery: line.delivery,
      emotion: line.emotion,
      shotSec: line.shotSec,
      comment: null,
    });
    await this.d.db.voiceTake.update({
      where: { id: row.id },
      data: { status: 'generating', attempts: { increment: 1 }, direction },
    });
    const res = await this.d.gateway.speak(
      'voice_actor',
      this.#ctx(ctx.project, 'voice_audition', line.shotId, `job:${row.id}`),
      { text: line.text, style: direction, voice: row.voice },
    );
    const wav = asWav(res.value.audio, res.value.mimeType);
    const mp3 = await wavToMp3(wav);
    const key = `tenants/${ctx.project.tenantId}/projects/${ctx.project.id}/voice/p${row.planVersion}/audition/${row.subject}-v${row.version}.mp3`;
    await this.#storage().putBytes(key, mp3, 'audio/mpeg');
    // The WAV is kept beside it: the reviewer compares each line's voice with this audition.
    await this.#storage().putBytes(`${key}.wav`, wav, 'audio/wav');
    await this.d.db.$transaction(async (tx) => {
      const fresh = await tx.voiceTake.findUnique({ where: { id: row.id } });
      if (!fresh || !ACTIVE.has(fresh.status)) return;
      await tx.voiceTake.update({
        where: { id: row.id },
        data: {
          status: 'ready',
          storageKey: key,
          durationSec: new Prisma.Decimal((wavInfo(wav)?.durationSec ?? 0).toFixed(3)),
          modelId: res.servedModel,
          costUsd: { increment: new Prisma.Decimal(res.costUsd.toFixed(6)) },
          error: null,
        },
      });
      const locked = await lockProject(tx, ctx.project.id);
      const s = voiceState(locked);
      if (s?.cast[row.subject]?.status === 'preparing') {
        s.cast[row.subject] = { ...s.cast[row.subject]!, status: 'ready' };
        await tx.project.update({
          where: { id: ctx.project.id },
          data: { voice: s as unknown as Prisma.InputJsonValue },
        });
      }
      await publish(tx, ctx.project.id, 'voice.updated', { characterId: row.subject, status: 'ready' });
    }, TX_OPTIONS);
  }

  /**
   * Performs one round of a line (voice.line job, target "S03_SH03_L01:<version>"): each take spoken, fitted to its
   * shot, transcribed and compared word for word, and only then heard by the audio reviewer; the best take is picked.
   * If no take has the exact words, one more take is drawn (at most 3 a round); then a person decides.
   */
  async line(job: ProjectJob): Promise<void> {
    const ctx = await this.#jobProject(job);
    if (!ctx) return;
    const [lineKey = '', v] = (job.target ?? '').split(':');
    const version = Number(v);
    const line = plannedLines(ctx.plan).find((l) => l.lineKey === lineKey);
    if (!line) return;
    const speaker = speakerOf(ctx.plan, line.speakerId);
    const audition = await this.#auditionInput(ctx.project.id, ctx.state.planVersion, line.speakerId);

    for (let guard = 0; guard < MAX_TAKES_PER_ROUND; guard++) {
      const round = await this.d.db.voiceTake.findMany({
        where: {
          projectId: ctx.project.id,
          planVersion: ctx.state.planVersion,
          kind: 'line',
          subject: lineKey,
          version,
        },
        orderBy: { take: 'asc' },
      });
      if (!round.length || round.some((r) => r.status === 'superseded' || r.status === 'approved')) return;
      for (const take of round.filter((r) => ACTIVE.has(r.status)))
        await this.#performTake(ctx.project, line, speaker.name, take, audition);
      const done = await this.d.db.voiceTake.findMany({
        where: {
          projectId: ctx.project.id,
          planVersion: ctx.state.planVersion,
          kind: 'line',
          subject: lineKey,
          version,
        },
      });
      if (done.some((r) => r.wordsExact) || done.length >= MAX_TAKES_PER_ROUND) break;
      // No take said the exact words: one more, within the cap.
      const last = done[0]!;
      await this.d.db.voiceTake.create({
        data: {
          tenantId: last.tenantId,
          projectId: last.projectId,
          planVersion: last.planVersion,
          kind: 'line',
          subject: lineKey,
          version,
          take: Math.max(...done.map((r) => r.take)) + 1,
          voice: last.voice,
          direction: last.direction,
          comment: last.comment,
        },
      });
    }

    await this.d.db.$transaction(async (tx) => {
      const round = await tx.voiceTake.findMany({
        where: {
          projectId: ctx.project.id,
          planVersion: ctx.state.planVersion,
          kind: 'line',
          subject: lineKey,
          version,
        },
      });
      if (round.some((r) => r.status === 'superseded' || r.chosen)) return;
      const best = pickBest(round);
      if (best) await tx.voiceTake.update({ where: { id: best.id }, data: { chosen: true } });
      await publish(tx, ctx.project.id, 'voice.updated', { lineKey, status: 'ready' });
    }, TX_OPTIONS);
  }

  async #auditionInput(projectId: string, planVersion: number, speakerId: string): Promise<ImageInput | null> {
    const a = await this.d.db.voiceTake.findFirst({
      where: { projectId, planVersion, kind: 'audition', subject: speakerId, status: 'approved' },
      orderBy: { version: 'desc' },
    });
    if (!a?.storageKey) return null;
    try {
      const wav = await this.#storage().getBytes(`${a.storageKey}.wav`, MAX_AUDIO_BYTES);
      return { label: 'Approved audition of this character’s voice', mimeType: 'audio/wav', data: wav };
    } catch {
      return null;
    }
  }

  async #performTake(
    project: ProjectRow,
    line: PlannedLine,
    speakerName: string,
    row: TakeRow,
    audition: ImageInput | null,
  ): Promise<void> {
    const { db, gateway } = this.d;
    await db.voiceTake.update({ where: { id: row.id }, data: { status: 'generating', attempts: { increment: 1 } } });
    await publish(db, project.id, 'voice.updated', { lineKey: line.lineKey, status: 'performing' });
    let cost = 0;
    const spoken = await gateway.speak('voice_actor', this.#ctx(project, 'line_take', line.shotId, `job:${row.id}`), {
      text: line.text,
      style: row.direction,
      voice: row.voice,
    });
    cost += spoken.costUsd;
    const fit = await fitToShot(asWav(spoken.value.audio, spoken.value.mimeType), line.shotSec);

    // Cheapest first: the words, by transcription; only a take with every word goes to the audio reviewer.
    const heard = await gateway.transcribe(this.#ctx(project, 'line_transcribe', line.shotId, `job:${row.id}:words`), {
      bytes: fit.wav,
      mimeType: 'audio/wav',
      fileName: `${line.lineKey}.wav`,
    });
    cost += heard.costUsd;
    const wordsExact = sameWords(line.text, heard.value);
    let review: LineReview | null = null;
    if (wordsExact) {
      const r = await reviewTake(gateway, this.#ctx(project, 'line_review', line.shotId, `job:${row.id}:review`), {
        line: line.text,
        direction: row.direction,
        character: speakerName,
        take: { label: `Take ${row.take} of this line`, mimeType: 'audio/wav', data: fit.wav },
        audition,
      });
      cost += r.costUsd;
      review = r.value;
    }

    const mp3 = await wavToMp3(fit.wav);
    const key = `tenants/${project.tenantId}/projects/${project.id}/voice/p${row.planVersion}/line/${line.lineKey}-v${row.version}-t${row.take}.mp3`;
    await this.#storage().putBytes(key, mp3, 'audio/mpeg');
    await db.voiceTake.updateMany({
      where: { id: row.id, status: { in: ['queued', 'generating'] } },
      data: {
        status: 'ready',
        storageKey: key,
        durationSec: new Prisma.Decimal(fit.durationSec.toFixed(3)),
        transcript: heard.value.slice(0, 2000),
        wordsExact,
        fitsShot: fit.fitsShot,
        fitted: fit.fitted,
        review: (review ?? Prisma.DbNull) as Prisma.InputJsonValue,
        modelId: spoken.servedModel,
        costUsd: { increment: new Prisma.Decimal(cost.toFixed(6)) },
        error: null,
      },
    });
  }
}

/** The take a round offers first: exact words, then fits the shot, then the reviewer's verdict, then direction match. */
export function pickBest<
  T extends { status: string; wordsExact: boolean | null; fitsShot: boolean | null; review: unknown; take: number },
>(round: T[]): T | null {
  const verdictScore = { approve: 3, check: 1, retake: 0 } as const;
  const score = (r: T) => {
    const rv = LineReview.safeParse(r.review);
    return (
      (r.wordsExact ? 100 : 0) +
      (r.fitsShot ? 20 : 0) +
      (rv.success
        ? verdictScore[rv.data.verdict] * 5 +
          (rv.data.matchesDirection ? 2 : 0) +
          (rv.data.voiceMatchesCharacter ? 1 : 0)
        : 0)
    );
  };
  const ready = round.filter((r) => r.status === 'ready');
  return ready.sort((a, b) => score(b) - score(a) || a.take - b.take)[0] ?? null;
}

function defaultDesignPrompt(c: Character): string {
  return `${c.name}, ${c.role}. ${c.personalityAndVoice}`.slice(0, 800);
}

function shortNotes(c: Character): string {
  return `${c.name}'s voice: ${c.personalityAndVoice}`.slice(0, 200);
}

function emptyVoiceView(reason: string): VoiceView {
  return {
    planVersion: 0,
    phase: 'not_started',
    cast: [],
    lines: [],
    presets: PRESET_VOICES,
    cost: { totalUsd: 0, approvedLines: 0, perApprovedLine: null, unpriced: false },
    estimates: { cast: null, lines: null },
    canStartLines: false,
    blockedBy: reason,
  };
}
