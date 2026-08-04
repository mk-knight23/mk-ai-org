# syntax=docker/dockerfile:1
# =============================================================================
# task-service — first-party image. Owner: Team B (B2).
# NEVER BUILT: Docker is not installed on the authoring machine. This file has
# not been through `docker build`. It is pinned and reviewable, not verified.
# =============================================================================
# Base image provenance: node:24.19.0-alpine3.24 resolved 2026-08-04 against
# registry-1.docker.io -> HTTP 200, digest
# sha256:d32cdf619f63fe0471182d08996dd516c6275bb5fd31ae06e55a570bd9e1ad43.
# Node 24 chosen because root package.json declares engines.node ">=24.0.0".
# Alpine base keeps the image small AND gives us busybox wget for the compose
# healthcheck without installing curl.
# =============================================================================

FROM node:24.19.0-alpine3.24@sha256:d32cdf619f63fe0471182d08996dd516c6275bb5fd31ae06e55a570bd9e1ad43 AS deps

WORKDIR /app
ENV PNPM_HOME=/pnpm
ENV PATH="/pnpm:$PATH"

# pnpm 11.x matches the control machine (pnpm 11.12.0). Pinned so a CI runner
# cannot silently resolve a different lockfile format.
RUN corepack enable && corepack prepare pnpm@11.12.0 --activate

# Lockfile-only layer so dependency installs cache independently of source.
COPY package.json pnpm-lock.yaml* pnpm-workspace.yaml* ./
COPY packages/ ./packages/

# --frozen-lockfile: refuse to run if the lockfile does not match package.json.
# Fails loudly rather than resolving something nobody reviewed.
RUN pnpm install --frozen-lockfile --prod

# -----------------------------------------------------------------------------
FROM node:24.19.0-alpine3.24@sha256:d32cdf619f63fe0471182d08996dd516c6275bb5fd31ae06e55a570bd9e1ad43 AS runtime

# tini reaps zombies and forwards SIGTERM so `docker compose stop` is a clean
# shutdown rather than a 30s timeout followed by SIGKILL.
RUN apk add --no-cache tini

WORKDIR /app
ENV NODE_ENV=production
ENV PORT=8080

COPY --from=deps /app/node_modules ./node_modules
COPY --from=deps /app/packages ./packages
COPY package.json ./

# The compose service sets read_only: true, so every writable path must be an
# explicit tmpfs or volume. This directory is a volume mount point.
RUN mkdir -p /var/lib/mk/events && chown -R node:node /var/lib/mk

# Never root. The base image ships an unprivileged `node` user (uid 1000).
USER node

EXPOSE 8080

ENTRYPOINT ["/sbin/tini", "--"]

# Entrypoint confirmed. `packages/task-service/server.ts` exists, was booted as a real OS
# process on port 8080 with this env shape, served /healthz and an authenticated POST /tasks,
# and exited 0 on SIGTERM under tini. It has never run *inside a container* — that is the
# first genuine deploy test. Closes blocker B-15.
CMD ["node", "--experimental-strip-types", "packages/task-service/server.ts"]
