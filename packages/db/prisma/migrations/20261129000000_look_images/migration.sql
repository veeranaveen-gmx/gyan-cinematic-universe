-- Track 02 (Look): Vertex AI provider, image roles, image prices, and the look_images table.
-- Enum values added here are first used by the next migration: Postgres cannot use a new enum value in the
-- transaction that adds it.

-- CreateEnum
CREATE TYPE "LookKind" AS ENUM ('character', 'location', 'panel', 'board', 'keyframe');

-- CreateEnum
CREATE TYPE "LookStatus" AS ENUM ('queued', 'generating', 'ready', 'approved', 'superseded', 'failed');

-- AlterEnum


ALTER TYPE "AgentRole" ADD VALUE 'storyboarder';
ALTER TYPE "AgentRole" ADD VALUE 'illustrator';
ALTER TYPE "AgentRole" ADD VALUE 'vision_reviewer';

-- AlterEnum
ALTER TYPE "Provider" ADD VALUE 'vertex';

-- AlterTable
ALTER TABLE "models" ADD COLUMN     "price_image_out_per_mtok" DECIMAL(12,6);

-- AlterTable
ALTER TABLE "projects" ADD COLUMN     "look" JSONB;

-- CreateTable
CREATE TABLE "look_images" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "tenant_id" UUID NOT NULL,
    "project_id" UUID NOT NULL,
    "plan_version" INTEGER NOT NULL,
    "kind" "LookKind" NOT NULL,
    "subject" TEXT NOT NULL,
    "version" INTEGER NOT NULL,
    "status" "LookStatus" NOT NULL DEFAULT 'queued',
    "source" TEXT NOT NULL DEFAULT 'generated',
    "quality" TEXT NOT NULL DEFAULT 'final',
    "storage_key" TEXT,
    "width" INTEGER,
    "height" INTEGER,
    "prompt" TEXT NOT NULL DEFAULT '',
    "comment" TEXT,
    "refs" JSONB NOT NULL DEFAULT '[]',
    "review" JSONB,
    "error" TEXT,
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "cost_usd" DECIMAL(14,6) NOT NULL DEFAULT 0,
    "model_id" TEXT,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,
    "approved_at" TIMESTAMPTZ(3),

    CONSTRAINT "look_images_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "look_images_project_id_plan_version_kind_subject_idx" ON "look_images"("project_id", "plan_version", "kind", "subject");

-- CreateIndex
CREATE INDEX "look_images_tenant_id_created_at_idx" ON "look_images"("tenant_id", "created_at");

-- CreateIndex
CREATE UNIQUE INDEX "look_images_project_id_plan_version_kind_subject_version_key" ON "look_images"("project_id", "plan_version", "kind", "subject", "version");

-- AddForeignKey
ALTER TABLE "look_images" ADD CONSTRAINT "look_images_tenant_id_fkey" FOREIGN KEY ("tenant_id") REFERENCES "tenants"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "look_images" ADD CONSTRAINT "look_images_project_id_fkey" FOREIGN KEY ("project_id") REFERENCES "projects"("id") ON DELETE CASCADE ON UPDATE CASCADE;

