-- Track 02 upgrade: OpenAI GPT-Image-2.6 Sunburst draws library sheets, storyboard panels and final keyframes, with
-- the Gemini image models on Vertex AI as automatic backups (a 429, outage or bad key on OpenAI falls through to them).
-- Prices, USD per million tokens (OpenAI model page, December 2026):
--   gpt-image-2.6-sunburst  $5 text in, $1.25 cached text in, $8 image in, $30 image out

-- Reference images are billed at their own input rate on GPT Image; NULL keeps billing them as ordinary input.
ALTER TABLE "models" ADD COLUMN "price_image_in_per_mtok" DECIMAL(12, 6);

INSERT INTO "models" ("tenant_id", "provider", "model_id", "capabilities", "price_in_per_mtok", "price_cached_in_per_mtok", "price_out_per_mtok", "price_image_out_per_mtok", "price_image_in_per_mtok")
VALUES (NULL, 'openai', 'gpt-image-2.6-sunburst', '["image", "vision"]', 5, 1.25, 30, 30, 8)
ON CONFLICT ("provider", "model_id") WHERE "tenant_id" IS NULL DO NOTHING;

-- Move the platform defaults only where they still are the Track 02 defaults, so an admin's own choice is kept.
UPDATE "agent_profiles" a
SET "primary_model_id" = s.id, "backup_model_id" = a."primary_model_id", "updated_at" = now()
FROM "models" s, "models" cur
WHERE a."tenant_id" IS NULL
  AND a."role" IN ('illustrator', 'storyboarder')
  AND cur.id = a."primary_model_id"
  AND cur."provider" = 'vertex'
  AND cur."model_id" IN ('gemini-3-pro-image', 'gemini-3.1-flash-image')
  AND s."tenant_id" IS NULL AND s."provider" = 'openai' AND s."model_id" = 'gpt-image-2.6-sunburst';
