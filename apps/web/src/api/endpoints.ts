import type {
  AcceptEditResponse,
  AdminUserListResponse,
  AdminUserPatch,
  AdminUserView,
  LoginRequest,
  SessionResponse,
  SignupRequest,
  UserStatus,
  DocumentView,
  PlanDecisionRequest,
  PlanView,
  ShotPatchRequest,
  UsageReport,
  BriefView,
  IntentDecisionRequest,
  AnswerRequest,
  AnswerResponse,
  Budget,
  ConversationView,
  CreateProjectRequest,
  CreateUploadRequest,
  CreateUploadResponse,
  EditProposalView,
  Flow,
  ProjectListResponse,
  ProjectView,
  ProposeEditRequest,
  Provider,
  RewindRequest,
  RewindResponse,
  StoryDecisionRequest,
  StoryView,
  UpdateProjectRequest,
  UploadView,
  WorkspaceDefaults,
  BoardStartRequest,
  KeyframeStartRequest,
  LookDecisionRequest,
  LookExportView,
  LookStartRequest,
  LookUploadRequest,
  LookUploadTicket,
  LookView,
  VoiceCastRequest,
  VoiceDecisionRequest,
  VoiceExportView,
  VoiceRecordedRequest,
  VoiceUploadRequest,
  VoiceUploadTicket,
  VoiceView,
} from '@gcu/shared';
import { client } from './client';
import type {
  BudgetResponse,
  ConnectProviderRequest,
  ConnectProviderResponse,
  DefaultsResponse,
  MePatch,
  MeView,
  ModelPatch,
  ModelView,
  ModelsResponse,
  ProviderTestResponse,
  ProviderView,
  ProvidersResponse,
  RoleAssignment,
  RolesResponse,
  RolesTestResponse,
  WorkspaceView,
} from './settings-types';

/** Every write names its idempotency key, so a retry of the same logical change is applied once. */
export interface WriteOptions {
  idempotencyKey: string;
  signal?: AbortSignal;
}

export interface ReadOptions {
  signal?: AbortSignal;
}

/** Model-backed calls (answers, edit proposals) run up to 30 s on the server; allow for queueing on top. */
const MODEL_CALL_TIMEOUT_MS = 75_000;
/** Transcription and PDF extraction can take longer than a chat turn. */
const PROCESS_TIMEOUT_MS = 180_000;

const enc = encodeURIComponent;
const project = (id: string) => `/v1/projects/${enc(id)}`;

function write<T>(
  method: 'POST' | 'PUT' | 'PATCH' | 'DELETE',
  path: string,
  body: unknown,
  o: WriteOptions,
  timeoutMs?: number,
) {
  return client.request<T>(path, { method, body, idempotencyKey: o.idempotencyKey, signal: o.signal, timeoutMs });
}

export const projectsApi = {
  list: (o: ReadOptions = {}) => client.request<ProjectListResponse>('/v1/projects', o),
  get: (id: string, o: ReadOptions = {}) => client.request<ProjectView>(project(id), o),
  create: (body: CreateProjectRequest, o: WriteOptions) => write<ProjectView>('POST', '/v1/projects', body, o),
  update: (id: string, body: UpdateProjectRequest, o: WriteOptions) =>
    write<ProjectView>('PATCH', project(id), body, o),
  /** Deletes the project from the workspace (soft delete on the server, audited). */
  remove: (id: string, o: WriteOptions) => write<void>('DELETE', project(id), undefined, o),
  /** Re-runs the background step that failed (the project's `problem`). */
  retry: (id: string, o: WriteOptions) => write<ProjectView>('POST', `${project(id)}/retry`, undefined, o),
};

export const intentApi = {
  brief: (projectId: string, o: ReadOptions = {}) => client.request<BriefView>(`${project(projectId)}/brief`, o),
  decide: (projectId: string, body: IntentDecisionRequest, o: WriteOptions) =>
    write<ProjectView>('POST', `${project(projectId)}/intent/approve`, body, o),
};

export const planApi = {
  get: (projectId: string, o: ReadOptions = {}) => client.request<PlanView>(`${project(projectId)}/plan`, o),
  version: (projectId: string, version: number, o: ReadOptions = {}) =>
    client.request<PlanView>(`${project(projectId)}/plan/versions/${version}`, o),
  /** Edits one shot; the answer is the new plan version. */
  patchShot: (projectId: string, shotId: string, body: ShotPatchRequest, o: WriteOptions) =>
    write<PlanView>('PATCH', `${project(projectId)}/shots/${enc(shotId)}`, body, o),
  decide: (projectId: string, body: PlanDecisionRequest, o: WriteOptions) =>
    write<ProjectView>('POST', `${project(projectId)}/plan/approve`, body, o),
};

export const exportApi = {
  document: (projectId: string, o: ReadOptions = {}) =>
    client.request<DocumentView>(`${project(projectId)}/documents/latest`, o),
  usage: (projectId: string, o: ReadOptions = {}) => client.request<UsageReport>(`${project(projectId)}/usage`, o),
  /** Attachments, opened by the browser rather than fetched. */
  usageCsvUrl: (projectId: string) => `${project(projectId)}/usage.csv`,
  perShotCsvUrl: (projectId: string) => `${project(projectId)}/usage-per-shot.csv`,
};

/** Track 02: characters, locations and shot images. Image work runs in the background; the screen follows SSE. */
export const lookApi = {
  get: (projectId: string, o: ReadOptions = {}) => client.request<LookView>(`${project(projectId)}/look`, o),
  start: (projectId: string, body: LookStartRequest, o: WriteOptions) =>
    write<LookView>('POST', `${project(projectId)}/look/start`, body, o),
  setStyle: (projectId: string, style: string, o: WriteOptions) =>
    write<LookView>('PUT', `${project(projectId)}/look/style`, { style }, o),
  decide: (projectId: string, imageId: string, body: LookDecisionRequest, o: WriteOptions) =>
    write<LookView>('POST', `${project(projectId)}/look/images/${enc(imageId)}/decision`, body, o),
  retry: (projectId: string, imageId: string, o: WriteOptions) =>
    write<LookView>('POST', `${project(projectId)}/look/images/${enc(imageId)}/retry`, undefined, o),
  boards: (projectId: string, body: BoardStartRequest, o: WriteOptions) =>
    write<LookView>('POST', `${project(projectId)}/look/boards`, body, o),
  keyframes: (projectId: string, body: KeyframeStartRequest, o: WriteOptions) =>
    write<LookView>('POST', `${project(projectId)}/look/keyframes`, body, o),
  uploadTicket: (projectId: string, body: LookUploadRequest, o: WriteOptions) =>
    write<LookUploadTicket>('POST', `${project(projectId)}/look/uploads`, body, o),
  confirmUpload: (projectId: string, token: string, o: WriteOptions) =>
    write<LookView>('POST', `${project(projectId)}/look/uploads/confirm`, { token }, o, PROCESS_TIMEOUT_MS),
  export: (projectId: string, o: WriteOptions) =>
    write<LookExportView>('POST', `${project(projectId)}/look/export`, undefined, o, PROCESS_TIMEOUT_MS),
};

export const voiceApi = {
  get: (projectId: string, o: ReadOptions = {}) => client.request<VoiceView>(`${project(projectId)}/voice`, o),
  start: (projectId: string, o: WriteOptions) => write<VoiceView>('POST', `${project(projectId)}/voice/start`, {}, o),
  setCast: (projectId: string, characterId: string, body: VoiceCastRequest, o: WriteOptions) =>
    write<VoiceView>('PUT', `${project(projectId)}/voice/cast/${enc(characterId)}`, body, o),
  decideCast: (projectId: string, characterId: string, body: VoiceDecisionRequest, o: WriteOptions) =>
    write<VoiceView>('POST', `${project(projectId)}/voice/cast/${enc(characterId)}/decision`, body, o),
  retryCast: (projectId: string, characterId: string, o: WriteOptions) =>
    write<VoiceView>('POST', `${project(projectId)}/voice/cast/${enc(characterId)}/retry`, undefined, o),
  startLines: (projectId: string, lineKeys: string[] | undefined, o: WriteOptions) =>
    write<VoiceView>('POST', `${project(projectId)}/voice/lines`, lineKeys ? { lineKeys } : {}, o),
  decideLine: (projectId: string, lineKey: string, body: VoiceDecisionRequest, o: WriteOptions) =>
    write<VoiceView>('POST', `${project(projectId)}/voice/lines/${enc(lineKey)}/decision`, body, o),
  retryLine: (projectId: string, lineKey: string, o: WriteOptions) =>
    write<VoiceView>('POST', `${project(projectId)}/voice/lines/${enc(lineKey)}/retry`, undefined, o),
  chooseTake: (projectId: string, takeId: string, o: WriteOptions) =>
    write<VoiceView>('POST', `${project(projectId)}/voice/takes/${enc(takeId)}/choose`, undefined, o),
  uploadTicket: (projectId: string, body: VoiceUploadRequest, o: WriteOptions) =>
    write<VoiceUploadTicket>('POST', `${project(projectId)}/voice/uploads`, body, o),
  useRecording: (projectId: string, body: VoiceRecordedRequest, o: WriteOptions) =>
    write<VoiceView>('POST', `${project(projectId)}/voice/recorded`, body, o, PROCESS_TIMEOUT_MS),
  export: (projectId: string, o: WriteOptions) =>
    write<VoiceExportView>('POST', `${project(projectId)}/voice/export`, undefined, o, PROCESS_TIMEOUT_MS),
};

export const uploadsApi = {
  get: (uploadId: string, o: ReadOptions = {}) => client.request<UploadView>(`/v1/uploads/${enc(uploadId)}`, o),
  create: (body: CreateUploadRequest, o: WriteOptions) => write<CreateUploadResponse>('POST', '/v1/uploads', body, o),
  process: (uploadId: string, o: WriteOptions) =>
    write<UploadView>('POST', `/v1/uploads/${enc(uploadId)}/process`, undefined, o, PROCESS_TIMEOUT_MS),
};

export const conversationsApi = {
  get: (projectId: string, flow: Flow, o: ReadOptions = {}) =>
    client.request<ConversationView>(`${project(projectId)}/conversations/${flow}`, o),
  answer: (projectId: string, flow: Flow, body: AnswerRequest, o: WriteOptions) =>
    write<AnswerResponse>(
      'POST',
      `${project(projectId)}/conversations/${flow}/answers`,
      body,
      o,
      MODEL_CALL_TIMEOUT_MS,
    ),
  rewind: (projectId: string, flow: Flow, body: RewindRequest, o: WriteOptions) =>
    write<RewindResponse>('POST', `${project(projectId)}/conversations/${flow}/rewind`, body, o, MODEL_CALL_TIMEOUT_MS),
};

export const storyApi = {
  get: (projectId: string, o: ReadOptions = {}) => client.request<StoryView>(`${project(projectId)}/story`, o),
  version: (projectId: string, version: number, o: ReadOptions = {}) =>
    client.request<StoryView>(`${project(projectId)}/story/versions/${version}`, o),
  proposeEdit: (projectId: string, body: ProposeEditRequest, o: WriteOptions) =>
    write<EditProposalView>('POST', `${project(projectId)}/story/edits`, body, o, MODEL_CALL_TIMEOUT_MS),
  acceptEdit: (projectId: string, proposalId: string, o: WriteOptions) =>
    write<AcceptEditResponse>('POST', `${project(projectId)}/story/edits/${enc(proposalId)}/accept`, undefined, o),
  discardEdit: (projectId: string, proposalId: string, o: WriteOptions) =>
    write<void>('POST', `${project(projectId)}/story/edits/${enc(proposalId)}/discard`, undefined, o),
  decide: (projectId: string, body: StoryDecisionRequest, o: WriteOptions) =>
    write<ProjectView>('POST', `${project(projectId)}/story/approve`, body, o),
};

export const meApi = {
  get: (o: ReadOptions = {}) => client.request<MeView>('/v1/me', o),
  update: (body: MePatch, o: WriteOptions) => write<MeView>('PATCH', '/v1/me', body, o),
  updateWorkspace: (name: string, o: WriteOptions) =>
    write<WorkspaceView>('PATCH', '/v1/settings/workspace', { name }, o),
};

const provider = (p: Provider) => `/v1/settings/providers/${enc(p)}`;

export const settingsApi = {
  providers: (o: ReadOptions = {}) => client.request<ProvidersResponse>('/v1/settings/providers', o),
  connect: (p: Provider, body: ConnectProviderRequest, o: WriteOptions) =>
    write<ConnectProviderResponse>('PUT', provider(p), body, o, MODEL_CALL_TIMEOUT_MS),
  test: (p: Provider, o: WriteOptions) =>
    write<ProviderTestResponse>('POST', `${provider(p)}/test`, undefined, o, MODEL_CALL_TIMEOUT_MS),
  pause: (p: Provider, paused: boolean, o: WriteOptions) =>
    write<{ provider: ProviderView }>('PATCH', provider(p), { paused }, o),
  disconnect: (p: Provider, o: WriteOptions) => write<void>('DELETE', provider(p), undefined, o),
  models: (o: ReadOptions = {}) => client.request<ModelsResponse>('/v1/settings/models', o),
  updateModel: (id: string, body: ModelPatch, o: WriteOptions) =>
    write<ModelView>('PATCH', `/v1/settings/models/${enc(id)}`, body, o),
  roles: (o: ReadOptions = {}) => client.request<RolesResponse>('/v1/settings/roles', o),
  saveRoles: (roles: RoleAssignment[], o: WriteOptions) =>
    write<RolesResponse>('PUT', '/v1/settings/roles', { roles }, o),
  testRoles: (o: WriteOptions) =>
    write<RolesTestResponse>('POST', '/v1/settings/roles/test', undefined, o, MODEL_CALL_TIMEOUT_MS),
  defaults: (o: ReadOptions = {}) => client.request<DefaultsResponse>('/v1/settings/defaults', o),
  saveDefaults: (d: WorkspaceDefaults, o: WriteOptions) =>
    write<DefaultsResponse>('PUT', '/v1/settings/defaults', d, o),
  budget: (o: ReadOptions = {}) => client.request<BudgetResponse>('/v1/settings/budget', o),
  saveBudget: (b: Budget, o: WriteOptions) => write<BudgetResponse>('PUT', '/v1/settings/budget', b, o),
};

/**
 * Sign-in and sign-up are never retried or replayed: each attempt counts towards the lockout, and the session
 * cookie comes back only on a fresh response.
 */
export const authApi = {
  session: (o: ReadOptions = {}) => client.request<SessionResponse>('/v1/auth/session', o),
  login: (body: LoginRequest, o: ReadOptions = {}) =>
    client.request<SessionResponse>('/v1/auth/login', { method: 'POST', body, retries: 0, signal: o.signal }),
  signup: (body: SignupRequest, o: ReadOptions = {}) =>
    client.request<SessionResponse>('/v1/auth/signup', { method: 'POST', body, retries: 0, signal: o.signal }),
  logout: () => client.request<void>('/v1/auth/logout', { method: 'POST', retries: 1 }),
};

export interface UserListQuery {
  status?: UserStatus;
  q?: string;
  cursor?: string;
}

export const usersApi = {
  list: (query: UserListQuery, o: ReadOptions = {}) => {
    const params = new URLSearchParams(
      Object.entries(query).filter((e): e is [string, string] => typeof e[1] === 'string' && e[1] !== ''),
    );
    const qs = params.toString();
    return client.request<AdminUserListResponse>(`/v1/admin/users${qs ? `?${qs}` : ''}`, o);
  },
  update: (id: string, body: AdminUserPatch, o: WriteOptions) =>
    write<AdminUserView>('PATCH', `/v1/admin/users/${enc(id)}`, body, o),
};
