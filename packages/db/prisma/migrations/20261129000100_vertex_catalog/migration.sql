-- Platform catalogue for Track 02: Gemini models on Vertex AI and default profiles for the three image roles.
-- They resolve only once a workspace connects Vertex AI in Settings › Providers; every choice can be changed there.
-- Every model is priced, so Settings shows a cost from the first image (USD per million tokens, Vertex AI standard
-- global rates, November 2026; a workspace can override any price in Settings):
--   gemini-3-pro-image       $2 in, $12 text out, $120 image out  (about $0.134 per 1K-2K image)
--   gemini-3.1-flash-image   $0.50 in, $3 text out, $60 image out (about $0.067 per 1K image)
--   gemini-3.1-pro-preview   $2 in, $0.20 cached in, $12 out      (the storyboard reviewer: reads images, returns JSON)

INSERT INTO "models" ("tenant_id", "provider", "model_id", "capabilities", "price_in_per_mtok", "price_cached_in_per_mtok", "price_out_per_mtok", "price_image_out_per_mtok")
VALUES
  (NULL, 'vertex', 'gemini-3-pro-image', '["image", "vision"]', 2, NULL, 12, 120),
  (NULL, 'vertex', 'gemini-3.1-flash-image', '["image", "vision"]', 0.5, NULL, 3, 60),
  (NULL, 'vertex', 'gemini-3.1-pro-preview', '["text", "json", "audio", "vision"]', 2, 0.2, 12, NULL)
ON CONFLICT ("provider", "model_id") WHERE "tenant_id" IS NULL DO NOTHING;

INSERT INTO "agent_profiles" ("tenant_id", "role", "primary_model_id", "params", "prompt_version", "updated_at")
SELECT NULL, v.role::"AgentRole", m.id, v.params::jsonb, 'v1', now()
FROM (VALUES
  ('storyboarder', 'gemini-3.1-flash-image', '{}'),
  ('illustrator', 'gemini-3-pro-image', '{}'),
  ('vision_reviewer', 'gemini-3.1-pro-preview', '{"maxOutputTokens": 8192, "reasoningEffort": "low"}')
) AS v(role, model_id, params)
JOIN "models" m ON m."tenant_id" IS NULL AND m."provider" = 'vertex' AND m."model_id" = v.model_id
ON CONFLICT ("role") WHERE "tenant_id" IS NULL DO NOTHING;

-- The Track 01 models get their published prices where none is set yet (a workspace's own prices still win):
-- gpt-6.2-sol $2 in, $0.10 cached in, $10 out. gpt-transcribe is billed per minute and stays unpriced here.
UPDATE "models"
SET "price_in_per_mtok" = 2, "price_cached_in_per_mtok" = 0.1, "price_out_per_mtok" = 10
WHERE "tenant_id" IS NULL AND "provider" = 'openai' AND "model_id" = 'gpt-6.2-sol' AND "price_in_per_mtok" IS NULL;
