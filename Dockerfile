# NOTE: the release workflow stamps the tag into package.json's "version", which would change the
# input of every `bun install` on each release and rebuild node_modules from scratch. The install
# steps read this copy instead, with the version pinned and husky's `prepare` dropped, so they only
# rerun when a dependency changes. The image still gets the real package.json from the source.
FROM oven/bun:1-alpine AS manifest
WORKDIR /app
COPY package.json bun.lock ./
RUN bun -e 'const f = Bun.file("package.json"); const p = await f.json(); p.version = "0.0.0"; delete p.scripts?.prepare; await Bun.write("package.json", `${JSON.stringify(p, null, 2)}\n`);'

FROM oven/bun:1-alpine AS build

WORKDIR /app

# Cache packages installation
COPY --from=manifest /app/package.json /app/bun.lock ./
RUN bun install --frozen-lockfile

# Copy source files
COPY . .

ENV NODE_ENV=production

ARG BUN_PUBLIC_CDN_URL=""
ENV BUN_PUBLIC_CDN_URL=$BUN_PUBLIC_CDN_URL
ARG BUN_PUBLIC_APP_NAME=""
ENV BUN_PUBLIC_APP_NAME=$BUN_PUBLIC_APP_NAME
ARG BUN_PUBLIC_APP_VERSION=""
ENV BUN_PUBLIC_APP_VERSION=$BUN_PUBLIC_APP_VERSION

# NOTE: the dummy DATABASE_URL Prisma needs for code generation is scoped to
# this RUN instead of being an ENV, so it is never baked into an image layer
# where a real DATABASE_URL is expected at runtime.
RUN DATABASE_URL="postgres://postgres:postgres@localhost:5432/dummy" bun prisma generate

# Build frontend assets (Tailwind CSS + React)
RUN bun run build

# Install production dependencies only
FROM oven/bun:1-alpine AS prod-deps

WORKDIR /app
COPY --from=manifest /app/package.json /app/bun.lock ./
RUN bun install --frozen-lockfile --production --ignore-scripts

FROM oven/bun:1-alpine AS release

WORKDIR /app

# NOTE: ordered from the layer that changes least to the one that changes most, so a release that
# only touches the source reuses everything above `COPY --from=build /app/dist`.
# NOTE: fazer-ai/projects#1034. The instance serves its plugin over git (/git/plugins.git): `git`
# builds the bare repo and `git-http-backend`, which Alpine ships in `git-daemon`, answers clones.
RUN apk add --no-cache git git-daemon

RUN mkdir -p /app/logs && chown -R bun:bun /app/logs

ENV NODE_ENV=production
# NOTE: the server reads the product name at runtime for transactional mail (`config.appName`,
# docs/email.md), and this stage does not inherit the build stage's ENV, so the same build arg is
# declared again here. Empty falls back to package.json, as in the build stage.
ARG BUN_PUBLIC_APP_NAME=""
ENV BUN_PUBLIC_APP_NAME=$BUN_PUBLIC_APP_NAME
# NOTE: and the version stamp, which the operator's new-version notice compares when it is a release
# number (docs/self-hosting.md, fazer-ai/projects#739), so the server says it runs what the About
# page shows. Codex r3 on #744.
ARG BUN_PUBLIC_APP_VERSION=""
ENV BUN_PUBLIC_APP_VERSION=$BUN_PUBLIC_APP_VERSION

# Copy production node_modules for Prisma runtime dependencies
COPY --from=prod-deps /app/node_modules node_modules
# NOTE: the `bun` npm package lands here as a peer of bun-plugin-tailwind even
# under --production, and with --ignore-scripts its binary is a stub that only
# knows how to say "postinstall script was not run". `bun run` puts
# node_modules/.bin first on PATH, so that stub shadowed the real runtime and
# every package script (`bun set-admin` included) died before its first line.
# Nothing in the image needs the shim: CMD calls the real binary directly.
RUN rm -f node_modules/.bin/bun
COPY --from=build /app/generated generated

# Copy Prisma schema and migrations for runtime
COPY --from=build /app/prisma prisma
COPY --from=build /app/prisma.config.ts prisma.config.ts

# Copy built frontend assets
COPY --from=build /app/dist dist

# NOTE: the backend runs INTERPRETED (`bun src/index.ts`), NOT a standalone
# binary from `bun build --compile`: the compiled build segfaults at boot on
# this stack. See docs/bun-compile-segfault.md for the repro and the toggle that
# pins the cause. That is why the TypeScript sources and tsconfig.json (for the
# `@/` path alias) ship with the image.
COPY --from=build /app/src src
COPY --from=build /app/tsconfig.json tsconfig.json

# Copy scripts for database setup
COPY --from=build /app/scripts scripts
COPY --from=build /app/package.json package.json

EXPOSE 3000

# NOTE: wget ships with the bun:alpine image (curl does not). With a HEALTHCHECK
# declared, an orchestrator that would otherwise inject its own probe uses this
# one instead.
HEALTHCHECK --interval=20s --timeout=10s --start-period=30s --retries=5 \
  CMD wget -qO- http://127.0.0.1:${PORT:-3000}/api/health || exit 1

# NOTE: default boot: apply migrations, then run the server, which handles SIGTERM with a drain and
# a graceful close (docs/self-hosting.md). Orchestrators may
# override this (docker-compose.coolify.yml does), e.g. to run the migration as
# a one-shot pre-deploy step on platforms with rolling deploys.
CMD ["sh", "-c", "bun prisma migrate deploy && exec bun src/index.ts"]
