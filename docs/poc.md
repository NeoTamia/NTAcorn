# M1 acceptance: POC Edge + Docker

Milestone M1 of the start-up spec (section 1.2): on a single Docker host, NTAcorn deploys a project
behind Caddy, from an image or from a Git repository with a Dockerfile, driven by the API and the
`acorn` CLI. M1 is local only (owner decision Q5): `*.localhost` hostnames and Caddy's internal CA.
The real ACME test on a public host comes after M1 (see [Public host](#public-host-after-m1)).

## Running the acceptance

```bash
bun install --frozen-lockfile
bun run test:acceptance                      # the nine criteria, about 4 minutes
bun run test:acceptance --skip-checks        # criteria 1 to 8 only, about 2 minutes
bun run test:acceptance --report report.md   # also writes the verdicts and their evidence
bun run test:acceptance --keep               # leaves everything in place to inspect it
```

Prerequisites: Docker with the Compose and Buildx plugins, Git, curl, and free loopback ports
55470 (PostgreSQL), 56390 (Redis), 18495 (API), 18481 and 18444 (acorn-caddy). Each one can be moved
with `POC_POSTGRES_PORT`, `POC_REDIS_PORT`, `POC_API_PORT`, `ACORN_EDGE_HTTP_PORT` and
`ACORN_EDGE_HTTPS_PORT`. Nothing reads `.env` or `~/.acorn`.

To run next to another run, or next to a development edge, on the same Docker daemon, also move
the Compose projects and the edge container: `POC_COMPOSE_PROJECT` (default `ntacorn-poc`),
`POC_EDGE_COMPOSE_PROJECT` (default `ntacorn-edge`, used only when the run starts the edge),
`ACORN_EDGE_CONTAINER` (default `acorn-caddy`), `ACORN_PLATFORM_NETWORK` (default `acorn-platform`,
the network of `deploy/edge/compose.yaml`) and `ACORN_CADDY_IMAGE` (default `acorn-caddy:local`, the
tag the run builds the edge under). `DOCKER_GID` defaults to the group of `/var/run/docker.sock`:
`deploy/edge/compose.yaml` runs the edge's read-only Docker proxy in it (lot J7). For instance, lot J
ran:

```bash
POC_COMPOSE_PROJECT=ntacorn-lotj-poc POC_EDGE_COMPOSE_PROJECT=ntacorn-lotj-edge \
ACORN_EDGE_CONTAINER=acorn-caddy-lotj ACORN_EDGE_HTTP_PORT=18501 ACORN_EDGE_HTTPS_PORT=18502 \
POC_POSTGRES_PORT=55481 POC_REDIS_PORT=56401 POC_API_PORT=18500 bun run test:acceptance
```

[`tests/poc/acceptance.ts`](../tests/poc/acceptance.ts) then:

1. compiles the CLI (`bun build --compile`) and runs it with its own `HOME`;
2. starts PostgreSQL and Redis in the Compose project `ntacorn-poc` ([`tests/poc/compose.yaml`](../tests/poc/compose.yaml)), or `POC_COMPOSE_PROJECT`;
3. starts `acorn-caddy` from [`deploy/edge/compose.yaml`](../deploy/edge/compose.yaml), or reuses a running one;
4. starts the API on the host (`bun apps/api/src/index.ts`) with a fresh administrator token, a fresh
   secret key and `ACORN_GIT_ALLOW_FILE_URLS=true`, so that it clones the
   [sample app](../tests/fixtures/sample-app) from a local `file://` repository;
5. replays the criteria below through the CLI only. Docker, curl and git only observe the result;
6. removes what it created: every object labelled with the run's instance id (containers, networks,
   volumes, built images), the `ntacorn-poc` project and its volumes, `acorn-caddy` and its volumes
   when the run started it, and its temporary directory.

HTTPS is checked with curl against the root certificate of Caddy's internal CA, copied out of
`acorn-caddy` (`--cacert`, never `--insecure`), with `--resolve` to the loopback edge port.

The CI job `M1 acceptance` (`.github/workflows/ci.yaml`) runs it with `--skip-checks` and uploads
the report; the `quality` and `integration` jobs are criterion 9.

## The criteria and how they are verified

| #   | Criterion (spec 1.2)                                                              | What the script does and checks                                                                                                                                                                                                                                  |
| --- | --------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | `acorn-caddy` runs; the API runs on the same host with the Docker socket          | `acorn-caddy` is running, healthy and on `acorn-platform` (`ACORN_PLATFORM_NETWORK`); the API answers `/ready`; `acorn login` accepts the token                                                                                                                  |
| 2   | Project `shop`, resource `web` from `traefik/whoami` on port 80, deploy           | `acorn project create shop` (lists `production`), `acorn resource create web --image traefik/whoami:v1.11 --port 80`, `acorn deploy web --wait` ends `active`                                                                                                    |
| 3   | Platform hostname and a custom domain over HTTPS, Caddy not restarted             | `https://web-production-shop.ntacorn.localhost` answers 200; `acorn domain add web www.shop.localhost`, redeploy, `https://www.shop.localhost` answers 200; `acorn-caddy` keeps its start time and restart count                                                 |
| 4   | Resource `api` from a Git repository with a Dockerfile passes its health check    | `acorn resource create api --git file://… --port 3000`; the deployment builds `acorn.local/<resource>:<deployment>`, `acorn config api` shows the `http /health` check from `paas.yaml`, and the app answers over HTTPS with its own deployment id               |
| 5   | Environments isolated in scope `environment`, joined in scope `project`           | `api` in `staging` cannot resolve `web.production` nor reach its IP; `acorn project update --network-scope project`, pending change reported, the three resources redeployed; then `web.production` answers 200, only `acorn-p-<project>` is left, edge attached |
| 6   | Redeploy gives revision 2 (1 `superseded`); rollback gives 3 on the artifact of 1 | On `api`: revision 2 builds a new image and supersedes 1; `acorn rollback <revision 1> --wait` gives revision 3 with `rollbackOf` = 1, the same image and digest, and the container runs the image of revision 1                                                 |
| 7   | A variable changed during a deployment does not alter it; pending change shown    | `GREETING=before` deployed; a new deployment of `web` is queued and, once `starting`, `GREETING=after` is set; that revision runs `GREETING=before`, `acorn config web` reports `pendingChanges`, and the next revision picks `after`                            |
| 8   | Deleting a resource detaches Caddy, removes the empty network, keeps `retain`     | Project `files`, resource `box` with volumes `keep:/data:retain` and `scratch:/cache:delete`; `acorn resource delete box`; its network disappears, the edge leaves it, only the `keep` volume remains                                                            |
| 9   | `bun run check` and the integration tests pass                                    | `bun run check`, then `bun run test:integration` against the run's PostgreSQL (`app_test`) and Redis (database 15)                                                                                                                                               |

## Running the production Compose file locally

`compose.production.yaml` runs the API image with PostgreSQL and Redis behind `acorn-caddy`, the
API reaching Docker through the socket. It needs published image digests; to try it with a local
image, use an override file and another Compose project, as was done for lot I:

```bash
docker build -f docker/Dockerfile --target api -t ntacorn-api:local .
docker compose -f deploy/edge/compose.yaml up -d --wait
# override.yaml: services.api.image = ntacorn-api:local, services.web.profiles = ["disabled"], and
# the four secrets pointed at files outside the repository (readable by uid 1000).
docker compose -p ntacorn-try --env-file <env> -f compose.production.yaml -f override.yaml up -d --wait
```

With `ACORN_API_HOST=acorn-api.ntacorn.localhost`, the CLI then logs in through the edge:
`NODE_EXTRA_CA_CERTS=<caddy root.crt> acorn login --url https://acorn-api.ntacorn.localhost:18444 --token-file <admin_token>`.
That path was checked for lot I: the API container (user `bun` in the socket's group) applied a
whoami deployment and ran `docker build` with Buildx. Remove it with `docker compose -p ntacorn-try
... down --volumes`, after removing the objects labelled with its instance id.

## Public host (after M1)

The real ACME run is manual and postponed with the choice of the production domains (Q5). On the
acceptance host:

1. Point a wildcard DNS record `*.<base domain>` and the API and web hostnames at the host.
2. Publish 80 and 443 for `acorn-caddy` with an override of `deploy/edge/compose.yaml` (the file
   itself binds loopback ports only), and give it the Cloudflare token file if `wildcard_dns01` is
   used (`deploy/edge/compose.cloudflare.yaml`).
3. Fill `deploy/production.env` and `deploy/secrets/` (see [deploy/README.md](../deploy/README.md)),
   then `docker compose --env-file deploy/production.env -f compose.production.yaml up -d --wait`.
4. Replay criteria 2 to 8 with the CLI against `https://<api host>`, using real hostnames instead of
   `*.localhost`, and check the certificates: `curl -v https://<host>` must show a Let's Encrypt
   issuer, and `acorn domain list` the domains.
5. Since M5, also check a manual certificate: attach a domain with `--tls manual`, upload its
   certificate (`acorn domain certificate <resource> <host> --cert ... --key ...`), redeploy, and
   `curl -v https://<host>` must show the uploaded issuer. Upload a renewed one: it is served without
   a deployment, and `acorn-caddy` keeps its start time.

The acceptance script does not cover this run: it relies on `ACORN_GIT_ALLOW_FILE_URLS`, which a
production API must never set.
