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
COPY packages/backup/package.json ./packages/backup/
COPY packages/build/dockerfile/package.json ./packages/build/dockerfile/
COPY packages/build/image/package.json ./packages/build/image/
COPY packages/config/package.json ./packages/config/
COPY packages/contracts/package.json ./packages/contracts/
COPY packages/core/package.json ./packages/core/
COPY packages/database/package.json ./packages/database/
COPY packages/edge/caddy/package.json ./packages/edge/caddy/
COPY packages/git/cli/package.json ./packages/git/cli/
COPY packages/git/github/package.json ./packages/git/github/
COPY packages/logs/package.json ./packages/logs/
COPY packages/notify/package.json ./packages/notify/
COPY packages/permissions/package.json ./packages/permissions/
COPY packages/process/package.json ./packages/process/
COPY packages/project-config/package.json ./packages/project-config/
COPY packages/runtime/docker/package.json ./packages/runtime/docker/
COPY packages/secrets/package.json ./packages/secrets/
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

# Docker's APT signing key, checked in a throwaway stage so that no image carries gpg: the file must
# hold exactly one primary key, with the fingerprint Docker publishes, before it becomes a keyring.
FROM runtime AS docker-apt-key
ARG DOCKER_APT_KEY_FINGERPRINT=9DC858229FC7DD38854AE2D88D81803C0EBFCD88
RUN apt-get update \
    && apt-get install --yes --no-install-recommends ca-certificates gpg \
    && curl --fail --silent --show-error --location https://download.docker.com/linux/debian/gpg --output /tmp/docker.asc \
    && gpg --show-keys --with-colons /tmp/docker.asc > /tmp/docker.keys \
    && test "$(grep -c '^pub:' /tmp/docker.keys)" = 1 \
    && test "$(awk -F: '$1 == "fpr" { print $10; exit }' /tmp/docker.keys)" = "${DOCKER_APT_KEY_FINGERPRINT}" \
    && gpg --dearmor --output /docker.gpg /tmp/docker.asc

# The control plane drives the local Docker engine (LocalAgent) and acorn-agent the engine of its node
# (M2): both need the Docker CLI with the Compose and Buildx plugins to apply emitted Compose files and
# build, git to fetch sources, and openssl for the instance CA and the agent key and CSR (M2-C). The
# Docker tools come from Docker's APT repository at pinned versions (NTA-89): Debian's lag behind the
# minimum API version of current engines. The socket itself is mounted at run time. /var/lib/acorn
# holds the API worker state (ACORN_STATE_DIR in compose.production.yaml) or the agent key,
# certificates and runtime state: a named volume mounted there starts with the bun user's ownership.
FROM runtime AS docker-runtime
ARG DOCKER_CLI_VERSION=5:29.10.2-1~debian.13~trixie
ARG DOCKER_COMPOSE_VERSION=5.8.1-1~debian.13~trixie
ARG DOCKER_BUILDX_VERSION=0.39.1-1~debian.13~trixie
COPY --from=docker-apt-key /docker.gpg /etc/apt/keyrings/docker.gpg
RUN apt-get update \
    && apt-get install --yes --no-install-recommends ca-certificates git openssl \
    && . /etc/os-release \
    && echo "deb [arch=$(dpkg --print-architecture) signed-by=/etc/apt/keyrings/docker.gpg] https://download.docker.com/linux/debian ${VERSION_CODENAME} stable" \
        > /etc/apt/sources.list.d/docker.list \
    && apt-get update \
    && apt-get install --yes --no-install-recommends \
        "docker-ce-cli=${DOCKER_CLI_VERSION}" \
        "docker-compose-plugin=${DOCKER_COMPOSE_VERSION}" \
        "docker-buildx-plugin=${DOCKER_BUILDX_VERSION}" \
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
