# syntax=docker/dockerfile:1.7
# One image for the whole app. Command: `web` (API + UI), `worker` (background jobs) or `all`.
# The same image runs migrations and the seed (see infra/compose.vm.yml, profile "tools").

FROM node:22.23.4-bookworm-slim AS base
RUN apt-get update \
 && apt-get install -y --no-install-recommends openssl ca-certificates \
 && rm -rf /var/lib/apt/lists/*
RUN corepack enable
WORKDIR /repo

FROM base AS build
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY apps/server/package.json apps/server/
COPY apps/web/package.json apps/web/
COPY packages/shared/package.json packages/shared/
COPY packages/db/package.json packages/db/
COPY packages/core/package.json packages/core/
RUN --mount=type=cache,id=pnpm-store,target=/root/.local/share/pnpm/store pnpm install --frozen-lockfile
COPY tsconfig.base.json ./
COPY packages packages
COPY apps apps
RUN pnpm -r build
# A production-only copy of the server and its workspace dependencies, plus the built web app and a Prisma
# client generated for this platform.
RUN pnpm deploy --filter @gcu/server --prod /out \
 && cp -r apps/web/dist /out/public \
 && cd /out && node_modules/.bin/prisma generate --schema node_modules/@gcu/db/prisma/schema.prisma

FROM node:22.23.4-bookworm-slim AS runtime
# fonts-dejavu-core: storyboard captions are rendered in code (sharp/Pango) and need a font on the system.
RUN apt-get update \
 && apt-get install -y --no-install-recommends openssl ca-certificates tini fonts-dejavu-core fontconfig \
 && rm -rf /var/lib/apt/lists/*
# The root filesystem is read-only on the VM (compose read_only); fontconfig keeps its cache on the /tmp tmpfs.
ENV NODE_ENV=production PORT=8080 XDG_CACHE_HOME=/tmp/.cache
WORKDIR /app
COPY --from=build --chown=node:node /out ./
USER node
EXPOSE 8080
ENTRYPOINT ["tini", "--", "node", "dist/main.js"]
CMD ["web"]
