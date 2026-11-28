/**
 * Response shapes of the Settings API, mirrored from apps/server/src/settings/routes.ts.
 * They are not in @gcu/shared yet; keep these in step with the server until they move there.
 */
import type { AgentRole, Budget, Capability, Provider, WorkspaceDefaults } from '@gcu/shared';

export type UserRole = 'owner' | 'admin' | 'editor' | 'viewer';

export interface MeView {
  id: string;
  email: string;
  role: UserRole;
  displayName: string;
  jobTitle: string;
  avatarColor: string;
  timeZone: string;
  workspace: { id: string; name: string };
}

export interface MePatch {
  displayName?: string;
  jobTitle?: string;
  avatarColor?: string;
  timeZone?: string;
}

export interface WorkspaceView {
  id: string;
  name: string;
}

export type ConnectionStatus = 'connected' | 'paused' | 'error' | 'not_connected';

export interface ProviderView {
  provider: Provider;
  name: string;
  status: ConnectionStatus;
  keyLast4: string | null;
  baseUrl: string | null;
  lastTestedAt: string | null;
  lastError: string | null;
}

export interface ProvidersResponse {
  providers: ProviderView[];
}

export interface ConnectProviderRequest {
  apiKey?: string;
  baseUrl?: string | null;
}

export interface ConnectProviderResponse {
  provider: ProviderView;
  modelsFound: number;
  modelsAdded: number;
}

export interface ProviderTestResponse {
  ok: boolean;
  provider: ProviderView;
  modelsFound: number;
  checkedModel: string | null;
  latencyMs: number;
  costUsd: number;
  error: { code: string; message: string } | null;
}

export interface ModelView {
  id: string;
  provider: Provider;
  modelId: string;
  capabilities: Capability[];
  contextTokens: number | null;
  maxOutputTokens: number | null;
  priceInPerMTok: number | null;
  priceCachedInPerMTok: number | null;
  priceOutPerMTok: number | null;
  gpuSecondPrice: number | null;
  /** Image output tokens, for models that draw (Gemini image models: about 1,120 tokens per image). */
  priceImageOutPerMTok: number | null;
  enabled: boolean;
  unpriced: boolean;
  scope: 'platform' | 'workspace';
  providerStatus: ConnectionStatus;
}

export interface ModelsResponse {
  models: ModelView[];
}

export interface ModelPatch {
  enabled?: boolean;
  priceInPerMTok?: number | null;
  priceCachedInPerMTok?: number | null;
  priceOutPerMTok?: number | null;
  gpuSecondPrice?: number | null;
  priceImageOutPerMTok?: number | null;
}

export interface CallParamsView {
  maxOutputTokens?: number;
  temperature?: number;
  reasoningEffort?: 'low' | 'medium' | 'high';
}

export interface RoleView {
  role: AgentRole;
  needs: string[];
  primaryModelId: string | null;
  backupModelId: string | null;
  params: CallParamsView;
  promptVersion: string | null;
  scope: 'platform' | 'workspace' | null;
  problems: string[];
}

export interface RolesResponse {
  roles: RoleView[];
}

export interface RoleAssignment {
  role: AgentRole;
  primaryModelId: string;
  backupModelId: string | null;
  params: CallParamsView;
}

export interface RoleCheck {
  modelId: string;
  provider: Provider;
  ok: boolean;
  latencyMs: number;
  costUsd?: number;
  error?: { code: string; message: string };
}

export interface RolesTestResponse {
  ok: boolean;
  roles: Array<{ role: AgentRole; ok: boolean; checks: RoleCheck[]; error?: { code: string; message: string } }>;
}

export interface DefaultsResponse {
  defaults: WorkspaceDefaults;
  recommended: WorkspaceDefaults;
}

export interface BudgetResponse {
  budget: Budget;
  recommended: Budget;
  spend: { month: string; monthUsd: number };
}
