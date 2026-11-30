# Story & Shot Planner — Claude Code Kickoff Brief

> Paste this file into the repo root (or as the first prompt) to start development.
> **This file is the source of truth.** It supersedes the earlier architecture doc (https://claude.ai/artifact/KM99YVCBwkpBU3TkMs7fco) wherever they differ.
> Hackathon brief and sample pack: `Sample-input-output/` (Track 01 · Story & Shot Planner, Script to Screen hackathon).
> **UI/UX source of truth:** `design/shot-planner-mock.html` (open it in a browser; the "Mock state" menu jumps to each screen). `apps/web` must match its screens, flows and copy.

---

## 0. Non-negotiable rule (Rule 27)

Every solution, line of code and architectural choice must be **enterprise-grade**, built to support **millions of users** with massive concurrent traffic and transactions. Before you implement anything, check that it will hold up under that load. Never build a short-term demo.

In practice this means:
- Services are stateless and scale horizontally.
- Long-running work runs through a durable job queue.
- Writes are idempotent.
- Every tier is multi-tenant, observable, and has limits and back-pressure.

**The hackathon deadline changes the order of work, never the quality bar.** Everything built before submission is production-grade. Work the judges don't need (platform admin console, sign-in, the move to Cloud Run) is scheduled after submission (section 11), not built as a shortcut.

**Minimal by design (decided 27 Nov 2026).** The infrastructure is the app plus PostgreSQL, with AWS S3 for files. There is no Temporal, Redis, PgBouncer, secret manager or telemetry stack. This still meets Rule 27:
- App processes keep no state, so any number of copies can run.
- Background work is a durable Postgres job queue (`FOR UPDATE SKIP LOCKED`) that any number of workers share.
- Live updates use Postgres `LISTEN/NOTIFY`.
- Every write is idempotent.
- Moving to managed services later is a configuration change, not a rewrite.

**Sign-in (added 28 Nov 2026): email and password, no SSO.** People sign up, then wait until an admin approves them. Members see only their own projects; owners and admins see every project and get **Manage users**, where they approve sign-ups, make an account read-only, or block it. Details are in section 8a. Every row still carries `tenant_id`, and every request resolves its workspace and user through one function (`actorFor`).

---

## 1. Product

**One line:** a creator brings a story in any form. The product works with them in a chat to shape it, asks the few questions that capture their intent, and produces a complete, approved **Shot Planner PDF** that every later stage (images, voices, video) can follow.

**Two ways in**
- **Co-writing path:** only a one-line idea. Co-write the story in a chat, then the creator approves the story.
- **Direct path:** a finished story (typed, `.txt` or PDF). Skip straight to the intent interview.
- **Bonus inputs:** voice notes (transcribed) and several documents at once.

**What the product must do** (from the brief, plus the agreed UX)
1. **Two ways in**, as above.
2. **Story chat:** the AI suggests improvements **one question at a time**, each with a short reason. Suggested answers appear as 2–3 chips; the creator can always type their own answer. Every suggestion is accepted, rejected or answered differently, and the story updates live beside the chat.
3. **Inline story editing:** the creator clicks any paragraph (or selects words) and tells the AI what to change. The AI proposes a rewrite shown as a word-level diff; the creator accepts, tries again, refines or discards it. An accepted edit changes the rest of the conversation (section 4).
4. **Intent interview:** a chat where **each question depends on the previous answer**. There is no fixed question list. It asks only what the story and voice notes don't already answer (emotion of key moments, the look, what the audience should feel, camera ideas). Few, sharp questions; every answer is recorded.
5. **Flag problems:** a tone that doesn't fit, missing information, or a continuity issue, raised as turns in the intent chat, each with a suggested fix. The creator decides each one.
6. **Break it down:** split the story into scenes and shots; every shot gets every field in section 5.
7. **Characters and locations:** list every one with a description later tracks can use.
8. **Edit and approve:** the creator can change any shot. Approval locks the plan.
9. **Export:** the Shot Planner as a clean, readable PDF matching `Sample-input-output/output/`.
10. **Settings:** org owners and admins connect OpenAI, Anthropic (Claude), Google (Gemini) and Ollama, price each model, choose the model for each job, and set budgets. The product runs on whatever is configured there (section 6).

**UX principles** (see `design/shot-planner-mock.html`)
- **Document beside chat.** Story and intent screens show the working document (story, or film brief) on the left and the chat on the right, each scrolling on its own. On phones, a Chat / Story (or Chat / Brief) switch swaps the panes.
- **One question per turn**, at most 3 suggested-answer chips, chip labels under 25 characters, a free-text box always available.
- **Show the change before it happens:** a pending story change is previewed in the document with a dashed underline; accepted changes are highlighted.
- **The creator can always go back:** "Change answer" on any past answer, and "Undo edit" on any story edit, rewinds the conversation to that point.
- **Nothing changes without the creator's OK**, and every AI suggestion says why.

**Hard rules**
- **Dialogue is copied word for word** from the approved story. Never change it without asking.
- **Never invent characters** (or locations) without asking.
- Shots are **3–6 seconds** (configurable).
- **A person approves before every expensive step.** Rejecting takes one short comment, and the item comes back with that feedback applied.
- **Cap automatic retries at 2.** After two failed attempts, hand the item to a person.
- **Log every model call** with model, tokens in and out (or GPU seconds), cost, step, and the shot ID.
- **API keys stay private:** never in code, logs or the repository.

**Out of scope:** image generation, video generation, voice synthesis, real-time co-editing.

**Efficiency is judged** (tokens and cost per shot planned). Minimize tokens, latency and cost **without lowering output quality**. Quality is enforced by measurable gates and is never traded for cost.

---

## 2. Tech stack (decided)

| Layer | Choice |
|---|---|
| Repo | pnpm workspaces, TypeScript everywhere (no Turborepo) |
| Frontend | React with Vite (SPA) in `apps/web`, built into static files that the server serves |
| Server | Node with Fastify in `apps/server`: REST + SSE, serves the web build, and runs the short AI calls for chat turns and inline edits |
| Background jobs | `pg-boss` (a Postgres job queue) in the same `apps/server` image, started with `ROLE=worker`: drafts, extraction, shot writing, validation, PDF rendering |
| Database | PostgreSQL (the existing Cloud SQL instance) via Prisma. One `DATABASE_URL` everywhere: server, jobs, migrations, seed |
| Live updates | SSE, fed by Postgres `LISTEN/NOTIFY` |
| Files | AWS S3 for uploads and generated PDFs; downloads through short-lived presigned URLs |
| AI provider keys | Entered in Settings, encrypted in Postgres (AES-256-GCM) with `APP_SECRET`; never returned to the browser |
| Validation and contracts | Zod, single source of truth in `packages/shared` |
| Input extraction | PDF and text parsed deterministically (no LLM); voice via the transcription model |
| PDF | React to HTML, then Playwright (headless Chromium) to PDF, A4 landscape |
| Logs | Structured JSON logs to stdout (pino). Tokens, cost and latency of every model call are stored in `usage_events` |
| Runtime | One Docker image. On the VM, Docker Compose runs it twice (`ROLE=web`, `ROLE=worker`) behind Caddy for HTTPS |
| Local dev | `pnpm dev` runs web and server; the database comes from `.env`. No containers needed |
| Configuration | Eight variables (`.env.example`): `NODE_ENV`, `PORT`, `DATABASE_URL`, `APP_SECRET`, `S3_BUCKET`, `S3_REGION`, `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY` |
| Models | **Whatever is configured in Settings:** OpenAI, Anthropic (Claude), Google (Gemini), Ollama. Seeded with OpenAI (`gpt-6.2-sol` for text, `gpt-transcribe` for audio) because that key exists today. All calls go through the provider-agnostic gateway |

---

## 3. Monorepo layout

```
gcu/
├── apps/
│   ├── web/        React (Vite): the screens in design/shot-planner-mock.html
│   └── server/     Fastify API + SSE + static web; ROLE=worker runs the pg-boss jobs
├── packages/
│   ├── shared/     Zod schemas (section 5), env config, pure helpers (vague-term check, word diff)
│   ├── db/         Prisma schema, migrations, seed, tenant-scoped repositories
│   └── core/       conversation engine, model gateway and adapters, agents and prompts, PDF templates
├── infra/          Dockerfile, compose.vm.yml, Caddyfile
├── scripts/        check-deps.mjs and other repo scripts
├── .env.example
└── pnpm-workspace.yaml
```

**Dependency rules** (checked by `scripts/check-deps.mjs` in `pnpm lint`, which reads every `package.json`; pnpm's strict `node_modules` already blocks undeclared imports):
- Apps import only from packages, never from each other.
- `shared` depends only on `zod`.
- `core` never touches HTTP or the database directly; those are injected as ports.

**Image:** one `node:22` (Debian slim) image with Chromium for PDF rendering; non-root user; tagged with the git SHA. The same image runs as web or worker.

---

## 4. Workflow (one state machine per project, stored in Postgres)

Each project's stage lives in `projects.stage`. A stage change is a single conditional update (`UPDATE … WHERE id = $id AND stage = $expected`), so two requests can never both move a project. The stages:

```
INTAKE → [co-writing path] STORY_CHAT (turns + inline edits) → STORY_REVIEW ─┐
       → [direct path] ─────────────────────────────────────────────────────┴→ EXTRACTING
→ INTENT_CHAT (dynamic turns) → INTENT_REVIEW → PLANNING → WRITING_SHOTS → VALIDATING (max 2 attempts)
→ PLAN_REVIEW ⇄ (edits / reject with comment) → LOCKED → RENDERING → COMPLETED

A story edit accepted after STORY_REVIEW moves the project back to STORY_REVIEW (section 4, "Edit impact").
```

**Human checkpoints** (a project may wait at one for days; nothing runs while it waits):

| Checkpoint | When | Gates |
|---|---|---|
| `storyApproved` | Co-writing path only; reopened by any later story edit | Extraction and the intent chat |
| `intentApproved` | Both paths: the intent chat has reached its end, every flagged issue is decided, and the creator chooses "Build the shot plan" | The shot breakdown (the expensive step) |
| `planApproved` | Both paths | Locks the plan, then rendering |

Rejecting at any checkpoint takes one short comment. The item is regenerated with that feedback applied; only the affected parts are regenerated.

**Interactive work vs background work**
- **Interactive (inside the API request):** answering a chat turn, rewinding, proposing an inline edit and accepting one.
  - These are short, capped model calls with a 30 s timeout.
  - The answer, the new story version (if any) and the next turn are written in one transaction and returned in the same response.
  - SSE `turn.typing` covers the wait.
- **Background (pg-boss jobs on the worker):** first draft, extraction, intent derivation, issue scan, scene planning, shot writing, validation and repair, the continuity check, and PDF rendering.
  - An approval creates the next job in the same transaction as the stage change (pg-boss `send` on the transaction's connection), so a crash can never lose it.

**Job rules**
- Jobs are stateless, retryable and idempotent. Each job has a singleton key, `projectId:stage:targetId:attempt`, so the same work is never queued twice.
- Job payloads carry IDs only; jobs read and write content in Postgres, and files in S3.
- Model jobs: 5-minute timeout, exponential back-off, at most 2 automatic retries, then the item is flagged for a person. Schema-level 4xx errors are not retried.
- Shot writing fans out one job per scene, at most 8 at a time per project.
- Job payloads carry a schema version, so a project that waited for days resumes safely after a deploy.

### Intake
- `ingestInputs`: text and `.txt` as-is; PDF via a deterministic text extractor (no LLM); audio via the `transcriber` role. Several files are merged in upload order.
- Classify the input as idea or finished story (deterministic heuristics first: length, presence of dialogue and scene breaks; the `extractor` role only when unclear).
- Voice notes and creator notes are treated as **intent evidence**, not story text.

### Conversation engine (story chat and intent chat)
Both chats run on one engine in `packages/core` (the conversation module). The model chooses and words the next question; deterministic code decides what is allowed.

- **Slots, not fixed questions.** Each flow has a slot registry: the things worth deciding, each with a key, a topic label and the paragraphs or scenes it touches.
  - Story slots, for example: protagonist name and age, tone of key beats, motifs and repeated lines, the ending, stakes.
  - Intent slots, for example: format, framing, creature or antagonist look, audience, camera and sound for key moments, final feeling, lighting of key moments, plus one slot per flagged issue (tone, missing information, continuity).
- **Each turn** (`nextTurn`, called inside the answer request): the code passes the open slots, the answers so far (the slot state), the running summary and the last answer. The model returns one structured `Turn`: `{ slotKey, question, why, chips[≤3]: { label ≤25 chars, value, suggested? }, proposal?, flag?, done }`.
  - The code then checks it: the slot must be open, not already answered and not covered by an edit; chip labels must fit the limit; exactly one chip is marked suggested.
  - An invalid turn is retried once, then the engine falls back to the next open slot with a template question.
- **Dynamic order.** The next question depends on the previous answer. For example:
  - choosing a vertical format opens a framing question;
  - a shadowy wolf opens an audience question and changes the suggested chip on the "when do we see the wolf" issue.
- **Stop rule.** The chat ends when the model returns `done`, when no open slot changes the film, or at the cap (story ≤ 6 turns, intent ≤ 10, configurable). The final turn offers the checkpoint action as a chip ("Approve story", "Build the shot plan").
- **Free text is always accepted.** It is stored as the slot value and passed to the next turn.
- **Rewind.** "Change answer" or "Undo edit" on turn *n* truncates the conversation to *n*, restores the story version and slot state from that point, and asks again. Later turns are kept in history as superseded, never deleted.
- **Prediction for the UI.** The engine reports "about N questions left" by walking the suggested-answer path through the open slots. No model call is needed for this.

### Co-writing path
- `draftStory` (`story_partner` role): the first draft from the idea and any intent evidence.
- **Story chat:** each turn is one suggested improvement with its reason. Accepting a chip applies the change as a new story version, and the document shows it immediately. Turns that would change a paragraph carry that paragraph's ID, so the UI can preview the change in place.
- **Running summary:** after each accepted change, the `extractor` role updates a compact story summary. Turn calls send the summary, the slot state and the last answer, never the whole chat.
- Ends with the `storyApproved` checkpoint. Story versions are immutable; approval pins one version.

### Inline story edits
- **Scope:** one paragraph, or the selected words inside it. Paragraphs have stable IDs (section 5).
- `proposeStoryEdit` (`story_editor` role): input is the paragraph (or selection), the instruction, the scene's neighbouring paragraphs and the running summary. Output is the proposed paragraph text.
  - For a selection, only the selected words are rewritten: a phrase, never a whole new sentence spliced into one.
  - **Try again** passes an attempt number for a different variant. **Refine** applies a new instruction on top of the current proposal.
- **The diff is computed in code** (word-level LCS), never by the model. The UI strikes through removed words and highlights added ones.
- **Checks before a proposal is shown:** no new character or location names unless the instruction asks for one. Otherwise the proposal is retried once, then shown with a warning.
- **Accept** (one transaction) creates a new story version with an edit record, and applies the edit-impact rules below.
- **Discard** costs nothing and records nothing.

### Edit impact (how an edit changes the flows)
Applied deterministically by the conversation module in `packages/core` when an edit is accepted:

| Rule | Effect |
|---|---|
| A not-yet-asked story slot targets the edited paragraph | The slot is closed as "covered by your edit". The AI says so in its reply, and the question is never asked. |
| The edit's instruction answers a slot (e.g. "make it gentler" on scene 1 or 2 sets the tone to playful) | That slot is filled and skipped |
| The story was already approved | `storyApproved` is reopened; the creator must approve again |
| Intent answers depend on the edited scene (e.g. the wolf's look, the wolf-and-sheep issue and the wolf's time of day for scene 3) | Only those intent turns are rewound and asked again; the rest are kept |
| A shot plan exists | The plan is marked for rebuild, and the inline edit box warns about this before Accept |
| Dialogue lines in the edited paragraph | Re-extracted for that paragraph only after approval |

Each intent turn stores the scene and paragraph IDs it depends on, which is how the engine finds what to rewind.

### Extraction (both paths)
`extractStory` (`extractor` role, one call) produces from the approved story:
- **Character registry:** name, role, look, personality and voice.
- **Location registry:** name and description.
- **Dialogue ledger:** every spoken line in order, `{ lineId, speakerId, text }`, with `text` copied as an exact span of the story. A deterministic check confirms every `text` is a substring of the story; any failure is retried, then handed to a person.
- **Scene beats:** the story's own scene breaks, if any.

### Intent chat
- `deriveIntent` (`extractor` role, one call): fills the slots the story, voice notes and creator notes already answer (look, emotion of key moments, ending, theme). The chat opens by showing these as "What I already know", so the creator can see them.
- `flagIssues` (`interviewer` role, one call): finds tone mismatches, missing information and continuity issues, each with a proposed fix. Each issue becomes an open slot in the chat.
- **Turns** come from the conversation engine (`interviewer` role), one question at a time, only for open slots that change the film.
  - Issue turns show a flag (Tone, Missing info, Continuity), the story text in question and the suggested fix. The chips are "Use that" and "Keep it as written", and free text gives the creator's own fix.
  - Suggested fixes and suggested chips may depend on earlier answers.
  - **The creator decides every issue**; nothing is changed automatically.
- **Film brief:** the left pane shows the brief live, as the front-page intent paragraphs, "From your voice note and story", "From our chat" and "Decisions". Slots on the predicted path show "Coming up in the chat".
- Ends with the `intentApproved` checkpoint ("Build the shot plan", with the estimated cost).

### Breakdown
1. `planScenes` (`planner` role): the story to a `ScenePlan` (scenes, shot count per scene, timing, which dialogue lines and characters fall in which scene). The plan is the contract for every later step.
2. `writeShots × N` (`planner` role): one job per scene, at most 8 in parallel per project. Each call gets the stable prefix (instructions, schema, registries, intent), its own scene slice and the previous scene's continuity anchors. Output is structured-output Scene JSON.
3. `validateScene`: see section 9's quality gates. Layer 1 is deterministic (schema, dialogue coverage, registry IDs, durations). Layer 2 is an `extractor`-role pass that flags vague values, run only when layer 1 passes. A failing scene is rewritten with the error list; after **2 failed attempts** it is flagged for the creator.
4. `continuityCheck`: a whole-plan pass (time of day, wardrobe, props, positions). It **raises issues for the creator** instead of rewriting on its own.
5. `PLAN_REVIEW`: the creator edits any shot (each edit creates a new plan version) and approves, which locks the plan. A locked plan rejects edits with `409`.
6. `renderPdf`: deterministic; no LLM involved.

---

## 5. Schemas (`packages/shared`, every field required unless marked `?`)

### Story and conversation

```ts
StoryVersion = {
  storyId, projectId, version, parentVersion?,
  title, logline,
  scenes: [{ sceneNo, title, paragraphs: Paragraph[] }],
  summary,                            // running summary, updated after each accepted change
  approvedAt?
}
Paragraph = { paraId, text }          // paraId is stable across versions; an edit keeps it, a split creates new ones
Turn = {
  turnId, projectId, flow: 'story'|'intent', seq,
  kind: 'question'|'answer'|'edit'|'skip'|'system',
  slotKey?, question?, why?, flag?: 'tone'|'missing'|'continuity',
  chips?: [{ label, value, suggested? }],      // ≤ 3, label ≤ 25 chars
  proposal?,                                    // suggested fix for issue turns
  answer?: { chipIndex?, text },
  targets?: { paraIds[], sceneNos[] },          // what this turn changes or depends on
  causedBy?: turnId,                            // skips caused by an edit
  supersededAt?                                 // set when a rewind replaces it
}
EditProposal = {
  proposalId, projectId, baseVersion, paraId, selection?: { start, end, text },
  instruction, attempt, proposedText, warnings[]
}
Brief = { knownFacts[], slotValues: Record<slotKey, value>, decisions: Record<issueSlotKey, value>, intentParagraphs[] }
```

### Plan

**Core layer (default).** These are the fields the brief requires and the sample PDF shows.

```ts
Plan = {
  planId, projectId, version, status: 'draft'|'approved'|'locked',
  title, logline,
  intentSummary: string[],            // 2–4 short paragraphs, as on the sample's front page
  format: { aspectRatio, fps },       // e.g. 16:9 · 24 fps
  characters: Character[], locations: Location[], scenes: Scene[],
  stats                               // derived in code, never by a model: scenes, shots, dialogue lines, running time
}
Character = { characterId, name, role, look, personalityAndVoice }
Location  = { locationId, name, description }
Scene = {
  sceneId,                            // 'S01'
  title, locationIds[], timeOfDay,    // header: "S01 · The first cry · Hillside pasture and village square · morning"
  shots: Shot[]
}
Shot = {
  shotId,                             // 'S01_SH01'
  order, durationSec,                 // 3–6 by default
  framing,                            // Wide | Medium-wide | Medium | Close-up | ... (enum)
  camera,                             // movement and angle, e.g. "Static, low angle", "Slow push-in", "Tracking left"
  characterIds[], locationId,
  whatWeSee,
  dialogue: [{ lineIds[], speakerId, delivery }],   // empty = "None"; text is rendered from the ledger
  emotion, sound,
  frameDetail?: FrameDetail          // extended layer, see below
}
DialogueLine = { lineId, speakerId, text }          // exact span of the approved story
```

**Dialogue by reference.** Shots point at `lineIds`; models never retype dialogue. The PDF prints the text from the ledger, so dialogue is verbatim by construction and costs no output tokens. When a dialogue tag splits one utterance (`"Lies cost us all, Theo," she said. "Don't do it again."`), the shot references both line IDs and the renderer joins them.

**Extended layer (optional, off by default).** `project.detailLevel: 'core' | 'extended'`. When `extended`, a separate `writeFrameDetail` job adds `FrameDetail` per shot after the plan is approved, on request:

```ts
FrameDetail = {
  frame:    { foreground: FrameElement[], midground: FrameElement[], background: FrameElement[] },
  environment: { terrain, road?: { material, widthM, condition, markings },
                 vegetation: [{ species, count, heightM, position, season, foliage }],
                 structures[], water?, landforms[] },
  sky:      { timeOfDay, sun?: { azimuthDeg, elevationDeg }, moon?: { phase, position },
              clouds, weather, visibility, stars? },
  lighting: { key: { direction, colorTempK, intensity }, fill, rim?, practicals[], mood },
  lens:     { lensMm, heightM, focus },
  characters: [{ characterId, position, pose, action, expression, eyeline, wardrobeRef }],
  props:    [{ name, position, state }],
  motion:   [{ element, direction, speed }],
  transition: { in, out },
  continuity: { carriesFrom?: shotId, notes[] }
}
FrameElement = { label, description, screenPosition: 'left'|'center'|'right', depth, count?, color? }
```

It is never on the default cost path, because judging is per shot planned.

**PDF layout** (match `Sample-input-output/output/Shot-Planner_The-Boy-Who-Cried-Wolf.pdf`; A4 landscape):
1. Front page: "SHOT PLANNER · APPROVED", title, logline, stats row (scenes, shots, dialogue lines, running time, format), creator's intent (two columns).
2. Characters table: name, role, look, personality and voice.
3. Locations table: location, description.
4. One table per scene: shot, sec, framing · camera, characters · location, what we see, dialogue (SPEAKER "exact line" with the delivery beneath), emotion, sound.
5. Footer: "Approved by the creator".
6. Extended layer, when present: one appendix page per scene.

---

## 6. Configurable model gateway (`packages/core`)

Agents request a **role**, never a provider. Models are added or swapped in Settings, with **no redeploy**.

- **Model Registry** (DB): provider, model_id, capabilities, pricing, status. Provider keys are stored encrypted in `provider_connections` (section 7).
- **Agent Profiles:** for each role, a primary model, a fallback chain, params, prompt version and traffic split. Profiles are global, and a tenant may override one (bring-your-own-key).
- **Resolution order:** request override, then tenant override, then global profile. The resolved config is **pinned to the project at start**.
- **Capability guard:** the admin API rejects assigning a model that can't meet a role's requirements (structured output, max output tokens, audio input).
- **Per-call pipeline:**
  1. Resolve the profile.
  2. Run the capability guard.
  3. Check the **budget guard**: per-project and monthly spend, checked and added to atomically in Postgres (`spend_counters`). Over budget: refuse and raise an alert, never silently downgrade.
  4. Apply limits: job concurrency per provider in the queue, plus a per-process limiter for interactive calls.
  5. Check the circuit breaker.
  6. Call the adapter.
  7. Normalize the response and errors.
  8. Meter tokens and cost, tagged with `step` and `shot_id` (section 7).
  9. Write one structured log line (role, model, tokens, cost, latency, outcome).
- **Failover:**
  - On a 5xx, a timeout or an open breaker, move to the next model in the chain.
  - On a 429, back off, then fail over.
  - Fallback models must be eval-approved in advance. The gateway **never silently downgrades**.

```ts
interface LLMProvider {
  generate(req: GenRequest): Promise<GenResponse>;
  stream(req: GenRequest): AsyncIterable<GenChunk>;
  generateStructured<T>(req: GenRequest, schema: ZodSchema<T>): Promise<T>;
  transcribe?(req: TranscribeRequest): Promise<TranscribeResponse>;
  healthCheck(): Promise<boolean>;
}
```

**Adapters before submission (all four providers):**

| Adapter | Structured output | Audio input (transcriber) | Model discovery |
|---|---|---|---|
| OpenAI | JSON schema response format | Yes (`gpt-transcribe`) | List models API |
| Anthropic (Claude) | Tool use / structured output | No | List models API |
| Google (Gemini) | Response schema | Yes | List models API |
| Ollama (native API) | `format` with a JSON schema | No | `/api/tags` on the configured server |

Each adapter also covers OpenAI-compatible endpoints (vLLM, OpenRouter, LiteLLM) where they apply. Capabilities are stored per model, so the guard rejects a role a model can't do. For example, a Claude or Ollama model can't be the transcriber.

**Which models run:** whatever is configured in Settings, for any provider. This includes the judged deployment. The Track 01 brief names OpenAI models; letting other providers run is a deliberate product decision.

**Default profiles (seed data = the "OpenAI only" preset; editable in Settings):**

| Role | Used for | Model | Call profile |
|---|---|---|---|
| story_partner | First draft; story chat turns (one suggestion per turn, with its reason) | `gpt-6.2-sol` | Draft: full. Turns: short prompt, output capped (~250 tokens), structured `Turn` |
| story_editor | Inline paragraph or selection rewrites | `gpt-6.2-sol` | Short prompt (paragraph, neighbours, summary), output capped to about 2× the paragraph |
| interviewer | Intent chat turns, issue flags | `gpt-6.2-sol` | Turns: short prompt, output capped (~250 tokens), structured `Turn`. Issue scan: full |
| planner | Scene plan and shot breakdown | `gpt-6.2-sol` | Full; highest effort |
| extractor | Input classification, story extraction, dialogue ledger, running summary, intent derivation, vague-value check | `gpt-6.2-sol` | Light: tight max output tokens, lowest effort, short prompts |
| transcriber | Voice notes | `gpt-transcribe` | — |

- **Tiering by call profile and by model.** Each role sets its own `params` (max output tokens, temperature, and reasoning effort where the model supports it). With more than one provider connected, the extractor can also move to a smaller model (the "Lowest cost" preset).
- **Backups:** each role may have one backup model on a different provider. It is used only on a 5xx, timeout, open circuit breaker or repeated 429, never to save cost. With only OpenAI connected there is no backup, and outages are handled by retries, back-off and the circuit breaker.
- PDF formatting uses **no model**.

### Settings page (model providers)
Org owners and admins configure models in **Settings** inside `apps/web` (see the mock). Nothing about providers is hard-coded.

- **Providers:**
  - Connecting: OpenAI, Anthropic and Gemini take an API key; Ollama takes a server URL, plus an optional key for a protected proxy.
  - On **Connect**, the API encrypts the key with `APP_SECRET` (AES-256-GCM, a fresh nonce per key) and stores it in `provider_connections`, keeping the last 4 characters for display. It then runs a live test: list the models, then make one tiny structured-output call.
  - **The browser never receives a stored key back,** and keys never appear in logs. Replace key overwrites the encrypted value; Disconnect deletes it; a provider can be paused without deleting its key.
  - `APP_SECRET` must stay stable: if it changes, saved keys can't be decrypted and must be entered again.
- **Models found:**
  - Discovered from each provider on connect and on test, with capabilities: text, structured output, audio input, and context and output limits.
  - Admins enter the price per 1M input and output tokens. An unpriced model shows a warning, because cost per shot would be wrong.
  - Self-hosted models have no token price; their calls log GPU seconds.
- **Model for each job:**
  - One row per role (story partner, story editor, intent interview, shot planner, extractor, transcriber), each with a main model and an optional backup.
  - Presets: OpenAI only, Best quality, Lowest cost, Self-hosted (Ollama).
  - The capability guard blocks saving when a model can't do its job, when a provider is disconnected or paused, or when the backup equals the main model. The UI shows the reason on that row.
  - "Test all" sends one tiny request per role.
- **Defaults** (applied to new projects; a creator can still change format and detail on the input screen):
  - default format, detail level, shot length range (3–6 s recommended) and the plan's language;
  - question limits for the story and intent chats (6 and 10), and suggested answers per question (2 or 3);
  - automatic retries before handing to a person (0–2; the brief caps it at 2);
  - PDF paper size, the extended-detail appendix and the "Approved by the creator" footer.
  - Values are checked before saving (for example, the shortest shot must be shorter than the longest), and the project config pins them at start.
- **Budget:** monthly limit, alert threshold and per-project limit, all enforced by the gateway's budget guard. Model calls stop at the limit; nothing switches to a cheaper model on its own.
- **Profile** (the first tab, open to every user; the other tabs are for owners and admins and show a lock):
  - editable: full name, job title, avatar colour and time zone (used for times in the usage log and version history);
  - workspace name, editable by owners only;
  - read-only: email and role, from the sign-in account.
  - Name and workspace can't be empty. Save and Discard are enabled only when something changed.
- **Entry points:** Settings sits at the bottom of the sidebar, directly under the Dark mode / Light mode toggle. Below it are the team budget card (opens Settings → Budget) and the user's profile (avatar initials in the chosen colour, name, role and workspace), which opens Settings → Profile. The profile block updates as soon as the profile is saved. There is no settings button in the header.
- **Navigation:** the sidebar holds only Projects (top), then Dark/Light mode, Settings, the budget card and the user (bottom). A project's steps (Input → Export) appear once, in the header stepper, never repeated in the sidebar.
- **Inside a project, the header's right side shows:**
  1. **Auto-save status:** a green "Auto-save on" pill that switches to "Saving…" while a change is being written. Its tooltip gives the last-saved time. Every answer, story edit, shot edit and typed input is saved as it happens, so the creator can leave at any time and resume.
  2. **Exit:** a red-themed button (soft red, solid red on hover) that returns to the projects list (home). The "All projects" breadcrumb above the title does the same.

  Both appear only while a project is open. On phones they shrink to icons. The budget card's "This project" line also appears only inside a project.
- **Autosave contract:** each change is written through an idempotent API call (Turn answers, edits, shot PATCH) before the pill returns to "Auto-save on". On a failed write the pill turns into an error state with a Retry action, and the change stays queued in the page, never silently dropped.
- **Scope and safety:**
  - Settings are per tenant (bring-your-own-key), and every change is audit-logged.
  - Running projects keep the config pinned at their start.
  - Resolved profiles and decrypted keys are cached per process for up to 60 s, so a saved change reaches every process within a minute.

**Prompt caching:** order every prompt with the stable prefix first (instructions, schema, registries, intent), then the variable part, so the provider's prefix caching applies. A cache is per provider: track cache hit rate per provider, and expect misses after a failover.

**Self-hosted option (after submission):** `qwen3.8:27b`, `gemma4:31b` or `gpt-oss:120b`, served with vLLM in production; Ollama is for development only.

---

## 7. Data model (Postgres)

| Table | Key columns |
|---|---|
| tenants | id, name, plan, quota_monthly_tokens, budget_usd |
| users | id, tenant_id, email, role (owner/editor/viewer/admin), display_name, job_title, avatar_color, time_zone |
| projects | id, tenant_id, owner_id, title, entry_path (idea/story), detail_level (core/extended), stage, config_snapshot JSONB, token_budget, updated_at |
| inputs | id, tenant_id, project_id, kind (idea/text/pdf/audio), storage_key, sha256, extracted_text, is_intent_evidence |
| story_versions | id, tenant_id, project_id, version, parent_version, content JSONB (scenes and paragraphs with stable `paraId`s), summary, source (draft/turn/edit), source_turn_id, approved_at (immutable versions) |
| story_edits | id, tenant_id, project_id, base_version, result_version, para_id, selection JSONB, instruction, attempt, proposed_text, status (proposed/accepted/discarded), created_at |
| conversation_turns | id, tenant_id, project_id, flow (story/intent), seq, kind (question/answer/edit/skip/system), slot_key, payload JSONB (question, why, chips, proposal, flag, answer), targets JSONB (para_ids, scene_nos), caused_by, superseded_at — unique (project_id, flow, seq) |
| slot_states | tenant_id, project_id, flow, slot_key, value, status (open/answered/covered_by_edit/skipped), depends_on JSONB, updated_turn_id — primary key (project_id, flow, slot_key) |
| dialogue_lines | id, tenant_id, project_id, story_version, line_id, speaker_id, para_id, text, ord |
| plans | id, tenant_id, project_id, version, header JSONB (title, logline, intent, format, registries), scene_versions JSONB, status, approved_at, locked_at |
| scenes | id, tenant_id, project_id, scene_no, version, content JSONB, validation JSONB, attempts, status — unique (project_id, scene_no, version) |
| documents | id, tenant_id, project_id, plan_version, storage_key, page_count, input_hash, sha256 |
| provider_connections | id, tenant_id, provider (openai/anthropic/gemini/ollama), base_url, api_key_encrypted, key_last4, status (connected/paused/error), last_tested_at, last_error — unique (tenant_id, provider) |
| workspace_settings | tenant_id (primary key), defaults JSONB, budget JSONB, updated_at |
| spend_counters | tenant_id, scope (month/project), scope_key, spent_usd, updated_at — primary key (tenant_id, scope, scope_key) |
| models | id, tenant_id NULL, provider, model_id, capabilities JSONB, context_tokens, max_output_tokens, price_in_per_mtok, price_out_per_mtok, gpu_second_price NULL, discovered_at, enabled |
| agent_profiles | id, tenant_id NULL, role, primary_model_id, backup_model_id NULL, params JSONB, prompt_version — one global row per role (tenant_id NULL), optional tenant override |
| usage_events | id, tenant_id, project_id, shot_id NULL, step, role, model_id, input_tokens, cached_input_tokens, output_tokens, images, gpu_seconds, cost_usd, latency_ms, note, created_at — partitioned monthly |
| audit_log | id, tenant_id, actor_id, action, target, diff JSONB, created_at |
| idempotency_keys | tenant_id, key, request_hash, status_code, response JSONB, created_at, expires_at — primary key (tenant_id, key) |

- **Indexes:** `(tenant_id, created_at)` on `projects` and `usage_events`; `(project_id, created_at)` on `usage_events`; unique `(project_id, scene_no, version)` on `scenes`; `(project_id, flow, seq)` on `conversation_turns`; `(project_id, version)` on `story_versions`.
- **Conversation state is rebuilt from rows, not memory.** Any API or worker pod can serve the next turn. Slot state is a derived table, updated in the same transaction as the turn that changes it. A rewind marks later turns as `superseded_at` and recomputes slot state.
- **Tenant scoping:** every repository function takes the workspace ID and filters by it. There is one workspace today, and sign-ups join it; within it, members are scoped to their own projects (section 8a). Row-level security in Postgres comes later.
- **Job queue:** pg-boss creates and manages its own `pgboss` schema in the same database (the database user needs permission to create a schema once).
- **Plan versions** reference scene versions, so an edit to one shot copies one scene, not the whole plan. Diffs between plan versions (bonus) are computed from these references.
- **Data lifecycle:** versioned artifacts, soft delete, retention policy per plan, encrypted backups with point-in-time recovery.

**Usage log (judged deliverable).** `usage_events` exports to CSV with the brief's columns, in order: `time, shot_id, step, model, input_tokens, output_tokens, images, gpu_seconds, cost_usd` (plus `note`).
- `shot_id` holds a single shot, a range (`S01_SH01-S01_SH07`) for scene-level calls, or empty for project-level calls (chat, interview).
- **Cost per shot** = a shot's direct cost plus its even share of scene-level and project-level costs. The report also shows the total for the whole story.
- Cost is computed from the registry's pricing at call time and stored, never recomputed later.

**File keys in S3:**
- `tenants/{tenantId}/projects/{projectId}/inputs/{inputId}`
- `tenants/{tenantId}/projects/{projectId}/pdf/v{n}.pdf`

Private bucket; uploads and downloads go through presigned URLs valid for 15 minutes.

---

## 8. API (`/v1`; every route needs a signed-in session except the four sign-in routes in 8a)

All writes accept an `Idempotency-Key` header. Errors use RFC 9457 problem+json with stable `code` values.

| Method | Path | Purpose |
|---|---|---|
| POST | /v1/uploads | Get a presigned S3 upload URL (PDF, text, audio) |
| POST | /v1/projects | Create a project from `{ idea? , storyText?, uploadIds[]? }` and start its first job |
| GET | /v1/projects/:id | Project status, entry path and current stage |
| GET | /v1/projects/:id/conversations/:flow | Turns for `story` or `intent`, the current open turn and "about N left" |
| POST | /v1/projects/:id/conversations/:flow/answers | Answer the open turn with `{ turnId, chipIndex? , text? }`; returns the next turn |
| POST | /v1/projects/:id/conversations/:flow/rewind | Rewind to `{ turnId }` ("Change answer" / "Undo edit"); returns the reopened turn |
| GET | /v1/projects/:id/story | Latest story version (scenes and paragraphs with IDs) |
| GET | /v1/projects/:id/story/versions/:v | A specific story version |
| POST | /v1/projects/:id/story/edits | Propose an inline edit `{ baseVersion, paraId, selection?, instruction, attempt? }`; returns `{ proposalId, proposedText, diff, warnings }` |
| POST | /v1/projects/:id/story/edits/:proposalId/accept | Accept a proposal; returns the new story version and its effects on the flows |
| POST | /v1/projects/:id/story/approve | Approve the story, or reject it with a comment |
| GET | /v1/projects/:id/brief | The live film brief |
| POST | /v1/projects/:id/intent/approve | Approve the brief and build the shot plan |
| GET | /v1/projects/:id/plan | Latest plan with validation status |
| GET | /v1/projects/:id/plan/versions/:v/diff?against=:w | What changed between two plan versions (bonus) |
| PATCH | /v1/projects/:id/shots/:shotId | Edit a shot; creates a new plan version; `409` once locked |
| POST | /v1/projects/:id/plan/approve | Approve and lock the plan, which triggers rendering, or reject it with a comment |
| GET | /v1/projects/:id/documents/latest | Presigned PDF download URL |
| GET | /v1/projects/:id/usage.csv | Usage log with cost per shot and total |
| GET | /v1/projects/:id/events | SSE stream |

**SSE events:** `stage.changed`, `turn.typing`, `turn.created`, `story.version`, `story.edit.proposed`, `flow.changed` (skipped slots, reopened approvals, rewound intent turns, plan marked for rebuild), `brief.updated`, `scene.progress {done, total}`, `scene.failed`, `plan.ready`, `plan.locked`, `pdf.ready`, `budget.alert`, `error`.

**Optimistic concurrency:** edit proposals and answers carry the story version and turn ID they were made against. A stale request (another tab moved on) returns `409` with the current state, so the UI can refresh instead of overwriting.

**Settings API (profile for everyone; the rest for owners and admins only):**

| Method | Path | Purpose |
|---|---|---|
| GET / PATCH | /v1/me | The current user's profile: name, job title, avatar colour, time zone (email and role are read-only) |
| PATCH | /v1/settings/workspace | Workspace name (owners only) |
| GET | /v1/settings/providers | Providers with status, key last 4 and last test |
| PUT | /v1/settings/providers/:provider | Connect or replace `{ apiKey?, baseUrl? }`; encrypts and stores the key, then tests and discovers models |
| POST | /v1/settings/providers/:provider/test | Live test: list models plus one structured-output call |
| PATCH | /v1/settings/providers/:provider | Pause or resume |
| DELETE | /v1/settings/providers/:provider | Disconnect and delete the stored key |
| GET | /v1/settings/models | Models from connected providers, with capabilities and prices |
| PATCH | /v1/settings/models/:id | Set prices, enable or disable |
| GET / PUT | /v1/settings/roles | Main and backup model per role; `422` with per-role problems when the capability guard fails |
| POST | /v1/settings/roles/test | One tiny request per role |
| GET / PUT | /v1/settings/defaults | Workspace defaults for new projects; `422` with field problems when invalid |
| GET / PUT | /v1/settings/budget | Monthly limit, alert threshold, per-project limit |

**Platform admin API (after submission):**

| Method | Path | Purpose |
|---|---|---|
| GET / POST | /v1/admin/models | List or register models |
| PATCH | /v1/admin/models/:id | Update or disable a model |
| POST | /v1/admin/models/:id/test | Live connectivity and structured-output check |
| GET / PUT | /v1/admin/agents/:role/profile | Read or set the global agent profile |
| PUT | /v1/admin/tenants/:tenantId/agents/:role/profile | Tenant override (bring-your-own-key) |
| GET | /v1/admin/usage | Tokens and cost by tenant, role and model |

---

### 8a. Sign-in and Manage users

| Method | Path | Purpose |
|---|---|---|
| GET | `/v1/auth/session` | Who is signed in (`{ user: null }` when nobody) |
| POST | `/v1/auth/signup` | Create an account (status `pending`) and sign in |
| POST | `/v1/auth/login` | Sign in; sets the session cookie |
| POST | `/v1/auth/logout` | Revoke this session |
| GET | `/v1/admin/users?status&q&cursor` | Owners and admins: users, 50 a page, newest first, with counts per status |
| PATCH | `/v1/admin/users/:id` | Owners and admins: `{ status: active \| restricted \| blocked }` and/or `{ role: admin \| editor }` (role changes are owner-only) |

- **Account status:**
  - `pending`: signed up, waiting for approval. Every API call except the four sign-in routes returns 403 `account_pending`, and the browser shows a waiting page.
  - `active`: normal use.
  - `restricted`: read-only. Every write returns 403 `account_restricted`, and the UI hides create and delete and shows a banner.
  - `blocked`: every session is revoked at once, and sign-in returns 403 `account_blocked`, but only after the right password.
- **Projects:** members see and change only their own projects and uploads. Owners and admins see every project in the workspace, and the dashboard shows each project's owner.
- **Passwords:**
  - scrypt (N=2^15, r=8, p=1), with a random salt per password. The parameters are stored with each hash, so the cost can rise later; a stronger hash is written on the next sign-in.
  - At least 10 characters, with a letter and a digit.
  - An unknown email still costs a full hash, so response time does not reveal which emails have accounts.
- **Sessions:**
  - A 256-bit random token in an HttpOnly, SameSite=Lax cookie. Over HTTPS the cookie is `__Host-gcu_session` and Secure.
  - Only the token's SHA-256 is stored, in `sessions`.
  - A session ends after 7 idle days, and 30 days after sign-in at most.
  - Any write whose Origin header names another site is refused (403 `cross_site_request`).
- **Brute force:**
  - Five wrong passwords in a row lock the account for 15 minutes; the lock is in the database, so it holds across instances.
  - Each process also limits sign-in to 30 tries per IP and 10 per email every 10 minutes, and sign-up to 10 per IP an hour.
- **Guards:** admins cannot change their own access or the owner's; only the owner can make or change admins. Every change is in the audit log (`user.approve`, `user.restrict`, `user.block`, `user.activate`, `user.role`, `user.signup`, `user.locked`).
- **Owner account:** set once per environment, and again to reset the password. The password is read from standard input and never passed as an argument, put in `.env`, or committed:

  ```bash
  pnpm --filter @gcu/server admin:set -- --email you@example.com --name "Your Name"     # prompts for the password, hidden
  # on the VM, from the built image:
  node apps/server/dist/bin/set-admin.js --email you@example.com
  ```

  The first run turns the seeded placeholder owner into this account, so earlier projects stay with it.

## 9. Efficiency without quality loss

**Techniques**
- **Tiering per step by call profile:** with one allowed text model (`gpt-6.2-sol`), the story chat, the interview and the breakdown use the full profile; extraction, summaries and checks use the light profile (tight output caps, lowest effort); PDF formatting uses no model.
- **Running summary:** never resend the whole story or chat history; send the summary, the slot state and the last answer.
- **Small per-turn calls:** one question per turn means one short, capped call per answer. The slot registry, skip rules, rewinds, "questions left" and diffs are code, not model calls.
- **Inline edits send one paragraph,** its neighbours and the summary, never the whole story. Discarded proposals cost one call; "Try again" is one more.
- **No speculative calls:** the next question is generated only after the creator answers. Pre-generating likely next turns is off by default.
- **Dialogue by reference:** models output line IDs, never dialogue text.
- **Ask only about gaps:** derive intent from the story and voice notes first, then chat only about open slots that change the film, within the caps (story ≤ 6 turns, intent ≤ 10).
- **Prompt caching:** stable prefix first, shared by every scene call.
- **Plan once, then write scenes in parallel.**
- **Context slicing:** each writer gets the prefix, its own scene and the previous scene's anchors, never all prior scenes.
- **Structured output:** removes parse and format retries.
- **Targeted repair:** regenerate only the scenes or fields that failed or were rejected, never the whole plan.
- **Deterministic code first:** PDF and text extraction, schema checks, dialogue checks, stats and PDF rendering cost zero tokens.
- **Content-hash caching:** the PDF is keyed by a hash of its inputs (plan version and template version), not by the PDF's own bytes, which change on every render. A layout-only change re-renders with no LLM call.
- **Extended frame detail** only on request, never on the default path.
- **Optional economy mode:** Batch API for non-interactive steps.

**Quality gates (all must pass before the plan can be approved)**
1. 100% of shots pass schema validation.
2. **Every dialogue line in the approved story appears in exactly one shot**, and every referenced line exists in the ledger.
3. Every character and location ID exists in the registries; nothing invented.
4. Every shot is 3–6 seconds (configurable).
5. Every required field holds a concrete value. A banned vague-term list ("some", "various", "etc.") is enforced.
6. Every flagged issue has a creator decision (an answered issue turn).
7. The plan was built from the currently approved story version and brief (not stale after an edit).
8. The creator has approved the plan, which locks it.

**Conversation and edit checks (run in code on every turn and proposal)**
- At most 3 chips, each label ≤ 25 characters, exactly one marked suggested; every question has a `why`.
- No question repeats an answered slot, or asks about a slot covered by an edit.
- Edit proposals add no character or location that isn't in the story, unless the instruction asks for one.

**Eval and regression**
- **Before submission:** the sample pack is the regression test in CI, run from both entry points. Checks: every gate above; all 13 dialogue lines verbatim; no invented characters; running time and shot count reported against the sample (3 scenes, 17 shots, 73 s).
- **After submission:** a golden set of 30 inputs across genres and both entry points, scored with a rubric (intent capture, breakdown completeness, dialogue exactness, cinematic clarity) by an LLM judge plus weekly human sampling. Any change to a model, prompt or profile runs the suite in CI. **The change is blocked if the score drops.**

**Metrics tracked per project:**
- tokens and cost per step and **per shot**, and the total for the whole story;
- latency per step, and per chat turn and edit proposal;
- questions asked per flow, suggested-chip acceptance rate, and free-text rate;
- inline edits proposed, accepted, retried and discarded; questions skipped because of edits;
- first-pass validation rate (target at least 90%);
- repair count;
- cache hit rate per provider (target at least 70% on scene calls).

---

## 10. Non-functional requirements

- **Scalability:**
  - The server keeps no state, so run as many web and worker copies as needed.
  - Workers share the Postgres job queue, and each web process listens for its own projects' notifications.
  - `usage_events` is partitioned by month.
  - Postgres scales up first, then gets a read replica.
  - When connection counts grow, add a pooler. It must run in session mode for the `LISTEN` connections.
- **Back-pressure:** concurrency caps per queue and per provider. Excess work waits in the queue instead of failing.
- **Budget:** per-project and monthly limits from Settings, enforced with atomic Postgres counters. The OpenAI team key has **$15 in total**; its cap is set below that and raises `budget.alert` before it is reached.
- **Reliability:**
  - Durable jobs, capped retries, provider backups, and a circuit breaker per process.
  - Cloud SQL backups and point-in-time recovery.
  - The VM can be recreated from the image and `.env` alone.
- **PDF rendering:** one Chromium per worker, at most 4 pages rendering at once.
- **Security:**
  - Email and password sign-in with admin approval (section 8a). Passwords are stored only as scrypt hashes; sessions are server-side and revocable.
  - Provider keys are encrypted with `APP_SECRET`; they are never logged or returned to the browser.
  - HTTPS through Caddy. The database connection requires TLS.
  - Uploaded text is passed to models as data, never as instructions (prompt-injection guard).
  - Uploads are size- and type-checked; personal data is kept out of logs.
- **Multi-tenancy:** `tenant_id` on every row, with tenant-scoped repositories and tenant-prefixed S3 keys. Per-user roles and project ownership are enforced in the API (section 8a); row-level security in Postgres comes later.
- **Initial SLOs:**
  - API p95 under 200 ms (excluding model calls).
  - First story draft or first intent question in under 10 s.
  - Next chat question after an answer: p95 under 3 s (`turn.typing` shown immediately).
  - Inline edit proposal: p95 under 5 s.
  - 99.9% of jobs complete without manual intervention.
  - PDF render under 60 s for 30 scenes.
- **Environments:** local (`pnpm dev`) and the GCP VM.
- **Releases (decided 28 Nov 2026): manual, no CI/CD for now.**
  - Run `pnpm lint typecheck test build` locally before pushing. Push to a branch, deploy and check that branch on the VM, then merge to `main` and deploy `main`.
  - **VM deploy:** check out the commit on the VM, build the image there tagged with the short git SHA, run `migrate`, then `up -d` (commands in "Deployment on GCP" below). Rollback means `up -d` with the previous SHA's image, which stays on the VM.
  - The VM stores no GitHub credential. Code reaches it by `git pull` over SSH agent forwarding (`gcloud compute ssh gcu-vm -- -A`) or as a git bundle copied from a laptop.
  - CI (GitHub Actions) and a registry come back when the team asks for them.

### Deployment on GCP

*Status: live since 28 Nov 2026 at **https://34-47-152-109.sslip.io**. Verified: web healthy, worker running, `/readyz` 200, 5 migrations applied, S3 configured, Let's Encrypt certificate, http redirects to https, unauthenticated API returns 401.*

| Piece | How it runs |
|---|---|
| GCP project | `gyan-cinematic-universe-516107`, region `asia-south1` (Mumbai, same as S3), zone `asia-south1-a` |
| Database | The existing Cloud SQL for PostgreSQL instance (project `gmx-veril-ai`), one database `gcu`, TLS required, automated backups and point-in-time recovery. Reached through `DATABASE_URL` in `.env`; currently open to all networks (see Known limits) |
| VM | `gcu-vm`: e2-medium (2 vCPU / 4 GB) with 2 GB swap, Debian 12, 50 GB balanced disk, shielded VM, Docker and Compose only. Static IP `34.47.152.109` (`gcu-ip`). Firewall `gcu-allow-web` opens 80 and 443. **No state on its disk** besides `.env` and the image cache. Sized for the build on the VM (peak about 2–3 GB); resize when modules 2–5 need it |
| Containers (`infra/compose.vm.yml`) | `caddy` (HTTPS, SSE-friendly proxy) · `web` (the image with `ROLE=web`) · `worker` (the same image with `ROLE=worker`) |
| Domain and TLS | `34-47-152-109.sslip.io`, a free wildcard DNS name that resolves to the VM's IP, so Caddy gets a real Let's Encrypt certificate. A purchased domain replaces it by changing `GCU_DOMAIN` (section 12) |
| Files | AWS S3 bucket `gcu-bucket` (private, `ap-south-1`). Browsers upload straight to S3, so the bucket's CORS rules must list every site origin: today `https://34-47-152-109.sslip.io` and `http://localhost:5173`. **Add the new origin to the bucket's CORS before switching domains**, or uploads fail with a CORS error |
| Config | `~/gcu/.env` on the VM with the eight variables, mode 600, `NODE_ENV=production`. Never committed, never in the image |
| Logs | Docker JSON logs, 20 MB × 5 per container (optionally shipped to Cloud Logging with the Ops Agent) |

**Release on the VM** (connect with `gcloud compute ssh gcu-vm --zone=asia-south1-a --project=gyan-cinematic-universe-516107 -- -A`):

```bash
cd ~/gcu && git fetch origin && git checkout <branch-or-main> && git pull --ff-only
export GCU_DOMAIN=34-47-152-109.sslip.io GCU_IMAGE=gcu-app:$(git rev-parse --short HEAD)
docker compose -f infra/compose.vm.yml build
docker compose -f infra/compose.vm.yml run --rm migrate
docker compose -f infra/compose.vm.yml up -d
curl -fsS https://$GCU_DOMAIN/readyz
# rollback: GCU_IMAGE=gcu-app:<previous-sha> docker compose -f infra/compose.vm.yml up -d
```

Never run `seed` against this database (it is already seeded). The first owner is set once with `docker compose -f infra/compose.vm.yml run --rm -it --entrypoint node web dist/bin/set-admin.js --email <email>`.

**Rules that keep this production-grade (Rule 27):**
- One image per commit, tagged with its SHA and built from a clean checkout; nothing inside the containers is configured by hand.
- No process keeps anything in memory or on local disk that another copy would need.
- The same image and variables run unchanged on Cloud Run or more VMs.
- **Known limits:** one VM is a single point of failure, and the in-process sign-in rate limits count per instance. Both are acceptable for the hackathon, but neither is the production setup (a shared limiter such as Redis comes with several instances).
- **Security follow-ups after submission:** limit Cloud SQL's authorized networks to `34.47.152.109/32`, rotate the database password, and add the Cloud SQL server CA (`sslmode=verify-ca`).

**Production path (same image; configuration changes only):** web on Cloud Run (at least 3 instances, SSE timeout 3600 s), workers on Cloud Run or several VMs, Cloud SQL high availability plus a read replica on private IP, a session-mode pooler, sign-in with row-level security, and a CDN for the static web build.

---

## 11. Development plan for Claude Code

**The UI is frozen** as `design/shot-planner-mock.html` (27 Nov 2026). From here on, a UI change is agreed in the mock first, then built.

Work phase by phase. Each phase ends with lint, typecheck and tests green and a short summary of what was built. **Never start the next phase on a red build.**

**Deadline: submissions close Sunday 29 November 2026, 9 PM.** Phases 0–7 are for submission and phase 8 comes after it. The timeline below is the target. If a milestone slips, apply the cut line; never lower the quality bar.

| Phase | Target window | Milestone (exit criteria) |
|---|---|---|
| 0. Access and prerequisites | Fri 27 Nov, by 7 PM | Database login works; database `gcu` exists; domain and VM known; S3 bucket and keys ready by Phase 3 |
| 1. Foundation | Fri night | `pnpm build test lint` green; migrations applied to `gcu`; `pnpm dev` starts web and server; the image builds |
| 2. Model gateway and settings API | Sat morning | Live test passes for each connected provider; capability guard and budget guard tested; Settings API stores keys encrypted in Postgres |
| 3. Intake, conversation engine, story, app shell | Sat afternoon–night | The co-writing path works in the browser: idea → story chat → inline edit → approve. Settings screens work. Autosave works. |
| 4. Intent | Sun early morning | Intent chat (dynamic, issues as turns) → brief → "Build the shot plan", from both entry points |
| 5. Breakdown | Sun morning | 17-ish shots for the sample, every quality gate green, the editor saves versions, approve locks |
| 6. Export and usage | Sun midday | PDF matches the sample layout; usage CSV with cost per shot and total |
| 7. Deploy and submit | Sun afternoon, **code freeze 5 PM** | The VM serves HTTPS; both sample paths re-run on the deployed product; README, outputs, CSVs and video submitted before 9 PM |
| 8. After submission | From Mon | Production topology, platform admin, eval gate, extended detail |

**Phase 0: Access and prerequisites** (needs you)
- Database: done 27 Nov. `gcu-user` logs in over TLS to the database `gcu` (PostgreSQL 18.6). Both migrations are applied and the workspace is seeded.
  - `gcu-user` belongs to `cloudsqlsuperuser`, so it can create the job-queue schema.
  - Nobody keeps the credentials anywhere but the git-ignored `.env`.
- Restrict the instance's authorized networks to the VM's IP (plus a developer IP while building). Rotate the password after the hackathon, since it was shared in chat.
- Provide: the VM (or permission to create it), the domain for HTTPS, and the S3 bucket name, region and access keys (needed from Phase 3).
- Git repository: done (`git init`, 27 Nov).

**Phase 1: Foundation** — done 27 Nov 2026: build, lint, typecheck and 36 tests green; migrations, seed, both server roles and graceful shutdown verified against PostgreSQL 14. The Docker image build is verified in CI (Docker wasn't running locally).
- Workspace: pnpm workspaces, shared `tsconfig`, ESLint and Prettier, and `scripts/check-deps.mjs` for the dependency rules.
- `packages/shared`:
  - env config validated with Zod: the eight variables, with readable errors and no secret values in messages;
  - every schema in section 5 plus StoryInput, AgentProfile, Model, UsageEvent, WorkspaceDefaults and the user profile;
  - the vague-term helper;
  - unit tests built on the sample story.
- `packages/db`:
  - Prisma schema from section 7 and migrations, including the monthly-partitioned `usage_events`;
  - seed data: the workspace and its owner, the OpenAI models, the "OpenAI only" role preset, and the recommended defaults and budget;
  - tenant-scoped repository helpers.
  - Tests run against a throwaway Postgres container.
- `apps/server`: Fastify with `/healthz` and `/readyz` (database check), serving the web build; `ROLE=web` or `ROLE=worker` (the worker starts pg-boss with no jobs registered yet); graceful shutdown.
- `apps/web`: Vite + React skeleton with the mock's design tokens (light and dark).
- `infra/`: the Dockerfile (one image), `compose.vm.yml` and the Caddyfile.
- CI: GitHub Actions running lint, typecheck, test and build.

**Phase 2: Model gateway and settings API**
- Registry, resolver and adapters, in this order: OpenAI, Anthropic, Gemini, Ollama (text, structured output, and transcription where supported). Then model discovery and the capability matrix.
- Capability guard, budget guard (Postgres counters), concurrency limits, circuit breaker, backups across providers, usage metering with `step`, `shot_id` and GPU seconds, structured logs.
- Provider keys encrypted with `APP_SECRET` (AES-256-GCM), with a 60 s per-process cache.
- Settings API (section 8): `/v1/me`, workspace, providers, models, roles, defaults, budget, with audit logging and owner and admin checks.
- Tests run against mocked providers, plus one opt-in live test per provider.

*Status: done 27 Nov 2026.* Build, lint, typecheck and format pass. 107 tests pass: the gateway and adapters against mocked providers, and the Settings API against a real Postgres. The 8 live tests are opt-in (`LIVE_OPENAI_API_KEY=… pnpm --filter @gcu/core test live`; keys are passed only for that command and never saved). Implementation notes:
- **Adapters** (`packages/core/src/gateway/adapters`):
  - **OpenAI:** Responses API with a strict `json_schema`, the system prompt sent as a `developer` message so it caches, and `store: false`. Transcription is multipart, 25 MB per part.
  - **Anthropic:** the official SDK, streamed. Sends `output_config` (effort and JSON schema) and a cached system block, and never sends temperature. Uses **server-side refusal fallback** (`fallbacks: "default"`, beta `server-side-fallback-2026-07-01`): when Claude declines on policy grounds, Anthropic retries on its default substitute model, and the usage log notes "served by …". It is sent only first-party, not through a custom base URL.
  - **Gemini:** `v1beta` `generateContent`, with the key in the `x-goog-api-key` header (never in the URL), `responseJsonSchema` and `thinkingLevel`. Audio up to about 14 MB is sent inline; larger audio goes through the Files API and is deleted after use. Google now calls `generateContent` "legacy" but fully supported; moving to the Interactions API is a later task.
  - **Ollama:** `/api/chat` with `format`. Cost is metered as GPU seconds.
- **JSON Schema dialects:** each provider gets only the keywords it accepts (OpenAI strict mode makes optional fields required-nullable; Gemini gets `type: [..., "null"]`). Every answer is still validated in code against the full Zod schema.
- **Failover rules:**
  - Retried on the same model: 429, overload, 5xx, timeouts, network errors and invalid JSON. Up to 2 retries with full-jitter backoff, honouring `retry-after` up to 20 s; a longer wait goes to the backup instead.
  - Sent to the backup: everything above, plus an open breaker, auth, quota or a missing model.
  - **Never sent to the backup:** refusals, truncation and bad requests.
  - The breaker opens after 5 consecutive unhealthy calls, for 30 s.
  - At most 32 calls per provider run at once in each process, with up to 1,000 waiting.
- **Budget guard:** spend is added with one atomic upsert per call, so concurrent calls never lose spend (tested with 25 parallel adds). The check runs before each call, so concurrent in-flight calls can overshoot the limit by at most their own cost.
- **Metering:** every response is metered, including ones that are rejected (the provider charged for them). Prompts, answers and keys are never logged. If metering fails, the creator's answer is kept and the failure is logged at error level for reconciliation.
- **Settings model:** platform rows (`tenant_id` NULL) are the catalogue. Settings writes only workspace rows, which override the platform row with the same provider and model, or the same role. Pricing a platform model creates a workspace copy.
  - Migration `20261127120000_model_cached_price` adds `price_cached_in_per_mtok`.
  - Models without prices are flagged "unpriced" in the API. **Enter prices for `gpt-6.2-sol` in Settings, or the budget guard cannot count its spend.**
- **Provider base URLs** must be https (Ollama may use http). Cloud metadata and link-local addresses are refused, including hostnames that resolve to them.
- **Maintenance:** pg-boss runs two daily jobs, `maintenance.usage-partitions` at 03:15 UTC (and once on worker start) and `maintenance.idempotency-cleanup` at 03:45 UTC.
- **Role defaults:** thinking and reasoning tokens count toward max output tokens on current models, so give `planner` and draft calls generous limits (for example 16k or more) and keep short turn caps (about 250) only on roles that use low effort.

**Phase 3: Intake, conversation engine, story and app shell**
- `apps/web` shell from the mock:
  - layout: sidebar (Projects; theme, Settings, budget and profile at the bottom) and header (breadcrumb, stepper, autosave pill, red Exit);
  - Projects and Input screens;
  - all five Settings tabs;
  - light and dark mode, and phone layouts.
- Uploads via presigned S3 URLs; PDF and text extraction; voice transcription; input classification.
- The conversation module in `packages/core`: slot registries, turn validation, the stop rule, rewind, the "questions left" prediction and the edit-impact rules. Unit-tested without any model, including every branch in the mock.
- The project state machine (section 4): conditional stage changes, the pg-boss jobs for background work, and interactive turns answered within the request.
- Co-writing path: first draft, story chat turns, running summary, story versions with stable paragraph IDs, `storyApproved` checkpoint.
- Inline story edits: propose (paragraph or selection), try again, refine, accept, with the diff computed in code and the edit-impact rules applied on accept.
- Extraction: registries and the verified dialogue ledger.
- `apps/server`: endpoints, SSE through Postgres `LISTEN/NOTIFY`, idempotency keys, `409` on stale versions, and the autosave contract (section 6).

*Status (28 Nov 2026): backend done and tested; web shell, Settings, Input and Story screens built (43 web tests); full browser run waits for an OpenAI key in Settings.*
- **Contract:** `packages/shared/src/schemas/api.ts` holds the typed requests and responses shared by server and browser.
- **Conversation engine** (`packages/core/src/conversation`): slot state is rebuilt from the turns, so a rewind supersedes later turns and replays.
  - Model turns are checked in code and retried once, then a template question is used. The model also names open decisions an answer made pointless; they are closed as skipped.
  - The stop rule and "questions left" need no model call. The edit-impact rules are implemented.
- **Story path:**
  - The draft returns its own slot registry. Each story answer applies its change through the `story_editor` role (a "keep" chip makes no call) and updates the running summary in the same call.
  - Inline edits diff in code and flag new names, retrying once. Accept refreshes the summary, records an edit turn with its effects, and replaces the open question if the edit covered it.
- **Finished-story path:** text and PDFs are parsed without a model. PDF text is reflowed into paragraphs, and front matter before the first scene heading is set aside. The parsed story counts as the approved story.
- **Extraction:** registries plus the dialogue ledger. Every line must be an exact span of its paragraph, said by a known speaker; one retry, then a person decides.
- **Server:**
  - Background work runs as pg-boss jobs. Each job is queued in the same transaction as the stage change, using a Prisma-transaction executor.
  - Every conversation or story write locks the project row and re-checks state, so a stale tab gets 409.
  - Idempotency keys apply to all writes. Live events use NOTIFY inside the write transaction, then LISTEN, then SSE (25 s heartbeat).
  - Uploads go to S3 through presigned PUTs. A processing claim stops double transcription. A failed job records a `problem` the creator can retry.
- **TLS for node-postgres:** `apps/server/src/pg-options.ts` maps `sslmode` the way libpq does. `require` means encrypted but unverified (Prisma behaves the same way). **Production should add the Cloud SQL server CA** with `sslrootcert=/path/server-ca.pem&sslmode=verify-ca`.
- **Migrations:** 3 (uploads, project activity and problem, slot topics, extraction, edit meta) and 4 (intent brief) are applied to Cloud SQL `gcu`.

**Phase 4: Intent**
- Intent derivation, the issue scan, the dynamic intent chat (issues as turns), the live film brief and the `intentApproved` checkpoint.
- `apps/web`: the intent screen (brief + chat) matching the mock, with the phone Chat / Brief switch.
- The finished-story path: PDF in → "Check what we found" → intent.

*Status (28 Nov 2026): backend done and tested; intent screen built (brief, chat, issue turns, approve with estimate).*
- **Opening the chat:** once extraction finishes, the `project.intent` job runs `deriveIntent` (known facts, first intent paragraphs, intent slots with values already prefilled) and `flagIssues` (at most 5 issues, each becoming an issue slot). It then asks the first question.
  - The format is always a slot: prefilled when the creator chose one, otherwise asked first. A format answer sets the project's format.
- **Issues are never skipped:** the model cannot drop an issue, and the chat keeps asking open issues past the question cap.
- **Live brief:** `GET /v1/projects/:id/brief` returns known facts, chat rows marked "coming up" from the prediction, decisions, notes and the plan estimate (shots, running time, and cost from the planner's prices).
- **Approval:** `POST /v1/projects/:id/intent/approve` writes the front-page intent paragraphs, stores the approved brief, moves to PLANNING and queues `project.plan`. Rejecting adds a note to the brief.
- **Story edits after approval** reopen story approval. Only the intent answers that depend on the edited scene are re-asked when the story is approved again.

**Phase 5: Breakdown**
- `planScenes`, parallel `writeShots`, the validators and quality gates, the capped repair loop, and the continuity check raised as issues.
- `apps/web`: the build progress view, the shot plan with gates, characters, locations and versions, the shot editor (dialogue locked), reject with comment, approve and lock.

*Status (28 Nov 2026): backend and shot plan screen done (build progress, gates, raised issues, versions with diff, shot editor with dialogue locked, approve and reject); not yet run against a real model.*
- **Scene plan:** `planScenes` returns scenes with their dialogue lines, shot count and opening/closing continuity anchors. Code checks that every ledger line belongs to exactly one scene, in order; one retry with the problems.
- **Writing shots:** one `project.write_scene` job per scene runs in parallel (8 per worker). Each sends the stable prefix, its scene slice and the previous scene's closing anchor.
  - Shot IDs and order are assigned in code.
  - The layer-1 gates run in code: schema, dialogue coverage and order, speaker match, registry IDs, shot length and banned vague words.
  - A failing scene gets one repair with the error list, then is marked `needs_person` with its problems.
  - The last scene to finish queues `project.finalize_plan`. That runs the continuity check (raised as issues, never rewritten), then moves to PLAN_REVIEW.
- **Versions:** plans are versioned and point at scene versions, so a shot edit copies one scene and creates a new plan version. Dialogue lines and speakers are locked; delivery can be edited.
- **The 8 quality gates** are computed in code. Approve is refused (409 `gates_failing`) until every gate except "approved" passes; approving locks the plan and queues the render. Reject with a comment asks a light call which scenes the feedback touches, and rewrites only those.
- **Usage rows** for scene calls carry the scene's shot range (`S01_SH01-S01_SH07`).

**Phase 6: Export and usage**
- PDF templates in `packages/core` matching the sample (A4 landscape), the render job, upload to S3, presigned download, and caching keyed by an input hash.
- The usage CSV with the brief's columns, plus cost per shot and the total.
- `apps/web`: the export screen (page preview, download, cost card, usage table).

*Status (28 Nov 2026): backend and export screen done (HTML page preview, PDF download, share link, cost card, usage log, both CSVs); not yet run against a real model.*
- **PDF:** rendered deterministically with pdfmake (the bundled Roboto fonts, A4 or US Letter landscape) to the sample's layout:
  - front page: label, title, logline, stats, intent in two columns, characters, locations;
  - one table per scene, with dialogue rendered from the ledger;
  - the "Approved by the creator" footer.
- **Repeat renders:** the creation date is pinned, so identical inputs give identical bytes. Documents are keyed by a content hash (template version, options and plan content), so a repeat render is skipped. PDFs are stored in S3 with SSE-AES256 and served through 15-minute presigned links.
- **Usage:** `GET /v1/projects/:id/usage` returns the rows, including steps done by code at $0, plus totals and cost per shot. A shot's cost is its direct cost, plus an even share of its scene's calls, plus an even share of project-level calls.
  - `usage.csv` uses the brief's columns, times in the creator's time zone, and a TOTAL row; cells that start with a formula character are neutralised.
  - `usage-per-shot.csv` gives the cost of each shot.

**Agents (28 Nov 2026).** The two conversations run as two agents defined in markdown, not in code:
- **Files:**
  - `packages/core/agents/story-narrator.md`: draft, scene-by-scene turns, applying answers, inline edits.
  - `packages/core/agents/intent-capture.md`: derive, issues, coverage-driven turns, front-page summary.
  - `packages/core/skills/*.md`: shared skills (house style, asking questions, follow-ups, scene discussion, coverage, issues).
- **Composition:** an agent's front matter names its role and skills. Each `# task` section is combined with its skills into the instructions, hashed into a version (`story-narrator@…`), checked at server start, and shipped in the package.
- **One action per turn:** ask about an open decision, propose a story change (shown in the existing proposal box with "Use that" / "Keep it as written"), add one follow-up decision after a vague or opening answer (`newSlot`, stored with the question so reloads and rewinds replay it), or finish with its own closing message.
- **Still enforced in code:** one question, at most 3 chips with one suggested, the question caps, every issue decided, the approvals, the gates, the budget and metering. The UI and API are unchanged.
- **Planning quality** (after the first real runs):
  - one plan scene per story scene;
  - a shot budget from the story's length;
  - short fields (word limits with 1.5× tolerance), names rather than IDs in prose;
  - final concrete character and location sheets;
  - approval blocked while any scene still has a problem.

  The sample now plans as 3 scenes and 19–20 shots, with all 13 dialogue lines verbatim (target 3 scenes, 17 shots).

**Phase 7: Deploy and submit**
- Deploy to the GCP VM (section 10): copy `.env`, run migrations, `docker compose up -d`, HTTPS on the domain, firewall allow-list. *Done 28 Nov 2026: live at https://34-47-152-109.sslip.io, all checks green (section 10).*
- Connect providers and enter prices in Settings on the deployed product.
- Run both entry points on the sample pack (plus the voice note); save the PDFs and usage CSVs as the submitted outputs.
- README: how to run, which models it calls, and where keys go (AI keys in Settings, encrypted in the database; the eight variables in `.env`).
- Record the demo video (3 minutes or less), input to output. Submit before 9 PM.

**Cut line if a milestone slips.** Defer in this order, and only with a note in the README:
1. The Gemini and Ollama adapters (OpenAI and Anthropic stay).
2. The Defaults tab, except format and detail.
3. The plan version diff (bonus).
4. "Refine" in inline edits (propose, try again and accept stay).
5. The voice-note input (bonus).

**Never cut:**
- both entry points;
- verbatim dialogue and the other quality gates;
- approvals before expensive steps;
- autosave;
- the usage CSV;
- the PDF matching the sample;
- tenant scoping and idempotency.

**Phase 8: After submission**
- Single sign-on (Google or SAML) next to the email sign-in, and row-level security in Postgres.
- Move to the production path (section 10): web on Cloud Run, more workers, Cloud SQL high availability with a read replica on private IP, a session-mode pooler, a CDN.
- Whatever was deferred at the cut line.
- `apps/admin`: platform console with global defaults, tenants and usage.
- Eval harness: golden set, rubric, LLM judge, CI gate. Backup models only after they pass the eval.
- Extended frame-detail layer in the editor and PDF; the autosave error state with Retry.

**Definition of done for every phase:**
- typed end to end;
- tests passing;
- no secrets in code;
- every endpoint and job is idempotent and tenant-scoped;
- every model call is metered with step and shot ID;
- every screen built in the phase matches `design/shot-planner-mock.html`, in light and dark mode, at phone width;
- structured logs for every request, job and model call;
- works under horizontal scaling (no in-memory state).

---

## 11b. Track 02: Characters, Locations & Shot Images ("Look" step)

*Status (28 Nov 2026): built on branch `feat/track-02-images`; build, lint, format and every test green (end-to-end flow on Postgres with a fake image provider). One live Vertex image call succeeded; live use is blocked until the Google Cloud billing account is upgraded (see Setup).*

**Flow (the Track 02 brief, sample pack `sample-packs/Track-02_…`):** a sixth step, Look, opens once the shot plan is locked.

1. **Library:** one reference per character (full body, plain background, no text, 2:3) and per location (16:9, in the light of the scene it first appears in), drawn in parallel. Each is approved, fixed with a one-line comment (only that image is redrawn, with the previous version attached), or replaced by the creator's own upload.
2. **Storyboards:** Scene 1 is boarded and approved first, so the look is fixed before the other scenes. One draft panel per shot, each drawn with the approved references of its characters and location. When the last panel is ready, code lays out the board (sharp: grid, shot ID, framing, action, exact dialogue) and the vision reviewer checks every panel against the plan and the references (verdict approve / check / fix and a note, plus notes across the board). The creator approves the board, or fixes one panel; the board is recomposed and reviewed again.
3. **Final images:** one 2K 16:9 image per shot of an approved board, from its approved panel (composition) and the references (identity); a "check" note from the review goes into the prompt. Each is approved or fixed.
4. **Export:** a zip in the sample pack's layout: `library/characters/*.png`, `library/locations/*.png`, `storyboards/S0n_storyboard.png` + `_review.pdf`, `keyframes/S0n_SHnn.png` + `settings.json`, and `usage-log.csv` with a TOTAL row and the cost per approved final image.

**Architecture (same rules as the rest of this document):**

- Provider `vertex` (Gemini on Vertex AI, billed to the workspace's own Google Cloud project): signs in with the VM's own service account through the metadata server (no secret), a service account key, or application default credentials, always exchanged for short-lived tokens at Google's fixed addresses. The Gemini API adapter (`gemini`, API key) can draw images too.
- Gateway: `generateImage` with the same guards, retries, failover and metering as text; capabilities `image` and `vision`; image output tokens priced by `price_image_out_per_mtok`; images counted in the usage log.
- Roles: `storyboarder` (draft panels, default `gemini-3.1-flash-image`, $0.50 / $3 / $60 per million tokens in / text out / image out), `illustrator` (references and final images, default `gemini-3-pro-image`, $2 / $12 / $120), `vision_reviewer` (default `gemini-3.1-pro-preview`, $2 / $0.20 cached / $12). Every default ships with its price; change models or prices in Settings.
- Agents: `art-director.md` (character, location, panel, keyframe) and `board-reviewer.md` (review), sharing the `visual-continuity` skill.
- Data: `look_images`, one row per version of one image (character, location, panel, board, keyframe), with status, S3 key, prompt, references, review, cost. `projects.look` holds the plan version, art direction and draft quality.
- Jobs: `look.image.v2` (one per image version) and `look.board.v2` (compose and review a scene), 15-minute expiry, retries after 30 s then 60 s (image models limit requests per minute), at most 2 image jobs per worker at once. A failure after the retries marks that one image "Needs you" with a Try again button; it never blocks the project.
- API: `/v1/projects/:id/look` (+ `/start`, `/style`, `/images/:imageId/decision`, `/images/:imageId/retry`, `/boards`, `/keyframes`, `/uploads`, `/uploads/confirm`, `/export`). Uploads use HMAC-signed tickets and presigned S3 PUTs; files are checked as images.
- Runtime: the app image adds DejaVu fonts for board captions. Migrations `20261129000000_look_images` and `20261129000100_vertex_catalog`.

**Setup before first use:**

1. **Billing:** Gemini on Vertex needs a paid (upgraded) billing account; on a free trial every model answers "Access requires an eligible paid billing account". Upgraded 28 Nov 2026; remaining credits are used first. Some Flash text models were still refused right after the upgrade, which is why the reviewer default is `gemini-3.1-pro-preview`.
2. **Sign-in without a key (decided 28 Nov 2026):** the organisation policy `iam.disableServiceAccountKeyCreation` forbids key files, so the VM runs as `gcu-vertex@gyan-cinematic-universe-516107.iam.gserviceaccount.com` (Vertex AI User only, scope cloud-platform) and the app gets short-lived tokens from the metadata server. In Settings › Providers › Google Cloud (Vertex AI) choose "Use this server’s Google identity" (it saves `{"type":"vm_service_account"}`, no secret). Locally, `gcloud auth application-default login` produces an `authorized_user` file that works too (add `quota_project_id`). A service account key file is still accepted where a policy allows one.
3. Check the prices in Settings › Providers › Models (every default model ships priced; adjust if Google's rates change).
4. Deploy the branch to the VM (`migrate` applies the two migrations), open a locked project, and run the sample plan end to end.

## 11c. Track 03: Character Voice & Dialogue ("Voice" step)

*Status (29 Nov 2026): built on branch `feat/track-03-voice` (from `feat/track-02-images`); build, lint, format and every test green (end-to-end flow on Postgres with a fake Vertex speaking, transcribing and reviewing; ffmpeg for real). Live preset text-to-speech on Vertex checked; custom voices are blocked by a Google quota (see Setup).*

**Flow (the Track 03 brief):** a seventh step, Voice, opens once the shot plan is locked.

1. **Cast:** one pass of the voice director picks a different Gemini preset voice for every speaking character from the plan's "personality and voice", with notes kept in every line (age, timbre, pace). Each character gets a short audition of their most demanding line. The creator approves it, asks for a different voice with a comment (the turned-down voice is never offered again), picks another preset from the list, describes a voice to design, or uploads a recording of a real voice plus the speaker's spoken consent (with a permission checkbox).
2. **Lines:** once every voice is approved, every line of the locked plan is performed in script order, named `S03_SH03_L01` (shot plus place in the shot), with the exact words of the approved story and a direction built in code from the voice notes, the plan's delivery note, the shot's emotion, the shot's length and any retake note. Two takes a round; each take is checked cheapest first:
   - **Length (code):** measured from the WAV; up to 15% too long is sped up with ffmpeg `atempo` (pitch unchanged), more is flagged.
   - **Words (transcription + code):** the take is transcribed and compared word for word (case and punctuation aside). A take with a wrong word never goes further; if no take is exact, one more is drawn (at most 3 a round).
   - **Emotion and voice (audio model):** only exact takes are heard by the voice director, with the approved audition for reference: emotion heard, matches direction, voice matches character, verdict approve / check / retake, note.
   - The best take is chosen (exact words, then fits the shot, then the verdict). The creator approves it, picks the other take, or retakes the line with a one-line note: only that line is performed again.
3. **Export:** a zip: `lines/S03_SH03_L01.mp3` (128 kbps mono), `voice-review.pdf` (file, line, direction, emotion heard, words and length, verdict, takes, approval), `cast.json`, and `usage-log.csv` with a TOTAL row and the cost per approved line.

**Architecture:**

- Gateway: capability `tts`; `speak` (Gemini TTS on Vertex: `responseModalities: AUDIO`, preset or custom voice, style prompt) and `createVoice` (Vertex voices API, designed or replicated), metered like every call; audio can be attached to text calls (the reviewer listens).
- Roles: `voice_actor` (default `gemini-3.8-flash-tts`, $0.50 text in / $9 audio out per million tokens, 25 audio tokens a second), `audio_reviewer` (casting and listening, default `gemini-3.1-pro-preview`), and the existing `transcriber` (Vertex `gemini-3.5-transcribe`, $2 / $12, is in the catalogue; point the transcriber role at it in Settings when OpenAI is not connected).
- Agent: `voice-director.md` (tasks `cast` and `review`, with the `house-style` skill). Words are always compared in code, never by a model.
- Data: `voice_takes`, one row per take (audition or line; version = retake round, take = take within the round), with status, S3 key, direction, transcript, exact words, fits shot, fitted, review, chosen, cost. `projects.voice` holds the plan version and the cast.
- Jobs: `voice.cast.v1` (cast all, or one character), `voice.take.v1` (one audition), `voice.line.v1` (one round of one line), 15-minute expiry, retries after 30 s then 60 s, at most 2 per worker at once. A failure after the retries marks that voice or line "Needs you" with Try again.
- API: `/v1/projects/:id/voice` (+ `/start`, `PUT /cast/:characterId`, `/cast/:characterId/decision`, `/cast/:characterId/retry`, `/lines`, `/lines/:lineKey/decision`, `/lines/:lineKey/retry`, `/takes/:takeId/choose`, `/uploads`, `/recorded`, `/export`). Uploads use HMAC-signed tickets and presigned S3 PUTs; recordings are converted with ffmpeg before use.
- Runtime: ffmpeg comes from the `ffmpeg-static` package (same binary on laptops and in the container). Migrations `20261129020000_voice_takes` and `20261129020100_voice_catalog`.

**Setup before first use:**

1. Vertex already connected for Track 02 is all preset voices need.
2. **Custom voices (designed or recorded):** Google's quota "Global Voice creations requests per minute per project" is 0 on a new project, so every create answers 429 and the app says so on the card. Request an increase in Google Cloud console › IAM & Admin › Quotas (filter "Voice creations"); preset voices work meanwhile.
3. Settings › Agents: if OpenAI is not connected, set the Transcriber to Vertex `gemini-3.5-transcribe`.
4. Deploy the branch (`migrate` applies the two migrations), open a locked project, Voice › Cast the voices.

## 12. Open decisions (use these defaults until told otherwise)

| Decision | Default for now |
|---|---|
| Deployment | **Decided:** one GCP Compute Engine VM (`gcu-vm`, e2-medium) running Docker Compose (Caddy + the app image as web and worker), the existing Cloud SQL for PostgreSQL, and AWS S3 for files. Manual releases, branch first then `main`; no CI/CD for now. Production path in section 10 |
| Background jobs | **Decided:** `pg-boss` on the same Postgres database. No Temporal, Redis or PgBouncer |
| Database connection | **Decided:** one `DATABASE_URL` in the git-ignored `.env`, used everywhere. The instance requires TLS (`sslmode=require`). It's reachable on a public IP for now; restrict its authorized networks to the VM, and use private IP in production |
| Files | **Decided:** AWS S3; bucket and keys in `.env` (to be added) |
| Region | The Cloud SQL instance's region for the VM; pick the S3 region closest to it |
| Domain and TLS | **Now:** `34-47-152-109.sslip.io` (free, real certificate). **Later:** a domain you own; add an A record to `34.47.152.109`, add the new origin to the S3 bucket's CORS, set `GCU_DOMAIN` and run `up -d`; Caddy issues the certificate |
| Models | **Decided:** whatever is configured in Settings (OpenAI, Anthropic, Gemini, Ollama), including for the judged run. Seeded with the OpenAI-only preset. Every model in use must have prices in Settings, so cost per shot is exact |
| Target size per project | Up to 30 scenes, 3–6 s shots; the sample is 3 scenes, 17 shots, 73 s; make both configurable |
| Detail level | `core` by default; `extended` only on request |
| Questions per project | Dynamic, one per turn; caps: story chat ≤ 6 turns, intent chat ≤ 10 turns (issues included); configurable |
| Speculative next-turn generation | Off (saves cost); can be enabled per tenant if turn latency needs it |
| Inline edit scope | One paragraph or a selection within it; multi-paragraph edits after submission |
| Sign-in | **Decided 28 Nov:** email and password, with admin approval of sign-ups, read-only and blocked accounts, and Manage users for owners and admins (section 8a). No SSO for now |
| Plan editor in v1 | Field-level form editing driven by the Zod schema |
| Pricing model | Not decided; usage metering is in place so any model can be added later |

**Start with Phase 1.**
