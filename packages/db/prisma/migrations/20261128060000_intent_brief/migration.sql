-- AlterTable
ALTER TABLE "projects" ADD COLUMN     "intent_approved_at" TIMESTAMPTZ(3),
ADD COLUMN     "intent_brief" JSONB;

