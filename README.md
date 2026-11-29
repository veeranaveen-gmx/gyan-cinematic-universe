# GMX Cinematic Universe: Story & Shot Planner

Turns a story into an approved, shot-by-shot plan that later stages (images, voices, video) can follow.
Built for Track 01 of the Gyan Builds AI Matrix "Script to Screen" hackathon.

**Live app:** https://34-47-152-109.sslip.io (sign in with the judge account in our submission form)

## What it does

- **Two ways in.**
  - **One-line idea:** co-write the story in a chat. Each suggestion comes with a short reason, and you accept or reject it.
  - **Finished story:** type or paste it, or upload a PDF, and go straight to the intent questions.
  - **Bonus inputs:** voice notes (transcribed) and several documents at once.
- **Intent interview:** a few sharp questions about emotion, look, audience feeling and camera ideas. Every answer is recorded in an intent brief.
- **Flags problems:** tone mismatches, missing information and continuity issues, for you to decide on.
- **Breakdown:** scenes and 3–6 second shots, with characters and locations described for later tracks. Each shot has:
  - shot ID, duration, framing, camera, characters and location
  - what we see
  - dialogue (speaker, exact line, delivery), copied word for word from the approved story
  - emotion and sound
- **Edit and approve:** change any shot, compare versions, and approve to lock the plan.
- **Export:** the Shot Planner PDF and the usage log (CSV) with the cost of every model call, the cost per shot and the total.

There are two human checkpoints: approving the co-written story, and approving the shot plan. Expensive steps start only after the checkpoint before them. Automatic retries stop after two failed attempts, and the item is handed to a person.

## Results on the sample input

Both entry points, run end to end on the live app on 29 Nov 2026:

| Entry point                | Scenes · shots | Total cost | Cost per shot |
| -------------------------- | -------------- | ---------- | ------------- |
| One-line idea + voice note | 4 · 21         | $0.362     | $0.0173       |
| Full story PDF             | 3 · 19         | $0.329     | $0.0173       |

The Shot Planner PDFs and usage logs are in the outputs folder linked in our submission.

## Bonus: Tracks 02 and 03 (built, can be demoed)

Both are built on the same platform: the model gateway, the per-call cost log, and human approval before every expensive step. They are tested and kept on their own branches, so the judged Track 01 app stays stable.

- **Track 02, Look** (`feat/track-02-images`): characters, locations, storyboards and final shot images, made with Vertex AI Gemini image models. Every image is reviewed against the plan, and you approve or retry each one.
- **Track 03, Voice** (`feat/track-03-voice`, which includes Track 02): casts a voice for each character with Gemini TTS and performs every dialogue line. Each take is checked in three ways: the words must match exactly (by transcription), the length must fit the shot, and a director model reviews the emotion. Export gives an MP3 per line, a review PDF and the cost log. On the sample: 13 lines, $0.22 in total.

Both branches merge onto main without conflicts, and all 300 tests pass on the merged code. To try them, check out `feat/track-03-voice`, follow the steps below, and connect Vertex AI under **Settings › Providers**.

## Models it calls

| Role                        | Default model    | Used for                                                |
| --------------------------- | ---------------- | ------------------------------------------------------- |
| Story partner, story editor | `gpt-6.2-sol`    | Co-writing chat, suggestions with reasons, inline edits |
| Interviewer                 | `gpt-6.2-sol`    | Intent questions and the intent brief                   |
| Extractor                   | `gpt-6.2-sol`    | Characters, locations and story structure               |
| Planner                     | `gpt-6.2-sol`    | Scene and shot breakdown                                |
| Transcriber                 | `gpt-transcribe` | Voice-note input                                        |

The model for each role can be changed in **Settings › Agents**. Every call is logged with its tokens and cost, tagged with its shot ID where it has one, and appears in the usage log.

## Where keys go

- **AI provider keys (OpenAI and others):** entered in the app under **Settings › Providers**. They are encrypted with `APP_SECRET` and stored in Postgres, and are never kept in a file or in this repository.
- **Infrastructure settings:** go in a `.env` file at the repo root. Copy `.env.example` to make it. `.env` is gitignored and must never be committed.

| Variable                                                               | What it is                                                                   |
| ---------------------------------------------------------------------- | ---------------------------------------------------------------------------- |
| `NODE_ENV`, `PORT`                                                     | `development` / `8080` locally                                               |
| `DATABASE_URL`                                                         | PostgreSQL connection string (URL-encode special characters in the password) |
| `APP_SECRET`                                                           | Encrypts provider keys. Generate once with `openssl rand -base64 32`         |
| `S3_BUCKET`, `S3_REGION`, `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY` | Private S3 bucket for uploads and generated PDFs                             |

**S3 CORS:** browsers upload straight to S3, so the bucket's CORS rules must allow `PUT` and `GET` from every site origin, for example `http://localhost:5173` and your live domain.

## Run it locally

**Needs:** Node 22.12+, pnpm 9.15.4 (`corepack enable`), PostgreSQL 16+, and an S3 bucket.

```bash
pnpm install
cp .env.example .env               # then fill in the values
pnpm build                         # builds the workspace packages (needed once before dev and seed)
pnpm db:migrate                    # creates the tables
pnpm db:seed                       # once, on a new database: workspace, model catalogue, default roles
pnpm --filter @gcu/server admin:set -- --email you@example.com   # sets the owner's sign-in; asks for the password
pnpm dev                           # web on http://localhost:5173, API on :8080
```

Then sign in, add your OpenAI key under **Settings › Providers**, and create a project from the sample input: `01_one-line-idea.txt` for the co-writing path, or `02_full-story.pdf` for the direct path.

## Deploy (one VM with Docker)

```bash
# On the VM, from the repo root, with .env in place:
docker compose -f infra/compose.vm.yml build
docker compose -f infra/compose.vm.yml run --rm migrate       # before each release
docker compose -f infra/compose.vm.yml run --rm seed          # once, on a new database
GCU_DOMAIN=your.domain docker compose -f infra/compose.vm.yml up -d
```

Caddy serves HTTPS and gets the certificate automatically. The same image runs as `web` and as `worker`. The database is PostgreSQL and files go to S3, so nothing is kept on the VM besides `.env`.

## Architecture

| Path              | What it is                                                                                                                   |
| ----------------- | ---------------------------------------------------------------------------------------------------------------------------- |
| `apps/web`        | React + Vite single-page app                                                                                                 |
| `apps/server`     | Fastify API and pg-boss job workers (same image, `web` / `worker` roles); live updates over SSE from Postgres `NOTIFY`       |
| `packages/core`   | Model gateway (role → model, guards, retries, failover, cost metering) and the agents, whose prompts are defined in markdown |
| `packages/db`     | Prisma schema, migrations and seed                                                                                           |
| `packages/shared` | Zod schemas shared by web and server                                                                                         |
| `infra`           | Dockerfile, VM compose file and Caddyfile                                                                                    |

The server is stateless: projects, jobs, sessions and usage live in Postgres, and files live in S3. More `web` or `worker` instances can be added without code changes. `KICKOFF.md` has the full design.

## Checks

```bash
pnpm lint && pnpm typecheck && pnpm test
```

Server and database tests need a disposable Postgres. Set `TEST_DATABASE_URL`, and never point it at a shared database.
