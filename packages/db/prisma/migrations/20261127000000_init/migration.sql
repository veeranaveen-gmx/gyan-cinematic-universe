-- CreateSchema
CREATE SCHEMA IF NOT EXISTS "public";

-- CreateEnum
CREATE TYPE "UserRole" AS ENUM ('owner', 'admin', 'editor', 'viewer');

-- CreateEnum
CREATE TYPE "EntryPath" AS ENUM ('idea', 'story');

-- CreateEnum
CREATE TYPE "DetailLevel" AS ENUM ('core', 'extended');

-- CreateEnum
CREATE TYPE "ProjectStage" AS ENUM ('INTAKE', 'STORY_CHAT', 'STORY_REVIEW', 'EXTRACTING', 'INTENT_CHAT', 'INTENT_REVIEW', 'PLANNING', 'WRITING_SHOTS', 'VALIDATING', 'PLAN_REVIEW', 'LOCKED', 'RENDERING', 'COMPLETED', 'NEEDS_PERSON');

-- CreateEnum
CREATE TYPE "InputKind" AS ENUM ('idea', 'text', 'pdf', 'audio');

-- CreateEnum
CREATE TYPE "StorySource" AS ENUM ('draft', 'turn', 'edit');

-- CreateEnum
CREATE TYPE "EditStatus" AS ENUM ('proposed', 'accepted', 'discarded');

-- CreateEnum
CREATE TYPE "Flow" AS ENUM ('story', 'intent');

-- CreateEnum
CREATE TYPE "TurnKind" AS ENUM ('question', 'answer', 'edit', 'skip', 'system');

-- CreateEnum
CREATE TYPE "SlotStatus" AS ENUM ('open', 'answered', 'covered_by_edit', 'skipped');

-- CreateEnum
CREATE TYPE "PlanStatus" AS ENUM ('draft', 'approved', 'locked');

-- CreateEnum
CREATE TYPE "SceneStatus" AS ENUM ('pending', 'writing', 'valid', 'invalid', 'needs_person');

-- CreateEnum
CREATE TYPE "Provider" AS ENUM ('openai', 'anthropic', 'gemini', 'ollama');

-- CreateEnum
CREATE TYPE "ConnectionStatus" AS ENUM ('connected', 'paused', 'error');

-- CreateEnum
CREATE TYPE "AgentRole" AS ENUM ('story_partner', 'story_editor', 'interviewer', 'planner', 'extractor', 'transcriber');

-- CreateEnum
CREATE TYPE "SpendScope" AS ENUM ('month', 'project');

-- CreateTable
CREATE TABLE "tenants" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "name" TEXT NOT NULL,
    "plan" TEXT NOT NULL DEFAULT 'standard',
    "quota_monthly_tokens" BIGINT,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "tenants_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "users" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "tenant_id" UUID NOT NULL,
    "email" TEXT NOT NULL,
    "role" "UserRole" NOT NULL,
    "display_name" TEXT NOT NULL,
    "job_title" TEXT NOT NULL DEFAULT '',
    "avatar_color" TEXT NOT NULL DEFAULT '#355ea6',
    "time_zone" TEXT NOT NULL DEFAULT 'UTC',
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "users_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "projects" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "tenant_id" UUID NOT NULL,
    "owner_id" UUID NOT NULL,
    "title" TEXT NOT NULL,
    "entry_path" "EntryPath" NOT NULL,
    "detail_level" "DetailLevel" NOT NULL DEFAULT 'core',
    "stage" "ProjectStage" NOT NULL DEFAULT 'INTAKE',
    "config_snapshot" JSONB NOT NULL DEFAULT '{}',
    "token_budget" INTEGER,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,
    "deleted_at" TIMESTAMPTZ(3),

    CONSTRAINT "projects_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "inputs" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "tenant_id" UUID NOT NULL,
    "project_id" UUID NOT NULL,
    "kind" "InputKind" NOT NULL,
    "storage_key" TEXT,
    "file_name" TEXT,
    "size_bytes" INTEGER,
    "sha256" TEXT,
    "extracted_text" TEXT,
    "is_intent_evidence" BOOLEAN NOT NULL DEFAULT false,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "inputs_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "story_versions" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "tenant_id" UUID NOT NULL,
    "project_id" UUID NOT NULL,
    "version" INTEGER NOT NULL,
    "parent_version" INTEGER,
    "content" JSONB NOT NULL,
    "summary" TEXT NOT NULL DEFAULT '',
    "source" "StorySource" NOT NULL,
    "source_turn_id" UUID,
    "approved_at" TIMESTAMPTZ(3),
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "story_versions_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "story_edits" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "tenant_id" UUID NOT NULL,
    "project_id" UUID NOT NULL,
    "base_version" INTEGER NOT NULL,
    "result_version" INTEGER,
    "para_id" TEXT NOT NULL,
    "selection" JSONB,
    "instruction" TEXT NOT NULL,
    "attempt" INTEGER NOT NULL DEFAULT 0,
    "proposed_text" TEXT NOT NULL,
    "status" "EditStatus" NOT NULL DEFAULT 'proposed',
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "story_edits_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "conversation_turns" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "tenant_id" UUID NOT NULL,
    "project_id" UUID NOT NULL,
    "flow" "Flow" NOT NULL,
    "seq" INTEGER NOT NULL,
    "kind" "TurnKind" NOT NULL,
    "slot_key" TEXT,
    "payload" JSONB NOT NULL,
    "targets" JSONB NOT NULL DEFAULT '{}',
    "caused_by" UUID,
    "superseded_at" TIMESTAMPTZ(3),
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "conversation_turns_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "slot_states" (
    "tenant_id" UUID NOT NULL,
    "project_id" UUID NOT NULL,
    "flow" "Flow" NOT NULL,
    "slot_key" TEXT NOT NULL,
    "value" TEXT,
    "status" "SlotStatus" NOT NULL,
    "depends_on" JSONB NOT NULL DEFAULT '{}',
    "updated_turn_id" UUID,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "slot_states_pkey" PRIMARY KEY ("project_id","flow","slot_key")
);

-- CreateTable
CREATE TABLE "dialogue_lines" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "tenant_id" UUID NOT NULL,
    "project_id" UUID NOT NULL,
    "story_version" INTEGER NOT NULL,
    "line_id" TEXT NOT NULL,
    "speaker_id" TEXT NOT NULL,
    "para_id" TEXT,
    "text" TEXT NOT NULL,
    "ord" INTEGER NOT NULL,

    CONSTRAINT "dialogue_lines_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "plans" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "tenant_id" UUID NOT NULL,
    "project_id" UUID NOT NULL,
    "version" INTEGER NOT NULL,
    "story_version" INTEGER NOT NULL,
    "header" JSONB NOT NULL,
    "scene_versions" JSONB NOT NULL,
    "status" "PlanStatus" NOT NULL DEFAULT 'draft',
    "approved_at" TIMESTAMPTZ(3),
    "locked_at" TIMESTAMPTZ(3),
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "plans_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "scenes" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "tenant_id" UUID NOT NULL,
    "project_id" UUID NOT NULL,
    "scene_no" INTEGER NOT NULL,
    "version" INTEGER NOT NULL,
    "content" JSONB NOT NULL,
    "validation" JSONB NOT NULL DEFAULT '{}',
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "status" "SceneStatus" NOT NULL DEFAULT 'pending',
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "scenes_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "documents" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "tenant_id" UUID NOT NULL,
    "project_id" UUID NOT NULL,
    "plan_version" INTEGER NOT NULL,
    "storage_key" TEXT NOT NULL,
    "page_count" INTEGER NOT NULL,
    "input_hash" TEXT NOT NULL,
    "sha256" TEXT NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "documents_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "provider_connections" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "tenant_id" UUID NOT NULL,
    "provider" "Provider" NOT NULL,
    "base_url" TEXT,
    "api_key_encrypted" TEXT,
    "key_last4" TEXT,
    "status" "ConnectionStatus" NOT NULL,
    "last_tested_at" TIMESTAMPTZ(3),
    "last_error" TEXT,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "provider_connections_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "models" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "tenant_id" UUID,
    "provider" "Provider" NOT NULL,
    "model_id" TEXT NOT NULL,
    "capabilities" JSONB NOT NULL,
    "context_tokens" INTEGER,
    "max_output_tokens" INTEGER,
    "price_in_per_mtok" DECIMAL(12,6),
    "price_out_per_mtok" DECIMAL(12,6),
    "gpu_second_price" DECIMAL(12,6),
    "enabled" BOOLEAN NOT NULL DEFAULT true,
    "discovered_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "models_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "agent_profiles" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "tenant_id" UUID,
    "role" "AgentRole" NOT NULL,
    "primary_model_id" UUID NOT NULL,
    "backup_model_id" UUID,
    "params" JSONB NOT NULL DEFAULT '{}',
    "prompt_version" TEXT NOT NULL,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "agent_profiles_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "workspace_settings" (
    "tenant_id" UUID NOT NULL,
    "defaults" JSONB NOT NULL,
    "budget" JSONB NOT NULL,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "workspace_settings_pkey" PRIMARY KEY ("tenant_id")
);

-- CreateTable
CREATE TABLE "spend_counters" (
    "tenant_id" UUID NOT NULL,
    "scope" "SpendScope" NOT NULL,
    "scope_key" TEXT NOT NULL,
    "spent_usd" DECIMAL(14,6) NOT NULL DEFAULT 0,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "spend_counters_pkey" PRIMARY KEY ("tenant_id","scope","scope_key")
);

-- CreateTable
CREATE TABLE "usage_events" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "tenant_id" UUID NOT NULL,
    "project_id" UUID,
    "shot_id" TEXT,
    "step" TEXT NOT NULL,
    "role" "AgentRole",
    "provider" "Provider" NOT NULL,
    "model_id" TEXT NOT NULL,
    "input_tokens" INTEGER NOT NULL,
    "cached_input_tokens" INTEGER NOT NULL DEFAULT 0,
    "output_tokens" INTEGER NOT NULL,
    "images" INTEGER NOT NULL DEFAULT 0,
    "gpu_seconds" DECIMAL(12,3) NOT NULL DEFAULT 0,
    "cost_usd" DECIMAL(14,6) NOT NULL,
    "latency_ms" INTEGER NOT NULL,
    "note" TEXT NOT NULL DEFAULT '',
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "usage_events_pkey" PRIMARY KEY ("id","created_at")
) PARTITION BY RANGE ("created_at");

-- CreateTable
CREATE TABLE "audit_log" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "tenant_id" UUID NOT NULL,
    "actor_id" UUID,
    "action" TEXT NOT NULL,
    "target" TEXT NOT NULL,
    "diff" JSONB NOT NULL DEFAULT '{}',
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "audit_log_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "idempotency_keys" (
    "tenant_id" UUID NOT NULL,
    "key" TEXT NOT NULL,
    "request_hash" TEXT NOT NULL,
    "status_code" INTEGER,
    "response" JSONB,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "expires_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "idempotency_keys_pkey" PRIMARY KEY ("tenant_id","key")
);

-- CreateIndex
CREATE UNIQUE INDEX "users_tenant_id_email_key" ON "users"("tenant_id", "email");

-- CreateIndex
CREATE INDEX "projects_tenant_id_created_at_idx" ON "projects"("tenant_id", "created_at");

-- CreateIndex
CREATE INDEX "projects_tenant_id_updated_at_idx" ON "projects"("tenant_id", "updated_at");

-- CreateIndex
CREATE INDEX "inputs_project_id_created_at_idx" ON "inputs"("project_id", "created_at");

-- CreateIndex
CREATE UNIQUE INDEX "story_versions_project_id_version_key" ON "story_versions"("project_id", "version");

-- CreateIndex
CREATE INDEX "story_edits_project_id_created_at_idx" ON "story_edits"("project_id", "created_at");

-- CreateIndex
CREATE UNIQUE INDEX "conversation_turns_project_id_flow_seq_key" ON "conversation_turns"("project_id", "flow", "seq");

-- CreateIndex
CREATE UNIQUE INDEX "dialogue_lines_project_id_story_version_line_id_key" ON "dialogue_lines"("project_id", "story_version", "line_id");

-- CreateIndex
CREATE UNIQUE INDEX "plans_project_id_version_key" ON "plans"("project_id", "version");

-- CreateIndex
CREATE UNIQUE INDEX "scenes_project_id_scene_no_version_key" ON "scenes"("project_id", "scene_no", "version");

-- CreateIndex
CREATE UNIQUE INDEX "documents_project_id_input_hash_key" ON "documents"("project_id", "input_hash");

-- CreateIndex
CREATE UNIQUE INDEX "provider_connections_tenant_id_provider_key" ON "provider_connections"("tenant_id", "provider");

-- CreateIndex
CREATE INDEX "usage_events_tenant_id_created_at_idx" ON "usage_events"("tenant_id", "created_at");

-- CreateIndex
CREATE INDEX "usage_events_project_id_created_at_idx" ON "usage_events"("project_id", "created_at");

-- CreateIndex
CREATE INDEX "audit_log_tenant_id_created_at_idx" ON "audit_log"("tenant_id", "created_at");

-- CreateIndex
CREATE INDEX "idempotency_keys_expires_at_idx" ON "idempotency_keys"("expires_at");

-- AddForeignKey
ALTER TABLE "users" ADD CONSTRAINT "users_tenant_id_fkey" FOREIGN KEY ("tenant_id") REFERENCES "tenants"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "projects" ADD CONSTRAINT "projects_tenant_id_fkey" FOREIGN KEY ("tenant_id") REFERENCES "tenants"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "projects" ADD CONSTRAINT "projects_owner_id_fkey" FOREIGN KEY ("owner_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "inputs" ADD CONSTRAINT "inputs_tenant_id_fkey" FOREIGN KEY ("tenant_id") REFERENCES "tenants"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "inputs" ADD CONSTRAINT "inputs_project_id_fkey" FOREIGN KEY ("project_id") REFERENCES "projects"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "story_versions" ADD CONSTRAINT "story_versions_tenant_id_fkey" FOREIGN KEY ("tenant_id") REFERENCES "tenants"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "story_versions" ADD CONSTRAINT "story_versions_project_id_fkey" FOREIGN KEY ("project_id") REFERENCES "projects"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "story_edits" ADD CONSTRAINT "story_edits_tenant_id_fkey" FOREIGN KEY ("tenant_id") REFERENCES "tenants"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "story_edits" ADD CONSTRAINT "story_edits_project_id_fkey" FOREIGN KEY ("project_id") REFERENCES "projects"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "conversation_turns" ADD CONSTRAINT "conversation_turns_tenant_id_fkey" FOREIGN KEY ("tenant_id") REFERENCES "tenants"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "conversation_turns" ADD CONSTRAINT "conversation_turns_project_id_fkey" FOREIGN KEY ("project_id") REFERENCES "projects"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "slot_states" ADD CONSTRAINT "slot_states_tenant_id_fkey" FOREIGN KEY ("tenant_id") REFERENCES "tenants"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "slot_states" ADD CONSTRAINT "slot_states_project_id_fkey" FOREIGN KEY ("project_id") REFERENCES "projects"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "dialogue_lines" ADD CONSTRAINT "dialogue_lines_tenant_id_fkey" FOREIGN KEY ("tenant_id") REFERENCES "tenants"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "dialogue_lines" ADD CONSTRAINT "dialogue_lines_project_id_fkey" FOREIGN KEY ("project_id") REFERENCES "projects"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "plans" ADD CONSTRAINT "plans_tenant_id_fkey" FOREIGN KEY ("tenant_id") REFERENCES "tenants"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "plans" ADD CONSTRAINT "plans_project_id_fkey" FOREIGN KEY ("project_id") REFERENCES "projects"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "scenes" ADD CONSTRAINT "scenes_tenant_id_fkey" FOREIGN KEY ("tenant_id") REFERENCES "tenants"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "scenes" ADD CONSTRAINT "scenes_project_id_fkey" FOREIGN KEY ("project_id") REFERENCES "projects"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "documents" ADD CONSTRAINT "documents_tenant_id_fkey" FOREIGN KEY ("tenant_id") REFERENCES "tenants"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "documents" ADD CONSTRAINT "documents_project_id_fkey" FOREIGN KEY ("project_id") REFERENCES "projects"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "provider_connections" ADD CONSTRAINT "provider_connections_tenant_id_fkey" FOREIGN KEY ("tenant_id") REFERENCES "tenants"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "models" ADD CONSTRAINT "models_tenant_id_fkey" FOREIGN KEY ("tenant_id") REFERENCES "tenants"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "agent_profiles" ADD CONSTRAINT "agent_profiles_tenant_id_fkey" FOREIGN KEY ("tenant_id") REFERENCES "tenants"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "agent_profiles" ADD CONSTRAINT "agent_profiles_primary_model_id_fkey" FOREIGN KEY ("primary_model_id") REFERENCES "models"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "agent_profiles" ADD CONSTRAINT "agent_profiles_backup_model_id_fkey" FOREIGN KEY ("backup_model_id") REFERENCES "models"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "workspace_settings" ADD CONSTRAINT "workspace_settings_tenant_id_fkey" FOREIGN KEY ("tenant_id") REFERENCES "tenants"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "spend_counters" ADD CONSTRAINT "spend_counters_tenant_id_fkey" FOREIGN KEY ("tenant_id") REFERENCES "tenants"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "usage_events" ADD CONSTRAINT "usage_events_tenant_id_fkey" FOREIGN KEY ("tenant_id") REFERENCES "tenants"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "audit_log" ADD CONSTRAINT "audit_log_tenant_id_fkey" FOREIGN KEY ("tenant_id") REFERENCES "tenants"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "idempotency_keys" ADD CONSTRAINT "idempotency_keys_tenant_id_fkey" FOREIGN KEY ("tenant_id") REFERENCES "tenants"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- ---------------------------------------------------------------------------------------------------------------
-- Hand-written (not generated by Prisma). Keep these when authoring later migrations with `prisma migrate diff`.
-- ---------------------------------------------------------------------------------------------------------------

-- usage_events is partitioned by month. A DEFAULT partition catches rows outside the prepared months, and
-- ensure_usage_events_partitions() (scheduled daily by the worker) creates the coming months ahead of time.
CREATE TABLE "usage_events_default" PARTITION OF "usage_events" DEFAULT;

CREATE OR REPLACE FUNCTION ensure_usage_events_partitions(months_ahead integer DEFAULT 3)
RETURNS integer
LANGUAGE plpgsql
AS $$
DECLARE
  month_start date := date_trunc('month', now())::date;
  lower_bound date;
  upper_bound date;
  partition_name text;
  created integer := 0;
BEGIN
  FOR i IN 0..months_ahead LOOP
    lower_bound := (month_start + make_interval(months => i))::date;
    upper_bound := (month_start + make_interval(months => i + 1))::date;
    partition_name := format('usage_events_y%sm%s', to_char(lower_bound, 'YYYY'), to_char(lower_bound, 'MM'));
    IF to_regclass(partition_name) IS NULL THEN
      EXECUTE format(
        'CREATE TABLE %I PARTITION OF usage_events FOR VALUES FROM (%L) TO (%L)',
        partition_name, lower_bound, upper_bound
      );
      created := created + 1;
    END IF;
  END LOOP;
  RETURN created;
END;
$$;

SELECT ensure_usage_events_partitions(3);

-- Global rows (tenant_id IS NULL) and tenant rows are each unique. A plain unique index would allow duplicate
-- global rows because NULLs are distinct.
CREATE UNIQUE INDEX "models_global_provider_model_key" ON "models" ("provider", "model_id") WHERE "tenant_id" IS NULL;
CREATE UNIQUE INDEX "models_tenant_provider_model_key" ON "models" ("tenant_id", "provider", "model_id") WHERE "tenant_id" IS NOT NULL;
CREATE UNIQUE INDEX "agent_profiles_global_role_key" ON "agent_profiles" ("role") WHERE "tenant_id" IS NULL;
CREATE UNIQUE INDEX "agent_profiles_tenant_role_key" ON "agent_profiles" ("tenant_id", "role") WHERE "tenant_id" IS NOT NULL;
