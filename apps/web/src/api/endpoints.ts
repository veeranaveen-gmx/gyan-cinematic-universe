import type {
  AcceptEditResponse,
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
