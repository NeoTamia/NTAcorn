# Production images. Build from the repository root: docker build -f docker/Dockerfile --target api .
FROM oven/bun:1.5.0-slim@sha256:87bb0c95059d336a4f0eeb75385e4035a6027e7323ac0d91587c2fa83e44123d AS workspace
WORKDIR /app
COPY package.json bun.lock bunfig.toml ./
COPY apps/api/package.json ./apps/api/
COPY apps/cli/package.json ./apps/cli/
COPY apps/web/package.json ./apps/web/
COPY packages/api-client/package.json ./packages/api-client/
COPY packages/build/dockerfile/package.json ./packages/build/dockerfile/
COPY packages/build/image/package.json ./packages/build/image/
COPY packages/config/package.json ./packages/config/
COPY packages/contracts/package.json ./packages/contracts/
COPY packages/core/package.json ./packages/core/
COPY packages/database/package.json ./packages/database/
COPY packages/edge/caddy/package.json ./packages/edge/caddy/
COPY packages/git/cli/package.json ./packages/git/cli/
COPY packages/process/package.json ./packages/process/
COPY packages/project-config/package.json ./packages/project-config/
COPY packages/runtime/docker/package.json ./packages/runtime/docker/
COPY packages/test-utils/package.json ./packages/test-utils/
RUN bun install --frozen-lockfile --ignore-scripts
COPY . .
RUN bun --filter @neotamia/ntacorn-contracts build

FROM oven/bun:1.5.0-slim@sha256:87bb0c95059d336a4f0eeb75385e4035a6027e7323ac0d91587c2fa83e44123d AS runtime
WORKDIR /app
ENV NODE_ENV=production
RUN apt-get update \
    && apt-get upgrade --yes \
    && apt-get install --yes --no-install-recommends curl \
    && rm -rf /var/lib/apt/lists/*

FROM workspace AS api-build
RUN bun --filter @neotamia/ntacorn-api build

# The control plane drives the local Docker engine in M1 (LocalAgent): it needs the Docker CLI with
# the Compose plugin to apply emitted Compose files, and git to fetch sources. The socket itself is
# mounted at run time. The agent of M2 will take over this role.
FROM runtime AS api-runtime
RUN apt-get update \
    && apt-get install --yes --no-install-recommends ca-certificates docker-buildx docker-cli docker-compose git \
    && rm -rf /var/lib/apt/lists/*

FROM api-runtime AS api
# Worker state (ACORN_STATE_DIR in compose.production.yaml): a named volume mounted here starts with
# this ownership, so the bun user can write to it.
RUN mkdir -p /var/lib/acorn && chown bun:bun /var/lib/acorn
COPY --from=api-build --chown=bun:bun /app/apps/api/dist ./dist
COPY --from=api-build --chown=bun:bun /app/packages/database/migrations ./migrations
USER bun
EXPOSE 8080
CMD ["bun", "dist/index.js"]

FROM workspace AS web-build
WORKDIR /app/apps/web
RUN bun --bun run build

FROM runtime AS web
COPY --from=web-build --chown=bun:bun /app/apps/web/.output ./.output
USER bun
EXPOSE 3000
CMD ["bun", ".output/server/index.mjs"]
