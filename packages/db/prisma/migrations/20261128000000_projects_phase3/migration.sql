-- CreateEnum
CREATE TYPE "UploadStatus" AS ENUM ('pending', 'ready', 'failed');

-- AlterTable
ALTER TABLE "inputs" ADD COLUMN     "ord" INTEGER NOT NULL DEFAULT 0,
ADD COLUMN     "upload_id" UUID;

-- AlterTable
ALTER TABLE "projects" ADD COLUMN     "activity" TEXT,
ADD COLUMN     "logline" TEXT,
ADD COLUMN     "plan_needs_rebuild" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN     "problem" JSONB;

-- AlterTable
ALTER TABLE "slot_states" ADD COLUMN     "hint" TEXT NOT NULL DEFAULT '',
ADD COLUMN     "ord" INTEGER NOT NULL DEFAULT 0,
ADD COLUMN     "topic" TEXT NOT NULL DEFAULT '';

-- AlterTable
ALTER TABLE "story_edits" ADD COLUMN     "meta" JSONB NOT NULL DEFAULT '{}';

-- AlterTable
ALTER TABLE "story_versions" ADD COLUMN     "extraction" JSONB;

-- CreateTable
CREATE TABLE "uploads" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "tenant_id" UUID NOT NULL,
    "project_id" UUID,
    "kind" "InputKind" NOT NULL,
    "file_name" TEXT NOT NULL,
    "size_bytes" INTEGER NOT NULL,
    "content_type" TEXT NOT NULL,
    "storage_key" TEXT NOT NULL,
    "status" "UploadStatus" NOT NULL DEFAULT 'pending',
    "extracted_text" TEXT,
    "meta" JSONB NOT NULL DEFAULT '{}',
    "error" TEXT,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "uploads_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "uploads_tenant_id_created_at_idx" ON "uploads"("tenant_id", "created_at");

-- AddForeignKey
ALTER TABLE "uploads" ADD CONSTRAINT "uploads_tenant_id_fkey" FOREIGN KEY ("tenant_id") REFERENCES "tenants"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "uploads" ADD CONSTRAINT "uploads_project_id_fkey" FOREIGN KEY ("project_id") REFERENCES "projects"("id") ON DELETE SET NULL ON UPDATE CASCADE;

