<div align="center">

# 🎬 GMX Cinematic Universe

### From one line of story to a film that's ready to make: approved shot plan, storyboards, keyframes and every character's voice

**Story → Intent → Shot plan → Look → Voice**: one platform, with a person in control at every step.

[**▶ Live app**](https://34-47-152-109.sslip.io) · [**Demo video**](#links) · [**Outputs + cost log**](#links)

</div>

---

## At a glance

|                       |                                                                                                              |
| --------------------- | ------------------------------------------------------------------------------------------------------------ |
| **Cost per shot**     | **$0.0173**: the whole story planned for **$0.36** (21 shots), every model call logged                       |
| **Entry points**      | One-line idea **or** finished story (typed or PDF), plus voice notes and several documents at once           |
| **Human checkpoints** | Story approval and plan approval. Nothing expensive runs without a go-ahead                                  |
| **Tracks built**      | **3**: Track 01 Story & Shot Planner (live), **plus Track 02 Look and Track 03 Voice**                       |
| **Quality gates**     | 7 checks in code on every plan (dialogue word for word, 3–6 s shots, every field filled), plus your approval |
| **Engineering**       | Stateless services, job queues, model gateway with failover, **300 automated tests**                         |

## Links

| What               | Where                                                                                               |
| ------------------ | --------------------------------------------------------------------------------------------------- |
| Live app           | https://34-47-152-109.sslip.io (judge sign-in is in our submission form)                            |
| Demo video (2:44)  | _link in the submission form_                                                                       |
| Outputs + cost log | _link in the submission form_: Shot Planner PDF, usage log and cost per shot, for both entry points |

---

## How it scores on each criterion

### ✅ Quality: does the result look and sound right?

- **Dialogue is exact.** Every line in the plan is copied word for word from the approved story, and checked in code: _every line appears in exactly one shot_. In the Voice track, every spoken take is transcribed and compared word for word with the script.
- **Intent is captured, not guessed.** The interview reads the story and the creator's voice note first, then asks only what changes the film. Each question depends on the last answer. The answers become a film brief on the front page of the PDF.
- **Problems are raised, not buried.** Tone mismatches, missing information and continuity issues (for example _"Ben is hammering, then heads uphill empty-handed"_) are flagged with a suggested fix for the creator to decide.
- **The plan the later tracks need.** Every shot has ID, duration, framing, camera, characters, location, what we see, dialogue with delivery, emotion and sound. Characters and locations are described well enough to draw and to voice.

### 💰 Efficiency: tokens and cost per shot

| Sample input (live app, 29 Nov 2026) | Scenes · shots | Tokens in / out | Total cost | **Per shot** |
| ------------------------------------ | -------------- | --------------- | ---------- | ------------ |
| One-line idea + voice note           | 4 · 21         | 81.7k / 19.9k   | $0.362     | **$0.0173**  |
| Full story PDF                       | 3 · 19         | 72.9k / 18.3k   | $0.329     | **$0.0173**  |

How it stays cheap without losing quality:

- **Running summaries**, not the whole story on every turn.
- **Scenes are written in parallel**, each with only the context it needs.
- **Checks in code, at $0:** PDF reading, quality gates and PDF rendering are logged as $0 steps.
- **A cost estimate before the expensive step** ("about 15 shots · about $0.15").
- **Budget guard:** a workspace spending cap that stops calls before they go over.

Every call is logged with time, shot ID, step, model, tokens, images, GPU seconds and cost: the judges' CSV columns, with a TOTAL row and the cost per shot.

### 🔁 Completeness: does it work end to end on the sample input?

Both entry points have been run end to end on the live app: the idea plus voice note (co-writing path) and the full story PDF (direct path). Both end with a locked plan, a 6-page Shot Planner PDF and a usage log (see Outputs). The voice note is transcribed and used to answer questions in advance. Several documents can be added at once.

### 🧑‍🎨 Ease of use: is a person clearly in control at each step?

- **Two approval checkpoints:** the story, then the shot plan. Approving the plan locks it, and the PDF matches the locked version exactly.
- **Every AI change needs your OK:** suggestions come with a reason, inline AI edits show a diff (accept, try again or discard), and one short comment is enough to reject.
- **Edit any shot** in a side panel. Every save is a new version, with _"What changed"_ field by field.
- **Retries are capped:** after two failed attempts the item is handed to a person ("Needs you" with Try again). One failure never blocks a project.
- **The UI keeps you informed:** live progress, auto-save, and a stepper that always shows where you are.

---

## 🚀 Beyond the brief: Tracks 02 and 03 are built too

We didn't stop at the plan. The locked Shot Planner feeds two more working stages, on the same platform, cost log and approval rules. They live on their own branches so the judged Track 01 app stays stable, and we can demo them live.

### 🎨 Track 02: Look (characters, locations, storyboards, keyframes)

Branch `feat/track-02-images` · Gemini image models on Vertex AI

1. **Reference library:** a model sheet for every character and a reference image for every location, in the light of the scene. Approve it, fix it with one line, or upload your own art.
2. **Storyboards:** one panel per shot, drawn from the approved references so characters stay consistent from shot to shot. Scene 1 is approved first, so the look is fixed before the rest.
3. **AI review of every panel:** a vision model checks each panel against the shot plan and the references, and returns approve, check or fix with a note. Boards are laid out in code with shot ID, framing, action and the exact dialogue.
4. **Final keyframes:** one 2K 16:9 image per shot, built from the approved panel (composition) and the references (identity).
5. **Export** in the sample pack's layout: library, storyboards plus review PDF, keyframes plus settings, and a usage log with the **cost per approved image**.

### 🎙️ Track 03: Voice (character voices and dialogue)

Branch `feat/track-03-voice` (includes Track 02) · Gemini TTS on Vertex AI

1. **Casting:** an AI voice director gives every speaking character a distinct voice that fits their age, timbre and pace, with an audition of their hardest line. The creator approves, asks for a different voice, picks from 30 presets, describes a new voice, or uploads a real recording with the speaker's consent.
2. **Performance:** every line of the locked plan is performed in script order, directed by the shot's emotion, its delivery note and its length.
3. **Three checks on every take, cheapest first:**
   - **Words:** the take is transcribed and compared word for word with the script; a wrong word never ships.
   - **Length:** if the take is up to 15% too long for its shot, it is sped up without changing pitch; anything more is flagged.
   - **Emotion:** an audio model listens and compares the take with the character's approved audition.
4. **The creator decides:** approve, pick the other take, or retake with a one-line note. Only that line is redone.
5. **Export:** an MP3 per line, a voice review PDF, the cast sheet and a usage log with the **cost per approved line**.

**On the sample:** 3 characters cast, 13 lines performed, about **$0.017 per line**, **$0.22** in total. When "Got you!" came back as "Gancha", the word check caught it and a correct take was made automatically.

Both branches merge onto main without conflicts, all 300 tests pass on the merged code, and the production Docker image was verified with the bonus tracks included.

---

## 🏗️ Built to scale

| Layer         | Choice                                                                                                                                                                      |
| ------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Web           | React + Vite single-page app, served same-origin behind Caddy (automatic HTTPS)                                                                                             |
| API           | Fastify, stateless. Live updates over server-sent events, fed by Postgres `NOTIFY`                                                                                          |
| Jobs          | pg-boss queues with expiry, retries and per-worker concurrency limits. The same image runs as `web` or `worker`                                                             |
| Model gateway | Role → model mapping, capability and budget guards, retries, provider failover, metering of every call                                                                      |
| Agents        | Prompts defined in markdown (`packages/core/agents`), versioned with the code                                                                                               |
| Data          | PostgreSQL (Prisma) for state, private S3 for files. Nothing is kept on the server's disk                                                                                   |
| Security      | Provider keys encrypted at rest, scrypt passwords, HttpOnly SameSite sessions, cross-site write protection, brute-force lockout, audit log. Vertex sign-in uses no key file |

Add more `web` or `worker` instances without changing code. `KICKOFF.md` has the full design.

## Models it calls

| Role                                      | Default model                                  | Used for                                                |
| ----------------------------------------- | ---------------------------------------------- | ------------------------------------------------------- |
| Story partner, story editor               | `gpt-6.2-sol`                                  | Co-writing chat, suggestions with reasons, inline edits |
| Interviewer                               | `gpt-6.2-sol`                                  | Intent questions and the film brief                     |
| Extractor, planner                        | `gpt-6.2-sol`                                  | Characters, locations, scene and shot breakdown         |
| Transcriber                               | `gpt-transcribe`                               | Voice-note input                                        |
| Storyboarder, illustrator _(Track 02)_    | `gemini-3.1-flash-image`, `gemini-3-pro-image` | Panels, references, keyframes                           |
| Vision reviewer, voice director _(02/03)_ | `gemini-3.1-pro-preview`                       | Reviewing images and listening to takes                 |
| Voice actor _(Track 03)_                  | `gemini-3.8-flash-tts`                         | Character voices                                        |

Change any role's model or price under **Settings › Agents** and **Settings › Providers**.

## Where keys go

- **AI provider keys:** entered in the app under **Settings › Providers**. They are encrypted with `APP_SECRET` and stored in Postgres, and never kept in a file or in this repository. Vertex AI uses the server's own Google identity, so there is no key at all.
- **Infrastructure settings:** go in a `.env` file at the repo root, made by copying `.env.example`. It's gitignored.

| Variable                                                               | What it is                                                      |
| ---------------------------------------------------------------------- | --------------------------------------------------------------- |
| `NODE_ENV`, `PORT`                                                     | `development` / `8080` locally                                  |
| `DATABASE_URL`                                                         | PostgreSQL connection string (URL-encode special characters)    |
| `APP_SECRET`                                                           | Encrypts provider keys. Generate with `openssl rand -base64 32` |
| `S3_BUCKET`, `S3_REGION`, `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY` | Private S3 bucket for uploads and generated files               |

Browsers upload straight to S3, so the bucket's CORS rules must allow `PUT` and `GET` from every site origin, such as `http://localhost:5173` and your live domain.

## Run it locally

**Needs:** Node 22.12+, pnpm 9.15.4 (`corepack enable`), PostgreSQL 16+, an S3 bucket.

```bash
pnpm install
cp .env.example .env               # then fill in the values
pnpm build                         # builds the workspace packages
pnpm db:migrate                    # creates the tables
pnpm db:seed                       # once: workspace, model catalogue, default roles
pnpm --filter @gcu/server admin:set -- --email you@example.com   # owner sign-in; asks for the password
pnpm dev                           # web on http://localhost:5173, API on :8080
```

Sign in, add your OpenAI key under **Settings › Providers**, and start a project from the sample: `01_one-line-idea.txt` (co-writing path) or `02_full-story.pdf` (direct path). For the bonus tracks, check out `feat/track-03-voice` and connect Vertex AI in Settings.

## Deploy (one VM with Docker)

```bash
docker compose -f infra/compose.vm.yml build
docker compose -f infra/compose.vm.yml run --rm migrate       # before each release
docker compose -f infra/compose.vm.yml run --rm seed          # once, on a new database
GCU_DOMAIN=your.domain docker compose -f infra/compose.vm.yml up -d
```

## Checks

```bash
pnpm lint && pnpm typecheck && pnpm test     # 300 tests
```

Server and database tests need a disposable Postgres (`TEST_DATABASE_URL`). Never point it at a shared database.
