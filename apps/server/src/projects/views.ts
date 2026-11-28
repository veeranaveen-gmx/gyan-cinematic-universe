import { FINAL_SLOT, questionsLeft, replaySlots, type SlotDef, type SlotEvent, type SlotRecord } from '@gcu/core';
import type { Db, Prisma } from '@gcu/db';
import {
  RECOMMENDED_DEFAULTS,
  WorkspaceDefaults,
  type ChipView,
  type ConversationView,
  type Flow,
  type IssueFlag,
  type BriefRow,
  type BriefView,
  type PlanEstimate,
  type ProjectSummary,
  type ProjectView,
  type StorySceneView,
  type StoryView,
  type TurnView,
} from '@gcu/shared';

export type ProjectRow = Prisma.ProjectGetPayload<object>;
export type TurnRow = Prisma.ConversationTurnGetPayload<object>;
export type StoryRow = Prisma.StoryVersionGetPayload<object>;
type Tx = Prisma.TransactionClient | Db;

/** What a story version's `content` column holds. */
export interface StoryContent {
  title: string;
  logline: string;
  scenes: StorySceneView[];
}

/** The pinned project configuration (KICKOFF.md: the project config pins workspace defaults at start). */
export interface ProjectConfig extends Omit<WorkspaceDefaults, 'format'> {
  /** Null when the creator chose "Let the interview decide". */
  format: string | null;
}

export function projectConfig(row: ProjectRow): ProjectConfig {
  const parsed = WorkspaceDefaults.safeParse(row.configSnapshot);
  const base = parsed.success ? parsed.data : RECOMMENDED_DEFAULTS;
  const format = (row.configSnapshot as { format?: unknown } | null)?.format;
  return { ...base, format: typeof format === 'string' ? format : null };
}

// ---------- Stored turn payloads ----------

export interface QuestionPayload {
  question: string;
  why: string;
  chips: ChipView[];
  proposal: string | null;
  flag: IssueFlag | null;
  done: boolean;
  topic: string | null;
  /** True when the template fallback was used because the model's turns failed their checks. */
  fallback?: boolean;
  /** Follow-up decisions the agent added with this question. */
  registers?: SlotDef[];
}

export interface AnswerPayload {
  replyTo: string;
  chipIndex: number | null;
  text: string;
  value: string;
  storyVersionBefore: number | null;
  storyVersionAfter: number | null;
  changedParaIds: string[];
}

export interface EditPayload {
  editId: string | null;
  paraId: string | null;
  instruction: string;
  text: string;
  storyVersionBefore: number;
  storyVersionAfter: number;
  covered: string[];
  filled: Array<{ slotKey: string; value: string }>;
  changedParaIds: string[];
}

export interface SkipPayload {
  text: string;
  status: 'covered_by_edit' | 'skipped';
}

export interface SystemPayload {
  text: string;
  slots?: SlotDef[];
  /** Intent chat only: "What I already know" and the first intent paragraphs. */
  knownFacts?: BriefView['knownFacts'];
  intentParagraphs?: string[];
  /** A note the creator added to the brief when rejecting at the intent checkpoint. */
  note?: string;
}

export function slotEvents(turns: readonly TurnRow[]): SlotEvent[] {
  const events: SlotEvent[] = [];
  for (const t of turns) {
    if (t.supersededAt) continue;
    const registers = t.kind === 'question' ? (t.payload as unknown as QuestionPayload).registers : undefined;
    if (registers?.length) events.push({ kind: 'register', turnId: t.id, slots: registers });
    if (t.kind === 'system') {
      const p = t.payload as unknown as SystemPayload;
      if (p.slots?.length) events.push({ kind: 'register', turnId: t.id, slots: p.slots });
    } else if (t.kind === 'answer' && t.slotKey && t.slotKey !== FINAL_SLOT) {
      events.push({
        kind: 'answer',
        turnId: t.id,
        slotKey: t.slotKey,
        value: (t.payload as unknown as AnswerPayload).value,
      });
    } else if (t.kind === 'skip' && t.slotKey) {
      events.push({
        kind: 'skip',
        turnId: t.id,
        slotKey: t.slotKey,
        status: (t.payload as unknown as SkipPayload).status,
      });
    } else if (t.kind === 'edit') {
      const p = t.payload as unknown as EditPayload;
      events.push({ kind: 'edit', turnId: t.id, covered: p.covered, filled: p.filled });
    }
  }
  return events;
}

export interface ConversationState {
  turns: TurnRow[];
  slots: SlotRecord[];
  open: TurnRow | null;
  asked: number;
  nextSeq: number;
}

/** Live (non-superseded) turns in order, the slot state they imply, and the question waiting for an answer. */
export function conversationState(allTurns: readonly TurnRow[]): ConversationState {
  const sorted = [...allTurns].sort((a, b) => a.seq - b.seq);
  const turns = sorted.filter((t) => !t.supersededAt);
  const answered = new Set(
    turns.filter((t) => t.kind === 'answer').map((t) => (t.payload as unknown as AnswerPayload).replyTo),
  );
  const questions = turns.filter((t) => t.kind === 'question');
  const last = questions[questions.length - 1];
  const open = last && !answered.has(last.id) ? last : null;
  const asked = turns.filter((t) => t.kind === 'answer' && t.slotKey !== FINAL_SLOT).length;
  return {
    turns,
    slots: replaySlots(slotEvents(turns)),
    open,
    asked,
    nextSeq: (sorted[sorted.length - 1]?.seq ?? -1) + 1,
  };
}

export async function loadTurns(db: Tx, projectId: string, flow: Flow): Promise<TurnRow[]> {
  return db.conversationTurn.findMany({ where: { projectId, flow }, orderBy: { seq: 'asc' } });
}

function turnView(t: TurnRow, slots: readonly SlotRecord[]): TurnView {
  const targets = (t.targets as { paraIds?: string[]; sceneNos?: number[] } | null) ?? {};
  const topic = slots.find((s) => s.slotKey === t.slotKey)?.topic ?? null;
  const base: TurnView = {
    id: t.id,
    seq: t.seq,
    kind: t.kind,
    slotKey: t.slotKey,
    topic,
    question: null,
    why: null,
    flag: null,
    chips: [],
    proposal: null,
    answer: null,
    text: null,
    instruction: null,
    skipReason: null,
    targets: { paraIds: targets.paraIds ?? [], sceneNos: targets.sceneNos ?? [] },
    changedParaIds: [],
    causedBy: t.causedBy,
    done: false,
    createdAt: t.createdAt.toISOString(),
  };
  if (t.kind === 'question') {
    const p = t.payload as unknown as QuestionPayload;
    return {
      ...base,
      topic: p.topic ?? topic,
      question: p.question,
      why: p.why,
      chips: p.chips,
      proposal: p.proposal,
      flag: p.flag,
      done: p.done,
    };
  }
  if (t.kind === 'answer') {
    const p = t.payload as unknown as AnswerPayload;
    return { ...base, answer: { chipIndex: p.chipIndex, text: p.text }, changedParaIds: p.changedParaIds };
  }
  if (t.kind === 'edit') {
    const p = t.payload as unknown as EditPayload;
    return { ...base, text: p.text, instruction: p.instruction, changedParaIds: p.changedParaIds };
  }
  if (t.kind === 'skip') {
    const p = t.payload as unknown as SkipPayload;
    return { ...base, text: p.text, skipReason: p.status };
  }
  return { ...base, text: (t.payload as unknown as SkipPayload | SystemPayload).text };
}

export function conversationView(
  flow: Flow,
  state: ConversationState,
  maxTurns: number,
  storyVersion: number | null,
): ConversationView {
  const done = state.open?.slotKey === FINAL_SLOT;
  return {
    flow,
    turns: state.turns.map((t) => turnView(t, state.slots)),
    openTurnId: state.open?.id ?? null,
    questionsLeft: done ? 0 : questionsLeft({ slots: state.slots, asked: state.asked, maxTurns }),
    done,
    storyVersion,
  };
}

// ---------- Story ----------

export async function latestStory(db: Tx, projectId: string): Promise<StoryRow | null> {
  return db.storyVersion.findFirst({ where: { projectId }, orderBy: { version: 'desc' } });
}

export function storyContent(row: StoryRow): StoryContent {
  return row.content as unknown as StoryContent;
}

export function storyView(row: StoryRow, latestVersion: number): StoryView {
  const c = storyContent(row);
  return {
    version: row.version,
    parentVersion: row.parentVersion,
    title: c.title,
    logline: c.logline,
    scenes: c.scenes,
    source: row.source,
    approvedAt: row.approvedAt?.toISOString() ?? null,
    createdAt: row.createdAt.toISOString(),
    latestVersion,
  };
}

// ---------- Projects ----------

type PlanCounts = { scenes: number; shots: number };

/** Display names of the projects' owners, one query for the page. */
async function ownerNames(db: Tx, rows: ProjectRow[]): Promise<Map<string, string>> {
  const ids = [...new Set(rows.map((r) => r.ownerId))];
  if (ids.length === 0) return new Map();
  const users = await db.user.findMany({ where: { id: { in: ids } }, select: { id: true, displayName: true } });
  return new Map(users.map((u) => [u.id, u.displayName]));
}

function summary(
  row: ProjectRow,
  story: StoryRow | null,
  costUsd: number,
  plan: PlanCounts | null,
  ownerName: string | undefined,
): ProjectSummary {
  const config = projectConfig(row);
  return {
    id: row.id,
    title: row.title,
    owner: { id: row.ownerId, name: ownerName ?? 'Unknown' },
    logline: row.logline ?? (story ? storyContent(story).logline || null : null),
    stage: row.stage,
    entryPath: row.entryPath,
    detailLevel: row.detailLevel,
    format: config.format,
    activity: (row.activity as ProjectSummary['activity']) ?? null,
    storyVersion: story?.version ?? null,
    // Once a plan exists its scenes and shots are what the creator works with; before that, the story's scenes.
    sceneCount: plan?.scenes ?? (story ? storyContent(story).scenes.length : null),
    shotCount: plan && plan.shots > 0 ? plan.shots : null,
    costUsd,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

export async function projectCosts(db: Tx, tenantId: string, projectIds: string[]): Promise<Map<string, number>> {
  if (projectIds.length === 0) return new Map();
  const rows = await db.usageEvent.groupBy({
    by: ['projectId'],
    where: { tenantId, projectId: { in: projectIds } },
    _sum: { costUsd: true },
  });
  return new Map(rows.map((r) => [r.projectId ?? '', r._sum.costUsd?.toNumber() ?? 0]));
}

export async function latestStories(db: Tx, projectIds: string[]): Promise<Map<string, StoryRow>> {
  if (projectIds.length === 0) return new Map();
  // One row per project, chosen by the database (Prisma's `distinct` would load every version and filter in memory).
  const rows = await db.$queryRaw<
    Array<{
      id: string;
      tenant_id: string;
      project_id: string;
      version: number;
      parent_version: number | null;
      content: Prisma.JsonValue;
      summary: string;
      source: StoryRow['source'];
      source_turn_id: string | null;
      approved_at: Date | null;
      created_at: Date;
      extraction: Prisma.JsonValue | null;
    }>
  >`SELECT DISTINCT ON (project_id) id, tenant_id, project_id, version, parent_version, content, summary, source,
         source_turn_id, approved_at, created_at, extraction
       FROM story_versions WHERE project_id = ANY(${projectIds}::uuid[])
       ORDER BY project_id, version DESC`;
  return new Map(
    rows.map((r) => [
      r.project_id,
      {
        id: r.id,
        tenantId: r.tenant_id,
        projectId: r.project_id,
        version: r.version,
        parentVersion: r.parent_version,
        content: r.content,
        summary: r.summary,
        source: r.source,
        sourceTurnId: r.source_turn_id,
        approvedAt: r.approved_at,
        createdAt: r.created_at,
        extraction: r.extraction,
      } satisfies StoryRow,
    ]),
  );
}

/** Scenes and written shots of each project's latest plan version, counted in one query for the whole page. */
export async function planCounts(db: Tx, projectIds: string[]): Promise<Map<string, PlanCounts>> {
  if (projectIds.length === 0) return new Map();
  const rows = await db.$queryRaw<Array<{ project_id: string; scenes: number; shots: number }>>`
    WITH latest AS (
      SELECT DISTINCT ON (project_id) project_id, scene_versions
      FROM plans WHERE project_id = ANY(${projectIds}::uuid[])
      ORDER BY project_id, version DESC)
    SELECT l.project_id, count(*)::int AS scenes,
           coalesce(sum(jsonb_array_length(s.content -> 'scene' -> 'shots')), 0)::int AS shots
    FROM latest l
    CROSS JOIN LATERAL jsonb_array_elements(l.scene_versions) v
    JOIN scenes s ON s.project_id = l.project_id AND s.scene_no = (v ->> 'sceneNo')::int AND s.version = (v ->> 'version')::int
    GROUP BY l.project_id`;
  return new Map(rows.map((r) => [r.project_id, { scenes: r.scenes, shots: r.shots }]));
}

export async function projectSummaries(db: Tx, tenantId: string, rows: ProjectRow[]): Promise<ProjectSummary[]> {
  const ids = rows.map((r) => r.id);
  const [stories, costs, plans, owners] = await Promise.all([
    latestStories(db, ids),
    projectCosts(db, tenantId, ids),
    planCounts(db, ids),
    ownerNames(db, rows),
  ]);
  return rows.map((r) =>
    summary(r, stories.get(r.id) ?? null, costs.get(r.id) ?? 0, plans.get(r.id) ?? null, owners.get(r.ownerId)),
  );
}

export async function projectView(db: Tx, row: ProjectRow): Promise<ProjectView> {
  const [story, costs, plans, owners, approved] = await Promise.all([
    latestStory(db, row.id),
    projectCosts(db, row.tenantId, [row.id]),
    planCounts(db, [row.id]),
    ownerNames(db, [row]),
    db.storyVersion.findFirst({
      where: { projectId: row.id, approvedAt: { not: null } },
      orderBy: { version: 'desc' },
      select: { version: true },
    }),
  ]);
  const config = projectConfig(row);
  const problem = row.problem as { code: string; message: string; at: string } | null;
  return {
    ...summary(row, story, costs.get(row.id) ?? 0, plans.get(row.id) ?? null, owners.get(row.ownerId)),
    approvedStoryVersion: approved?.version ?? null,
    problem: problem ?? null,
    config: {
      storyTurns: config.storyTurns,
      intentTurns: config.intentTurns,
      chipsPerQuestion: config.chipsPerQuestion,
      language: config.language,
      shotMinSec: config.shotMinSec,
      shotMaxSec: config.shotMaxSec,
    },
  };
}

// ---------- Film brief ----------

/** The approved brief stored on the project at the intentApproved checkpoint. */
export interface ApprovedBrief {
  intentParagraphs: string[];
  knownFacts: BriefView['knownFacts'];
  answers: Array<{ slotKey: string; label: string; value: string }>;
  decisions: Array<{ slotKey: string; label: string; value: string }>;
  notes: string[];
  format: string;
}

function label(slot: SlotRecord): string {
  const text = slot.label ?? slot.topic.replace(/^the /i, '');
  return text.charAt(0).toUpperCase() + text.slice(1);
}

/** The live film brief, built from the intent conversation (KICKOFF.md section 4). */
export function buildBrief(
  project: ProjectRow,
  state: ConversationState,
  maxTurns: number,
  estimate: PlanEstimate,
): BriefView {
  const system = state.turns.find((t) => t.kind === 'system' && (t.payload as unknown as SystemPayload).slots);
  const sys = (system?.payload ?? {}) as unknown as SystemPayload;
  const approved = project.intentBrief as unknown as ApprovedBrief | null;
  const left =
    state.open?.slotKey === FINAL_SLOT ? 0 : questionsLeft({ slots: state.slots, asked: state.asked, maxTurns });
  const upcoming = new Set(
    state.slots
      .filter((s) => s.status === 'open')
      .sort((a, b) => a.ord - b.ord)
      .slice(0, left)
      .map((s) => s.slotKey),
  );
  const row = (s: SlotRecord): BriefRow => ({
    slotKey: s.slotKey,
    label: label(s),
    value: s.status === 'answered' ? s.value : null,
    status: s.status === 'open' ? (upcoming.has(s.slotKey) ? 'coming_up' : 'open') : s.status,
  });
  // Slots prefilled from the notes are already shown under "What I already know", except the format.
  const fromChat = state.slots
    .filter((s) => !s.issue && (s.updatedTurnId !== system?.id || s.status !== 'answered' || s.slotKey === 'format'))
    .map(row);
  const decisions = state.slots
    .filter((s) => s.issue)
    .map((s) => ({ ...row(s), flag: s.issue!.kind, quote: s.issue!.quote, proposal: s.issue!.proposal }));
  const notes = state.turns.flatMap((t) => {
    if (t.kind === 'answer' && t.slotKey === FINAL_SLOT) return [(t.payload as unknown as AnswerPayload).text];
    if (t.kind === 'system' && (t.payload as unknown as SystemPayload).note)
      return [(t.payload as unknown as SystemPayload).note!];
    return [];
  });
  const lastAnswer = [...state.turns].reverse().find((t) => t.kind === 'answer' && t.slotKey !== FINAL_SLOT);
  return {
    intentParagraphs: approved?.intentParagraphs ?? sys.intentParagraphs ?? [],
    knownFacts: sys.knownFacts ?? [],
    fromChat,
    decisions,
    notes,
    format: projectConfig(project).format,
    lastChangedSlotKey: lastAnswer?.slotKey ?? null,
    approvedAt: project.intentApprovedAt?.toISOString() ?? null,
    estimate,
  };
}
