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

# The Compose and Buildx plugins, rebuilt from their release tags with a current Go toolchain and
# dependencies raised above what upstream requires, to clear fixed HIGH vulnerabilities that the image
# scan rejects (lot J9): Docker's packages of the same versions embed Go 1.27.4, golang.org/x/net
# v0.60.0 (Compose) or v0.62.0 (Buildx) and github.com/moby/go-archive v0.2.0 (Buildx). Each tag is
# checked against its commit. The version flags match the official builds, so `docker compose version`
# and `docker buildx version` report the release. Drop an override once the upstream release requires
# that version itself (its go.mod, and its Dockerfile's GO_VERSION for Go), and go back to the
# docker-compose-plugin or docker-buildx-plugin package once nothing is left to override.
FROM golang:1.27.5-trixie@sha256:9e90ede802d84ae4c908cea5ebd9751386bd5c925d94e51c45b38844341e4e50 AS docker-plugin-base
ENV CGO_ENABLED=0
# golang.org/x/net: v0.64.0 for both plugins (Compose v5.8.1 requires v0.60.0, Buildx v0.39.1 v0.62.0).
ARG GOLANG_X_NET_VERSION=v0.64.0
WORKDIR /src

FROM docker-plugin-base AS docker-compose-build
ARG DOCKER_COMPOSE_VERSION=v5.8.1
ARG DOCKER_COMPOSE_COMMIT=60046ef6022f64924562cb01806aaee0353ea5a1
RUN --mount=type=cache,target=/go/pkg/mod \
    --mount=type=cache,target=/root/.cache/go-build \
    git clone --quiet --depth 1 --branch "${DOCKER_COMPOSE_VERSION}" https://github.com/docker/compose.git . \
    && test "$(git rev-parse HEAD)" = "${DOCKER_COMPOSE_COMMIT}" \
    && go get "golang.org/x/net@${GOLANG_X_NET_VERSION}" \
    && go build -trimpath \
        -ldflags "-w -X github.com/docker/compose/v5/internal.Version=${DOCKER_COMPOSE_VERSION}" \
        -o /out/docker-compose ./cmd

FROM docker-plugin-base AS docker-buildx-build
ARG DOCKER_BUILDX_VERSION=v0.39.1
ARG DOCKER_BUILDX_COMMIT=334b63fe2bb0f0e89a8fd067704a0d113f57ec25
# github.com/moby/go-archive: v0.3.3 (Buildx v0.39.1 requires v0.2.0, fixed in v0.3.0).
ARG MOBY_GO_ARCHIVE_VERSION=v0.3.3
# Buildx vendors its dependencies: the vendor directory follows go.mod after the upgrade.
RUN --mount=type=cache,target=/go/pkg/mod \
    --mount=type=cache,target=/root/.cache/go-build \
    git clone --quiet --depth 1 --branch "${DOCKER_BUILDX_VERSION}" https://github.com/docker/buildx.git . \
    && test "$(git rev-parse HEAD)" = "${DOCKER_BUILDX_COMMIT}" \
    && go get "golang.org/x/net@${GOLANG_X_NET_VERSION}" "github.com/moby/go-archive@${MOBY_GO_ARCHIVE_VERSION}" \
    && go mod vendor \
    && go build -trimpath \
        -ldflags "-s -w -X github.com/docker/buildx/version.Version=${DOCKER_BUILDX_VERSION} -X github.com/docker/buildx/version.Revision=${DOCKER_BUILDX_COMMIT} -X github.com/docker/buildx/version.Package=github.com/docker/buildx" \
        -o /out/docker-buildx ./cmd/buildx

# The control plane drives the local Docker engine (LocalAgent) and acorn-agent the engine of its node
# (M2): both need the Docker CLI with the Compose and Buildx plugins to apply emitted Compose files and
# build, git to fetch sources, and openssl for the instance CA and the agent key and CSR (M2-C). The
# Docker CLI comes from Docker's APT repository at a pinned version (NTA-89): Debian's lags behind the
# minimum API version of current engines. The plugins are the builds above (lot J9). The socket itself
# is mounted at run time. /var/lib/acorn holds the API worker state (ACORN_STATE_DIR in
# compose.production.yaml) or the agent key, certificates and runtime state: a named volume mounted
# there starts with the bun user's ownership.
FROM runtime AS docker-runtime
ARG DOCKER_CLI_VERSION=5:29.10.2-1~debian.13~trixie
COPY --from=docker-apt-key /docker.gpg /etc/apt/keyrings/docker.gpg
RUN apt-get update \
    && apt-get install --yes --no-install-recommends ca-certificates git openssl \
    && . /etc/os-release \
    && echo "deb [arch=$(dpkg --print-architecture) signed-by=/etc/apt/keyrings/docker.gpg] https://download.docker.com/linux/debian ${VERSION_CODENAME} stable" \
        > /etc/apt/sources.list.d/docker.list \
    && apt-get update \
    && apt-get install --yes --no-install-recommends "docker-ce-cli=${DOCKER_CLI_VERSION}" \
    && rm -rf /var/lib/apt/lists/* \
    && mkdir -p /var/lib/acorn \
    && chown bun:bun /var/lib/acorn
COPY --from=docker-compose-build /out/docker-compose /usr/libexec/docker/cli-plugins/docker-compose
COPY --from=docker-buildx-build /out/docker-buildx /usr/libexec/docker/cli-plugins/docker-buildx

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
