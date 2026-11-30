-- Track 03 catalogue: Gemini voices on Vertex AI and default profiles for the voice roles (changeable in Settings).
-- Prices, USD per million tokens (Vertex AI, November 2026):
--   gemini-3.8-flash-tts    $0.50 text in, $9 audio out (audio is 25 tokens a second: about $0.0007 for a 3-second line;
--                           Google's preview rate until 31 Dec 2026, $1 / $18 from 1 Jan 2027)
--   gemini-3.5-transcribe   $2 in, $12 out (the words check; Settings can move the transcriber role to it)

INSERT INTO "models" ("tenant_id", "provider", "model_id", "capabilities", "price_in_per_mtok", "price_out_per_mtok")
VALUES
  (NULL, 'vertex', 'gemini-3.8-flash-tts', '["tts"]', 0.5, 9),
  (NULL, 'vertex', 'gemini-3.5-transcribe', '["audio", "text"]', 2, 12)
ON CONFLICT ("provider", "model_id") WHERE "tenant_id" IS NULL DO NOTHING;

INSERT INTO "agent_profiles" ("tenant_id", "role", "primary_model_id", "params", "prompt_version", "updated_at")
SELECT NULL, v.role::"AgentRole", m.id, v.params::jsonb, 'v1', now()
FROM (VALUES
  ('voice_actor', 'gemini-3.8-flash-tts', '{}'),
  ('audio_reviewer', 'gemini-3.1-pro-preview', '{"maxOutputTokens": 4096, "reasoningEffort": "low"}')
) AS v(role, model_id, params)
JOIN "models" m ON m."tenant_id" IS NULL AND m."provider" = 'vertex' AND m."model_id" = v.model_id
ON CONFLICT ("role") WHERE "tenant_id" IS NULL DO NOTHING;
