-- Track 03 (Voice): roles voice_actor and audio_reviewer, projects.voice and the voice_takes table.
-- The new enum values are first used by the next migration (Postgres cannot use them in this transaction).

-- AlterEnum


ALTER TYPE "AgentRole" ADD VALUE 'voice_actor';
ALTER TYPE "AgentRole" ADD VALUE 'audio_reviewer';

-- AlterTable
ALTER TABLE "projects" ADD COLUMN     "voice" JSONB;

-- CreateTable
CREATE TABLE "voice_takes" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "tenant_id" UUID NOT NULL,
    "project_id" UUID NOT NULL,
    "plan_version" INTEGER NOT NULL,
    "kind" TEXT NOT NULL,
    "subject" TEXT NOT NULL,
    "version" INTEGER NOT NULL,
    "take" INTEGER NOT NULL,
    "status" "LookStatus" NOT NULL DEFAULT 'queued',
    "voice" TEXT NOT NULL DEFAULT '',
    "direction" TEXT NOT NULL DEFAULT '',
    "comment" TEXT,
    "storage_key" TEXT,
    "duration_sec" DECIMAL(8,3),
    "transcript" TEXT,
    "words_exact" BOOLEAN,
    "fits_shot" BOOLEAN,
    "fitted" BOOLEAN NOT NULL DEFAULT false,
    "review" JSONB,
    "chosen" BOOLEAN NOT NULL DEFAULT false,
    "error" TEXT,
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "cost_usd" DECIMAL(14,6) NOT NULL DEFAULT 0,
    "model_id" TEXT,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,
    "approved_at" TIMESTAMPTZ(3),

    CONSTRAINT "voice_takes_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "voice_takes_project_id_plan_version_kind_subject_idx" ON "voice_takes"("project_id", "plan_version", "kind", "subject");

-- CreateIndex
CREATE UNIQUE INDEX "voice_takes_project_id_plan_version_kind_subject_version_ta_key" ON "voice_takes"("project_id", "plan_version", "kind", "subject", "version", "take");

-- AddForeignKey
ALTER TABLE "voice_takes" ADD CONSTRAINT "voice_takes_tenant_id_fkey" FOREIGN KEY ("tenant_id") REFERENCES "tenants"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "voice_takes" ADD CONSTRAINT "voice_takes_project_id_fkey" FOREIGN KEY ("project_id") REFERENCES "projects"("id") ON DELETE CASCADE ON UPDATE CASCADE;

