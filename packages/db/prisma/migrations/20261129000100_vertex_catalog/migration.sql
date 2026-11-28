-- Platform catalogue for Track 02: Gemini models on Vertex AI and default profiles for the three image roles.
-- They resolve only once a workspace connects Vertex AI in Settings › Providers; every choice can be changed there.
-- Prices: Gemini 3 Pro Image is billed $2 / $12 per million text tokens in / out and $120 per million image output
-- tokens (about $0.134 per 1K–2K image). The other two are left unpriced, so Settings flags them until a price is set.

INSERT INTO "models" ("tenant_id", "provider", "model_id", "capabilities", "price_in_per_mtok", "price_out_per_mtok", "price_image_out_per_mtok")
VALUES
  (NULL, 'vertex', 'gemini-3-pro-image', '["image", "vision"]', 2, 12, 120),
  (NULL, 'vertex', 'gemini-3.1-flash-image', '["image", "vision"]', NULL, NULL, NULL),
  (NULL, 'vertex', 'gemini-3.8-flash', '["text", "json", "audio", "vision"]', NULL, NULL, NULL)
ON CONFLICT ("provider", "model_id") WHERE "tenant_id" IS NULL DO NOTHING;

INSERT INTO "agent_profiles" ("tenant_id", "role", "primary_model_id", "params", "prompt_version", "updated_at")
SELECT NULL, v.role::"AgentRole", m.id, v.params::jsonb, 'v1', now()
FROM (VALUES
  ('storyboarder', 'gemini-3.1-flash-image', '{}'),
  ('illustrator', 'gemini-3-pro-image', '{}'),
  ('vision_reviewer', 'gemini-3.8-flash', '{"maxOutputTokens": 8192, "reasoningEffort": "low"}')
) AS v(role, model_id, params)
JOIN "models" m ON m."tenant_id" IS NULL AND m."provider" = 'vertex' AND m."model_id" = v.model_id
ON CONFLICT ("role") WHERE "tenant_id" IS NULL DO NOTHING;
