# Docker deployment

## Images

`docker/Dockerfile` builds the production `api` and `web` targets from the repository root, for example `docker build -f docker/Dockerfile --target api .`. Both run as the unprivileged `bun` user and install dependencies with the frozen lockfile and without lifecycle scripts.

`docker/Dockerfile.dev` builds the development image used by `compose.yaml` and the devcontainer. It contains Bun, Git and curl but no source code: the repository is bind-mounted at `/workspace`.

## Local stack

Run `docker compose up --build`. PostgreSQL starts first and a one-shot `deps` service syncs the `node_modules` volumes with the lockfile. The API then runs `bun --watch` and applies pending migrations under a session advisory lock on a dedicated connection before listening; the Nuxt dev server starts after API readiness succeeds. Both reload when files change on the host.

Dependencies live in named volumes rather than in the host checkout, so host and container installs never mix. After changing dependencies, run `docker compose up deps`; to start from a clean install, remove the volumes with `docker compose down --volumes`, which also deletes the local database.

Concurrent API starts wait up to 60 seconds for the migration lock. Failed migrations roll back and prevent API startup. Compose restarts the failed API. The API database role needs schema migration privileges; use a separate deployment role in derived projects that require stricter privilege separation.

## Production

Install, upgrade and uninstall a production instance with `install.sh`: see [docs/install.md](../docs/install.md).
It writes the secrets under `/opt/acorn/secrets` (mode 0600, uid 1000), the production `.env`, and runs
`compose.production.yaml`, which now holds the whole instance (API, web, PostgreSQL, Redis and
`acorn-caddy`, which creates the `acorn-platform` network). Do not start `deploy/edge/compose.yaml` on the
same host: both run a container named `acorn-caddy`. Images are pinned by `ACORN_*_IMAGE` (`latest` is
refused); publishing them needs the owner's approval.

The API mounts the Docker socket and drives the host's engine through the `LocalAgent`: it is
root-equivalent access. `acorn-caddy` does not: it reads containers, networks and events through
`acorn-docker-proxy`, a read-only proxy of the socket that answers it alone (lot J7, see
[docs/install.md](../docs/install.md)). Remote nodes run `acorn-agent` over mutual TLS instead (see
[docs/multi-node.md](../docs/multi-node.md)).

Health checks report readiness; JSON API logs include a server-generated request ID also returned in
`x-request-id` and error responses. Only explicit operational fields are logged, not payloads or raw
exception messages.

## Updates

Run `install.sh upgrade --version <tag>`: it pulls the new images, dumps PostgreSQL to `backups/`, then restarts; the API applies migrations before serving. Keep migrations backward compatible so the previous API image can still use the updated schema. An application rollback means restoring the previous image digests; it does not reverse database migrations. Never remove the PostgreSQL volume during an update.

## Template updates

Template Sync merges the selected shared files using a three-way merge. Application code and workflows are excluded. Review workflow changes from the source template manually; the generated project owns its CI permissions and delivery configuration. After a dependency sync, regenerate `bun.lock` with `bun install` and commit it with the manifests.
