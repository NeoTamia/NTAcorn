# Production images. Build from the repository root: docker build -f docker/Dockerfile --target api .
FROM oven/bun:1.5.0-slim@sha256:87bb0c95059d336a4f0eeb75385e4035a6027e7323ac0d91587c2fa83e44123d AS workspace
WORKDIR /app
COPY package.json bun.lock bunfig.toml ./
COPY apps/agent/package.json ./apps/agent/
COPY apps/api/package.json ./apps/api/
COPY apps/cli/package.json ./apps/cli/
COPY apps/web/package.json ./apps/web/
COPY packages/agent-client/package.json ./packages/agent-client/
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
COPY packages/transport/mtls/package.json ./packages/transport/mtls/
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

# The agent client types its calls with the agent's built declarations (dist/index.d.ts).
FROM workspace AS api-build
RUN bun --filter @neotamia/ntacorn-agent build \
    && bun --filter @neotamia/ntacorn-api build

# The control plane drives the local Docker engine (LocalAgent) and acorn-agent the engine of its node
# (M2): both need the Docker CLI with the Compose and Buildx plugins to apply emitted Compose files and
# build, git to fetch sources, and openssl for the instance CA and the agent key and CSR (M2-C). The
# socket itself is mounted at run time. /var/lib/acorn holds the API worker state (ACORN_STATE_DIR in
# compose.production.yaml) or the agent key, certificates and runtime state: a named volume mounted
# there starts with the bun user's ownership.
FROM runtime AS docker-runtime
RUN apt-get update \
    && apt-get install --yes --no-install-recommends ca-certificates docker-buildx docker-cli docker-compose git openssl \
    && rm -rf /var/lib/apt/lists/* \
    && mkdir -p /var/lib/acorn \
    && chown bun:bun /var/lib/acorn

FROM docker-runtime AS api
COPY --from=api-build --chown=bun:bun /app/apps/api/dist ./dist
COPY --from=api-build --chown=bun:bun /app/packages/database/migrations ./migrations
USER bun
EXPOSE 8080
CMD ["bun", "dist/index.js"]

FROM workspace AS agent-build
RUN bun --filter @neotamia/ntacorn-agent build

FROM docker-runtime AS agent
COPY --from=agent-build --chown=bun:bun /app/apps/agent/dist ./dist
USER bun
EXPOSE 7443
CMD ["bun", "dist/index.js"]

FROM workspace AS web-build
WORKDIR /app/apps/web
RUN bun --bun run build

FROM runtime AS web
COPY --from=web-build --chown=bun:bun /app/apps/web/.output ./.output
USER bun
EXPOSE 3000
CMD ["bun", ".output/server/index.mjs"]
