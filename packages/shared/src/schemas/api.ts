/**
 * The HTTP contract between apps/web and apps/server for projects, uploads, conversations and the story
 * (KICKOFF.md section 8). Request bodies are validated with these schemas on the server; response types are what
 * the server returns and the browser reads. Settings responses are typed in apps/server/src/settings.
 */
import { z } from 'zod';
import { NonEmpty, Uuid } from './common.js';
import type { Flow, IssueFlag, Targets } from './conversation.js';
import { MAX_CHIPS } from './conversation.js';
import { MAX_IDEA_CHARS, MAX_STORY_CHARS, MAX_UPLOAD_BYTES } from './input.js';
import { Framing, type Character, type Location, type PlanScene, type PlanStats } from './plan.js';
import { FORMATS } from './settings.js';
import { ParaId } from './story.js';

// ---------- Projects ----------

export const PROJECT_STAGES = [
  'INTAKE',
  'STORY_CHAT',
  'STORY_REVIEW',
  'EXTRACTING',
  'INTENT_CHAT',
  'INTENT_REVIEW',
  'PLANNING',
  'WRITING_SHOTS',
  'VALIDATING',
  'PLAN_REVIEW',
  'LOCKED',
  'RENDERING',
  'COMPLETED',
  'NEEDS_PERSON',
] as const;
export const ProjectStage = z.enum(PROJECT_STAGES);
export type ProjectStage = z.infer<typeof ProjectStage>;

export const EntryPath = z.enum(['idea', 'story']);
export type EntryPath = z.infer<typeof EntryPath>;

export const DetailLevel = z.enum(['core', 'extended']);
export type DetailLevel = z.infer<typeof DetailLevel>;

/** What the background worker is doing for a project right now, for "Drafting your story…" states. */
export const ProjectActivity = z.enum(['ingesting', 'drafting', 'extracting', 'preparing_intent', 'planning']);
export type ProjectActivity = z.infer<typeof ProjectActivity>;

export interface ProjectProblem {
  code: string;
  message: string;
  at: string;
}

export interface ProjectSummary {
  id: string;
  title: string;
  /** Who created it; the admin's dashboard shows every user's projects. */
  owner: { id: string; name: string };
  logline: string | null;
  stage: ProjectStage;
  entryPath: EntryPath;
  detailLevel: DetailLevel;
  /** One of FORMATS, or null when the intent chat decides. */
  format: string | null;
  activity: ProjectActivity | null;
  storyVersion: number | null;
  sceneCount: number | null;
  shotCount: number | null;
  costUsd: number;
  createdAt: string;
  updatedAt: string;
}

export interface ProjectView extends ProjectSummary {
  approvedStoryVersion: number | null;
  /** Set when a background step failed after its retries and a person must act (stage NEEDS_PERSON or a failed step). */
  problem: ProjectProblem | null;
  /** The workspace defaults pinned when the project started. */
  config: {
    storyTurns: number;
    intentTurns: number;
    chipsPerQuestion: number;
    language: string;
    shotMinSec: number;
    shotMaxSec: number;
  };
}

export interface ProjectListResponse {
  projects: ProjectSummary[];
  totals: { projects: number; inProgress: number; locked: number; shotsPlanned: number; avgCostPerShot: number | null };
}

/** A pasted idea, pasted story text, or an upload that was already processed (see UploadView). */
export const ProjectInput = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('idea'), text: NonEmpty.max(MAX_IDEA_CHARS) }),
  z.object({
    kind: z.literal('text'),
    text: NonEmpty.max(MAX_STORY_CHARS),
    fileName: NonEmpty.max(255).optional(),
    isIntentEvidence: z.boolean().default(false),
  }),
  z.object({ kind: z.literal('upload'), uploadId: Uuid, isIntentEvidence: z.boolean().optional() }),
]);
export type ProjectInput = z.infer<typeof ProjectInput>;

export const CreateProjectRequest = z
  .object({
    title: z.string().trim().max(120).optional(),
    entryPath: EntryPath,
    inputs: z.array(ProjectInput).min(1).max(10),
    format: z.enum(FORMATS).nullable().default(null),
    detailLevel: DetailLevel.default('core'),
  })
  .strict()
  .superRefine((req, ctx) => {
    const hasStory = req.inputs.some((i) => i.kind !== 'idea' && !(i.kind === 'text' && i.isIntentEvidence));
    if (req.entryPath === 'idea' && !req.inputs.some((i) => i.kind === 'idea')) {
      ctx.addIssue({ code: 'custom', path: ['inputs'], message: 'add your idea' });
    }
    if (req.entryPath === 'story' && !hasStory) {
      ctx.addIssue({ code: 'custom', path: ['inputs'], message: 'add your story as text or a PDF' });
    }
  });
export type CreateProjectRequest = z.input<typeof CreateProjectRequest>;

export const UpdateProjectRequest = z
  .object({
    title: NonEmpty.max(120),
    format: z.enum(FORMATS).nullable(),
    detailLevel: DetailLevel,
  })
  .partial()
  .strict();
export type UpdateProjectRequest = z.infer<typeof UpdateProjectRequest>;

// ---------- Uploads (PDF and voice notes; .txt files are read in the browser and sent as text) ----------

export const UploadKind = z.enum(['pdf', 'audio']);
export type UploadKind = z.infer<typeof UploadKind>;

export const AUDIO_MIME_TYPES = [
  'audio/mpeg',
  'audio/mp3',
  'audio/mp4',
  'audio/m4a',
  'audio/x-m4a',
  'audio/wav',
  'audio/x-wav',
  'audio/webm',
  'audio/ogg',
] as const;

export const CreateUploadRequest = z
  .object({
    kind: UploadKind,
    fileName: NonEmpty.max(255),
    sizeBytes: z.number().int().positive(),
    contentType: NonEmpty.max(100),
  })
  .strict()
  .superRefine((req, ctx) => {
    const max = MAX_UPLOAD_BYTES[req.kind];
    if (req.sizeBytes > max) {
      ctx.addIssue({ code: 'custom', path: ['sizeBytes'], message: `files are limited to ${max / (1024 * 1024)} MB` });
    }
    const type = req.contentType.split(';')[0]?.trim().toLowerCase() ?? '';
    if (req.kind === 'pdf' && type !== 'application/pdf') {
      ctx.addIssue({ code: 'custom', path: ['contentType'], message: 'upload a PDF file' });
    }
    if (req.kind === 'audio' && !(AUDIO_MIME_TYPES as readonly string[]).includes(type)) {
      ctx.addIssue({ code: 'custom', path: ['contentType'], message: 'upload MP3, M4A, WAV, WebM or OGG audio' });
    }
  });
export type CreateUploadRequest = z.infer<typeof CreateUploadRequest>;

/** The browser PUTs the file bytes to `uploadUrl` with exactly these headers, then calls POST /v1/uploads/:id/process. */
export interface CreateUploadResponse {
  uploadId: string;
  uploadUrl: string;
  headers: Record<string, string>;
  expiresAt: string;
}

export interface UploadView {
  uploadId: string;
  kind: UploadKind;
  fileName: string;
  sizeBytes: number;
  status: 'pending' | 'ready' | 'failed';
  /** Extracted PDF text or the transcript. */
  text: string | null;
  stats: { pages?: number; scenes?: number; dialogueLines?: number; words?: number; durationSec?: number };
  /** e.g. "read without AI" or "transcribed with gpt-transcribe". */
  method: string | null;
  error: string | null;
}

// ---------- Story ----------

export interface StoryParagraphView {
  paraId: string;
  text: string;
}

export interface StorySceneView {
  sceneNo: number;
  title: string;
  paragraphs: StoryParagraphView[];
}

export interface StoryView {
  version: number;
  parentVersion: number | null;
  title: string;
  logline: string;
  scenes: StorySceneView[];
  source: 'draft' | 'turn' | 'edit';
  approvedAt: string | null;
  createdAt: string;
  latestVersion: number;
}

export interface DiffOp {
  op: 'equal' | 'insert' | 'delete';
  text: string;
}

export const ProposeEditRequest = z
  .object({
    baseVersion: z.number().int().min(1),
    paraId: ParaId,
    selection: z
      .object({ start: z.number().int().min(0), end: z.number().int().min(1), text: NonEmpty })
      .refine((s) => s.end > s.start, 'selection end must be after its start')
      .optional(),
    instruction: NonEmpty.max(500),
    /** 0 for the first proposal; "Try again" sends the next number for a different variant. */
    attempt: z.number().int().min(0).max(10).default(0),
    /** "Refine": apply this instruction on top of an earlier proposal. */
    refineOf: Uuid.optional(),
  })
  .strict();
export type ProposeEditRequest = z.input<typeof ProposeEditRequest>;

export interface EditProposalView {
  proposalId: string;
  paraId: string;
  baseVersion: number;
  instruction: string;
  attempt: number;
  /** The whole paragraph as it would read after the edit. */
  proposedText: string;
  diff: DiffOp[];
  warnings: string[];
  impact: { reopensApproval: boolean; planWillRebuild: boolean };
}

export interface EditEffects {
  coveredSlots: Array<{ slotKey: string; topic: string }>;
  filledSlots: Array<{ slotKey: string; topic: string; value: string }>;
  reopenedApproval: boolean;
  rewoundIntentTurns: number;
  planMarkedForRebuild: boolean;
}

export interface AcceptEditResponse {
  story: StoryView;
  changedParaIds: string[];
  effects: EditEffects;
  conversation: ConversationView;
  project: ProjectView;
}

export const StoryDecisionRequest = z.discriminatedUnion('decision', [
  z.object({ decision: z.literal('approve'), version: z.number().int().min(1) }).strict(),
  z.object({ decision: z.literal('reject'), version: z.number().int().min(1), comment: NonEmpty.max(1000) }).strict(),
]);
export type StoryDecisionRequest = z.infer<typeof StoryDecisionRequest>;

// ---------- Conversations ----------

export const ChipAction = z.enum(['approve_story', 'approve_intent', 'show_brief']);
export type ChipAction = z.infer<typeof ChipAction>;

export interface ChipView {
  label: string;
  value: string;
  suggested: boolean;
  /** Final-turn chips trigger an action instead of being sent as an answer. */
  action?: ChipAction;
}

export interface TurnView {
  id: string;
  seq: number;
  kind: 'question' | 'answer' | 'edit' | 'skip' | 'system';
  slotKey: string | null;
  /** Short topic of the slot, e.g. "the ending"; used for "Change answer" and skip notes. */
  topic: string | null;
  question: string | null;
  why: string | null;
  flag: IssueFlag | null;
  chips: ChipView[];
  proposal: string | null;
  /** For answer turns. */
  answer: { chipIndex: number | null; text: string } | null;
  /** For system, skip and edit turns. */
  text: string | null;
  /** Edit turns: the creator's instruction, as typed. */
  instruction: string | null;
  /** Skip turns: covered by an inline edit, or made pointless by an earlier answer. */
  skipReason: 'covered_by_edit' | 'skipped' | null;
  targets: Targets;
  /** Paragraphs this answer changed, for highlighting. */
  changedParaIds: string[];
  causedBy: string | null;
  done: boolean;
  createdAt: string;
}

export interface ConversationView {
  flow: Flow;
  turns: TurnView[];
  /** The question waiting for an answer, if any (always the last question turn). */
  openTurnId: string | null;
  /** "About N questions left", predicted without a model call. */
  questionsLeft: number;
  done: boolean;
  /** The story version the conversation last saw, for optimistic concurrency. */
  storyVersion: number | null;
}

export const AnswerRequest = z
  .object({
    turnId: Uuid,
    chipIndex: z
      .number()
      .int()
      .min(0)
      .max(MAX_CHIPS - 1)
      .optional(),
    text: z.string().trim().max(1000).optional(),
  })
  .strict()
  .refine(
    (a) => a.chipIndex !== undefined || (a.text !== undefined && a.text.length > 0),
    'pick a chip or type an answer',
  );
export type AnswerRequest = z.infer<typeof AnswerRequest>;

export interface AnswerResponse {
  conversation: ConversationView;
  /** Present when the answer changed the story. */
  story: StoryView | null;
  changedParaIds: string[];
}

export const RewindRequest = z.object({ turnId: Uuid }).strict();
export type RewindRequest = z.infer<typeof RewindRequest>;

export interface RewindResponse {
  conversation: ConversationView;
  story: StoryView | null;
}

// ---------- Live events (GET /v1/projects/:id/events, Server-Sent Events) ----------

export const PROJECT_EVENT_TYPES = [
  'stage.changed',
  'project.deleted',
  'activity.changed',
  'turn.typing',
  'turn.created',
  'story.version',
  'story.edit.proposed',
  'flow.changed',
  'scene.progress',
  'scene.failed',
  'plan.ready',
  'plan.locked',
  'pdf.ready',
  'look.updated',
  'voice.updated',
  'budget.alert',
  'error',
] as const;
export type ProjectEventType = (typeof PROJECT_EVENT_TYPES)[number];

/** Every SSE message's `data` is one of these, JSON-encoded; the SSE `event` field repeats `type`. */
export interface ProjectEvent {
  type: ProjectEventType;
  projectId: string;
  at: string;
  data: Record<string, unknown>;
}

// ---------- Intent and the film brief ----------

export const KnownFactSourceKind = z.enum(['voice_note', 'story', 'idea', 'note']);
export type KnownFactSourceKind = z.infer<typeof KnownFactSourceKind>;

export interface BriefRow {
  slotKey: string;
  /** Row label, e.g. "The wolf". */
  label: string;
  value: string | null;
  /** coming_up: on the predicted path of the chat; open: not expected to be asked. */
  status: 'answered' | 'coming_up' | 'open' | 'skipped' | 'covered_by_edit';
}

export interface BriefDecision extends BriefRow {
  flag: IssueFlag;
  /** The story text the issue is about, when it points at one. */
  quote: string | null;
  proposal: string | null;
}

export interface PlanEstimate {
  shots: number;
  runningTimeSec: number;
  /** Null when the planner model has no price set. */
  usd: number | null;
  /** Rough wall-clock time to build the plan. */
  seconds: number;
}

/** The live film brief (KICKOFF.md section 4, Intent chat): the front page of the PDF. */
export interface BriefView {
  intentParagraphs: string[];
  knownFacts: Array<{ label: string; value: string; source: KnownFactSourceKind }>;
  fromChat: BriefRow[];
  decisions: BriefDecision[];
  /** Anything else the creator added at the end of the chat. */
  notes: string[];
  format: string | null;
  /** The slot the last answer filled, for highlighting. */
  lastChangedSlotKey: string | null;
  approvedAt: string | null;
  estimate: PlanEstimate;
}

export const IntentDecisionRequest = z.discriminatedUnion('decision', [
  z.object({ decision: z.literal('approve') }).strict(),
  z.object({ decision: z.literal('reject'), comment: NonEmpty.max(1000) }).strict(),
]);
export type IntentDecisionRequest = z.infer<typeof IntentDecisionRequest>;

// ---------- Shot plan ----------

export type SceneBuildStatus = 'pending' | 'writing' | 'valid' | 'invalid' | 'needs_person';

export interface PlanSceneView {
  sceneNo: number;
  /** Version of this scene's row; an edit to one shot creates a new version of one scene, not the whole plan. */
  version: number;
  status: SceneBuildStatus;
  title: string;
  timeOfDay: string;
  locationIds: string[];
  /** Null while the scene is still being written. */
  scene: PlanScene | null;
  /** Quality-gate problems left after the automatic repairs; empty when valid. */
  problems: string[];
  attempts: number;
}

export interface GateView {
  id: 'schema' | 'dialogue' | 'registry' | 'duration' | 'concrete' | 'issues' | 'fresh' | 'approved';
  label: string;
  passed: boolean;
  detail: string | null;
}

export interface ContinuityIssueView {
  shotIds: string[];
  problem: string;
  suggestion: string;
}

export interface PlanView {
  version: number;
  latestVersion: number;
  status: 'draft' | 'approved' | 'locked';
  storyVersion: number;
  title: string;
  logline: string;
  intentSummary: string[];
  format: { label: string; aspectRatio: string; fps: number };
  characters: Character[];
  locations: Location[];
  scenes: PlanSceneView[];
  /** The dialogue ledger: shots reference lines by ID and the text is rendered from here. */
  dialogue: Record<string, { speakerId: string; text: string }>;
  stats: PlanStats;
  gates: GateView[];
  continuity: ContinuityIssueView[];
  /** Shots changed by the creator in any version of this plan. */
  editedShotIds: string[];
  /** Present while scenes are still being written. */
  building: { done: number; total: number } | null;
  /** True when a story or brief change since this plan was built means it must be rebuilt. */
  needsRebuild: boolean;
  approvedAt: string | null;
  lockedAt: string | null;
  createdAt: string;
}

/** Edits one shot. Dialogue lines and speakers are locked to the ledger; only their delivery can change. */
export const ShotPatchRequest = z
  .object({
    planVersion: z.number().int().min(1),
    changes: z
      .object({
        durationSec: z.number().int().min(1).max(30),
        framing: Framing,
        camera: NonEmpty.max(400),
        characterIds: z.array(z.string().min(1)).max(12),
        locationId: NonEmpty,
        whatWeSee: NonEmpty.max(2000),
        emotion: NonEmpty.max(400),
        sound: NonEmpty.max(600),
        deliveries: z.array(z.object({ index: z.number().int().min(0), delivery: NonEmpty.max(400) })).max(8),
      })
      .partial()
      .strict()
      .refine((c) => Object.keys(c).length > 0, 'change at least one field'),
  })
  .strict();
export type ShotPatchRequest = z.infer<typeof ShotPatchRequest>;

export const PlanDecisionRequest = z.discriminatedUnion('decision', [
  z.object({ decision: z.literal('approve'), version: z.number().int().min(1) }).strict(),
  z.object({ decision: z.literal('reject'), version: z.number().int().min(1), comment: NonEmpty.max(1000) }).strict(),
]);
export type PlanDecisionRequest = z.infer<typeof PlanDecisionRequest>;

// ---------- Export and usage ----------

export interface DocumentView {
  planVersion: number;
  fileName: string;
  pageCount: number;
  sizeBytes: number;
  paper: string;
  /** Presigned download link, valid for 15 minutes. */
  url: string;
  expiresAt: string;
  createdAt: string;
}

/** One row of the usage log, in the brief's CSV columns. Steps done by code appear at zero cost. */
export interface UsageRowView {
  time: string;
  shotId: string | null;
  step: string;
  model: string;
  inputTokens: number;
  outputTokens: number;
  images: number;
  gpuSeconds: number;
  costUsd: number;
  note: string;
  /** True for steps done by code (no model call). */
  code: boolean;
}

export interface UsageReport {
  rows: UsageRowView[];
  totals: {
    costUsd: number;
    inputTokens: number;
    outputTokens: number;
    calls: number;
    shots: number;
    /** Null until a plan exists. */
    costPerShot: number | null;
    /** True when some calls had no price set, so the totals are a lower bound. */
    unpriced: boolean;
  };
  /** Each shot's direct cost plus an even share of its scene's and the project's costs. */
  perShot: Array<{ shotId: string; costUsd: number }>;
}

// ---------- Accounts and sessions ----------

/** pending: signed up, waiting for an admin. restricted: read-only. blocked: cannot sign in. */
export const UserStatus = z.enum(['pending', 'active', 'restricted', 'blocked']);
export type UserStatus = z.infer<typeof UserStatus>;

export const UserRoleName = z.enum(['owner', 'admin', 'editor', 'viewer']);
export type UserRoleName = z.infer<typeof UserRoleName>;

export const PASSWORD_MIN_LENGTH = 10;

/** At least 10 characters with a letter and a digit; no upper bound worth guessing at beyond 200. */
export const Password = z
  .string()
  .min(PASSWORD_MIN_LENGTH, `use at least ${PASSWORD_MIN_LENGTH} characters`)
  .max(200, 'use at most 200 characters')
  .refine((p) => /\p{L}/u.test(p) && /\d/.test(p), 'use at least one letter and one digit');

export const Email = z.string().trim().toLowerCase().max(254).email('enter a valid email address');

export const SignupRequest = z.object({ name: NonEmpty.max(80), email: Email, password: Password }).strict();
export type SignupRequest = z.input<typeof SignupRequest>;

export const LoginRequest = z.object({ email: Email, password: z.string().min(1).max(200) }).strict();
export type LoginRequest = z.input<typeof LoginRequest>;

export interface SessionUser {
  id: string;
  email: string;
  name: string;
  role: UserRoleName;
  status: UserStatus;
  /** Owners and admins: Settings, Manage users, every project. */
  isAdmin: boolean;
  avatarColor: string;
  workspace: { id: string; name: string };
}

/** GET /v1/auth/session: the signed-in user, or null (the browser then shows the sign-in page). */
export interface SessionResponse {
  user: SessionUser | null;
  /** Steps after the locked plan that this deployment has switched on (BONUS_TRACKS). Missing means all on. */
  tracks?: { look: boolean; voice: boolean };
}

export interface AdminUserView {
  id: string;
  name: string;
  email: string;
  role: UserRoleName;
  status: UserStatus;
  createdAt: string;
  lastLoginAt: string | null;
  projectCount: number;
  /** The admin's own row: its status and role cannot be changed from here. */
  isSelf: boolean;
}

export const ADMIN_USERS_PAGE = 50;

/** GET /v1/admin/users: newest first, a page at a time; `cursor` is the previous page's nextCursor. */
export const AdminUserQuery = z
  .object({
    status: UserStatus.optional(),
    q: z.string().trim().max(120).optional(),
    cursor: z.string().max(200).optional(),
  })
  .strict();
export type AdminUserQuery = z.infer<typeof AdminUserQuery>;

export interface AdminUserListResponse {
  users: AdminUserView[];
  /** Workspace-wide counts per status, for the filter tabs. */
  counts: Record<UserStatus, number>;
  nextCursor: string | null;
}

export const AdminUserPatch = z
  .object({
    status: z.enum(['active', 'restricted', 'blocked']),
    role: z.enum(['admin', 'editor']),
  })
  .partial()
  .strict()
  .refine((p) => p.status !== undefined || p.role !== undefined, 'change the status or the role');
export type AdminUserPatch = z.infer<typeof AdminUserPatch>;
