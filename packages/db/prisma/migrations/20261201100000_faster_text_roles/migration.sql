-- Faster Track 01 waits. The routine text roles had no reasoning effort, so gpt-6.2-sol used its default and
-- thought longer than these tasks need (live, Nov 2026: extraction 29 s, intent 26 s, checks 12 s on average).
--   extractor     extraction, intent derivation and summary, continuity check: structured copying and checking,
--                 still validated by the plan's quality gates
--   interviewer   one intent question at a time, and the issue flags
--   story_editor  applying a creator's one-line change to the story
-- story_partner (writes the story) and planner (designs the shots) keep the model's default: that is where quality
-- is judged. Only platform defaults that set no effort yet are changed; an admin's own choice is kept.
UPDATE "agent_profiles"
SET "params" = "params" || '{"reasoningEffort": "low"}'::jsonb, "updated_at" = now()
WHERE "tenant_id" IS NULL
  AND "role" IN ('extractor', 'interviewer', 'story_editor')
  AND NOT ("params" ? 'reasoningEffort');
