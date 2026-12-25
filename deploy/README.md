# Docker deployment

## Images

`docker/Dockerfile` builds the production `api` and `web` targets from the repository root, for example `docker build -f docker/Dockerfile --target api .`. Both run as the unprivileged `bun` user and install dependencies with the frozen lockfile and without lifecycle scripts.

`docker/Dockerfile.dev` builds the development image used by `compose.yaml` and the devcontainer. It contains Bun, Git and curl but no source code: the repository is bind-mounted at `/workspace`.

## Local stack

Run `docker compose up --build`. PostgreSQL starts first and a one-shot `deps` service syncs the `node_modules` volumes with the lockfile. The API then runs `bun --watch` and applies pending migrations under a session advisory lock on a dedicated connection before listening; the Nuxt dev server starts after API readiness succeeds. Both reload when files change on the host.

Dependencies live in named volumes rather than in the host checkout, so host and container installs never mix. After changing dependencies, run `docker compose up deps`; to start from a clean install, remove the volumes with `docker compose down --volumes`, which also deletes the local database.

Concurrent API starts wait up to 60 seconds for the migration lock. Failed migrations roll back and prevent API startup. Compose restarts the failed API. The API database role needs schema migration privileges; use a separate deployment role in derived projects that require stricter privilege separation.

## Production

1. Publish the API and web images with the OCI workflow. Pull requests build and scan without publishing. Publication requires successful format, lint, type and build checks.
2. Start the edge once per host: `docker compose -f deploy/edge/compose.yaml up -d --wait`. It runs `acorn-caddy` and creates the `acorn-platform` network that `compose.production.yaml` joins. Its ports are bound to loopback; a public host publishes 80 and 443 through an override file (see [docs/poc.md](../docs/poc.md)).
3. Copy `deploy/production.env.example` to `deploy/production.env` and fill in both image digests, the registry, the public hostnames (`ACORN_API_HOST`, `ACORN_WEB_HOST`, `ACORN_BASE_DOMAIN`) and `DOCKER_GID`, the group that owns `/var/run/docker.sock` on the host.
4. Create the secrets under `deploy/secrets/`, readable by uid 1000 (the `bun` user of the images) and nobody else: `database_url` and `postgres_password` (the URL uses the `postgres` hostname, database `app`, user `app` and the same password, URL-encoded), `admin_token` and `secret_key` (each `openssl rand -hex 32`).

5. Deploy from the repository root:

```sh
docker compose --env-file deploy/production.env -f compose.production.yaml pull
docker compose --env-file deploy/production.env -f compose.production.yaml up -d --wait --wait-timeout 180
docker compose --env-file deploy/production.env -f compose.production.yaml ps
docker compose --env-file deploy/production.env -f compose.production.yaml logs --tail=100 api
```

The API mounts the Docker socket and drives the host's engine (M1 `LocalAgent`): it is root-equivalent access, removed in M2 when the agent takes over. `acorn-caddy` routes the API and the web app from their `caddy` labels; this Compose file publishes no host port.

Keep `deploy/production.env` and `deploy/secrets/` outside version control. Health checks report readiness; JSON API logs include a server-generated request ID also returned in `x-request-id` and error responses. Only explicit operational fields are logged, not payloads or raw exception messages.

## Updates

Replace the image digests and repeat the deployment commands. Keep migrations backward compatible so the previous API image can still use the updated schema. An application rollback means restoring the previous image digests; it does not reverse database migrations. Never remove the PostgreSQL volume during an update.

## Template updates

Template Sync merges the selected shared files using a three-way merge. Application code and workflows are excluded. Review workflow changes from the source template manually; the generated project owns its CI permissions and delivery configuration. After a dependency sync, regenerate `bun.lock` with `bun install` and commit it with the manifests.
