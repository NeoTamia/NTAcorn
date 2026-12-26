# M5 acceptance: production

Milestone M5 (spec M5, kept outside the repository) makes NTAcorn ready for production: secret
providers with secrets frozen per revision, file logs of the last revisions and their forwarding,
edge statistics, Apprise and Pushover notifications, backups and preview seeds, manual TLS
certificates and their expiry alerts. Its acceptance (lot AF, spec M5 3.3 and 3.5) replays the
criteria of the five epics (NTA-69, NTA-70, NTA-71, NTA-67 and the rest of NTA-77) on an instance
that `install.sh` installs on a throwaway Docker host, as the M4 acceptance does, then the M1 to M4
acceptances.

## Running the acceptance

```bash
bun install --frozen-lockfile
bunx playwright install chromium
bun run test:acceptance:m5                                # the eight criteria, criterion 8 included
bun run test:acceptance:m5 --skip-checks                  # criteria 1 to 7, as in CI
bun run test:acceptance:m5 --report report.md             # also writes the verdicts and their evidence
bun run test:acceptance:m5 --artifacts <dir>              # keeps the screenshots and reports there
bun run test:acceptance:m5 --only 1,4                     # only some criteria (8 only with --only 8)
bun run test:acceptance:m5 --keep                         # leaves the Docker host in place to inspect it
```

How long it takes, on a workstation with the BuildKit cache warm: criteria 1 to 7 about 10 minutes
(builds and install 2 to 5 minutes, then 68 s, 258 s for the eleven revisions of criterion 2, 32 s,
21 s, 17 s, 35 s and 21 s); criterion 8 about 17 minutes (M1 in full 496 s, M2 121 s, M3 148 s,
M4 254 s with its images already built, more on a cold cache); 27.5 minutes for the whole run.

Prerequisites: Docker with the Compose and Buildx plugins and the right to run a privileged
container, Git, openssl, curl, Chromium for Playwright, and these free loopback ports, each movable
with its variable:

| Port  | Variable             | Use                                                               |
| ----- | -------------------- | ----------------------------------------------------------------- |
| 18760 | `M5_EDGE_HTTP_PORT`  | Edge of the installed instance, HTTP                              |
| 18761 | `M5_EDGE_HTTPS_PORT` | Same, HTTPS: the web app, the API, the deployed apps              |
| 18762 | `M5_VAULT_PORT`      | Vault in dev mode (`startVault` of `test-utils`), a container     |
| 18763 | `M5_INFISICAL_PORT`  | Fake Infisical (Universal Auth, `v3/secrets/raw`)                 |
| 18764 | `M5_LOKI_PORT`       | Fake Loki (push API)                                              |
| 18765 | `M5_APPRISE_PORT`    | Fake Apprise (apprise-api)                                        |
| 18766 | `M5_PUSHOVER_PORT`   | Fake Pushover                                                     |
| 18767 | `M5_S3_PORT`         | S3 test server (`startMinio` of `test-utils`, Adobe S3Mock)       |
| 18768 | `M5_GITHUB_PORT`     | Fake GitHub (REST API and web pages), through its rewriting proxy |
| 18769 | `M5_OTLP_PORT`       | Fake OTLP/HTTP collector, the second log forwarder                |

Nothing reads `.env` or `~/.acorn`. The run uses the Compose project `ntacorn-m5`
(`M5_COMPOSE_PROJECT`) and builds the images `ntacorn-m5.local/ntacorn-{api,web,caddy}:m5` and
`ntacorn-m5.local/m5-app:m5` from the checkout (`M5_SKIP_BUILD=1` reuses them). Vault and the S3
server are containers of the machine's engine on its default bridge, named `ntacorn-m5-vault-*` and
`ntacorn-m5-s3-*`; everything else lives inside the Docker-in-Docker host, whose anonymous volume
`down --volumes` removes. The run creates one network on the machine's engine (`ntacorn-m5_default`)
and removes it at the end.

### Why the installed instance

The spec runs this acceptance on the M4 installation, and it is the more faithful base: M5 changed
what `install.sh` sets up (the secrets tmpfs `/run/acorn/secrets` shared by the API and the Docker
engine, the edge's JSON access log on stdout and its log bounds, the manual certificate volume,
`ACORN_LOG_FORWARD_FILE`), which the API harness of the M1 to M3 acceptances would never exercise.
It is also the more reliable one on a shared workstation: every network, container and volume the
instance creates for its resources (eleven revisions, previews, databases, backup sidecars) lives in
the Docker-in-Docker host, not on the machine's engine, whose address pools are nearly spent. The
criteria drive NTAcorn through its compiled CLI (`acorn login` with the owner's personal API token),
as the M1 to M3 acceptances do, read it back through its API, and use the UI where a criterion shows
something (the domain statistics).

### Layout

```text
machine loopback                       ntacorn-m5 network                  host (docker:dind)
CLI, curl, browser --https-->  127.0.0.1:18760/18761 ---------------->  install.sh in /opt/acorn:
                                                                          acorn-caddy, api, web,
Vault, S3 server, fakes   <--  relays on <gateway>:18762-18769 <------   postgres, redis
127.0.0.1:18762-18769                                                    (api: *.m5.test names)
```

[`tests/m5/run.ts`](../tests/m5/run.ts):

1. builds the four images and starts the host of [`tests/m5/compose.yaml`](../tests/m5/compose.yaml),
   then loads the images into it;
2. starts Vault, the S3 server and the fakes ([`tests/m5/services.ts`](../tests/m5/services.ts)),
   each relayed on the Compose network's gateway at its port
   ([`tests/m5/relay.ts`](../tests/m5/relay.ts));
3. runs `install.sh --yes` in the host (`ACORN_URL=https://acorn.m5.localhost:18761`, images from the
   run's registry), keeps the bootstrap token it prints, and applies the test overlay
   [`tests/m5/instance.override.yaml`](../tests/m5/instance.override.yaml);
4. creates the owner with the bootstrap token (`POST /bootstrap`, what the bootstrap page posts),
   signs it in on the login page in Chromium, creates its personal API token, and runs
   `acorn login --url https://api.acorn.m5.localhost:18761 --token-file <token>`;
5. runs criteria 1 to 7 ([`tests/m5/criteria.ts`](../tests/m5/criteria.ts)) in order, in the project
   `m5`, then removes the host, the containers and the images, then runs criterion 8
   ([`tests/m5/non-regression.ts`](../tests/m5/non-regression.ts)).

The application the criteria deploy is [`tests/m5/app`](../tests/m5/app/server.ts), an image
resource: it reports the SHA-256 of its secret files and variables (never a value), prints its
secrets in clear on stdout at start (what NTAcorn must mask), writes a tick line every second,
crashes on demand, and reports the digest of a volume and the rows of a database table counted
before it starts listening.

### What only the test adds

- **The overlay** gives the API host entries for the outside services (`vault.m5.test`,
  `infisical.m5.test`, `loki.m5.test`, `otlp.m5.test`, `apprise.m5.test`, `pushover.m5.test`,
  `s3.m5.test`, `github.m5.test`, all on the gateway), the log forwarders of the local server
  (`ACORN_LOG_FORWARD_FILE`: the fake Loki and the fake OTLP collector), and the fake GitHub
  (`ACORN_GITHUB_API_URL`, `file://` clones as in M4). Bun maps every `*.localhost` name to the
  loopback in a container, hence the `*.m5.test` names.
- **The relays.** Docker publishes Vault and the S3 server on 127.0.0.1 only, and the fakes bind
  127.0.0.1: a TCP relay per service listens on the gateway at the same port. The fake GitHub
  announces its own origin, so it goes through the rewriting proxy of the M4 acceptance instead.
- **TLS.** The instance's edge serves certificates of Caddy's internal CA for `*.localhost`: the
  run fetches that root from `acorn-caddy` and the CLI trusts it through `NODE_EXTRA_CA_CERTS`;
  curl checks the apps against it (`--cacert`, never `--insecure`). Criterion 7 checks its domain
  against the test CA it made instead.
- **Images.** An image resource is always pulled, so the run pushes the app to a registry in the host
  (`registry:3.0.0` on `localhost:5000`). It also pulls in the host, up to four times each, the public
  images the run needs (PostgreSQL and Redis of the instance, the registry, lot AD's busybox, a
  postgres 18 database, the app's base image) before `install.sh`, so that a connection reset by
  Docker Hub fails nothing.
- **The expiry job.** The daily certificate job runs when the API starts, then every day: criterion
  7 restarts the API (`docker compose restart api` in the host) instead of waiting a day.

## The criteria and how they are verified

| #   | Criterion (spec M5 3.5)                                                                                                         | What the run does and checks                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| --- | ------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | A Vault and an Infisical secret injected as a file; rotation taken at the redeploy, not at restart nor rollback; no value shown | Vault (dev mode) with AppRole on `secret/m5/app` and the fake Infisical (machine identity), added with `acorn secret-provider add`, tested and bound to the project. Resource `secrets`: each secret as a file (`--mount`, mode 0400) and as a variable. The app's SHA-256 of each value match revision 1; both providers rotate; `acorn resource restart` (same revision, new container start) keeps the old values; `acorn deploy` takes the new ones; `acorn rollback` to revision 1 gives the old ones back. `GET /deployments/:id/secrets` shows the provider versions 1, 2, then 1. The app prints its secrets in clear (its own `docker logs`), while `acorn logs` shows `[redacted]`; no value is in any CLI output or API answer of the run, the API's own log, the node's file logs, nor what the fake Loki and OTLP collector received |
| 2   | Logs of revision N-3 after 4 redeployments; the oldest purged after 11 revisions; secret lines masked                           | Resource `journal` with a builtin secret it prints at start and a tick line every second. After 5 revisions, `acorn logs journal --revision N-3 --stream runtime` shows revision 2's own start line and its secret line masked, no line of the latest revision. After 11 revisions the node keeps 10 deployment directories under `/var/lib/acorn/logs/<resource>`, revision 1's is gone, `acorn logs --revision 1 --stream runtime` fails and the API answers 404, for its build stream too; revision 2 still reads                                                                                                                                                                                                                                                                                                                              |
| 3   | The fake Loki receives the runtime logs in batches; the hourly statistics of a domain are shown                                 | 60 requests through the edge to `journal` in 3 waves of 20: the fake Loki receives a batch of at least 10 of the app's lines, with the `project_id`, `environment_id`, `resource_id`, `revision`, `stream` labels; the masked secret line is forwarded masked; the fake OTLP collector receives the same lines. `GET /domains/:id/stats` then counts the requests of the hour, and the stats page `/domains/:id` shows them (`criterion-3-stats.png`)                                                                                                                                                                                                                                                                                                                                                                                             |
| 4   | A failed deployment notifies the fake Apprise and the fake Pushover; a burst of 5 identical failures gives one per channel      | Channels with `acorn notify channel add` (apprise-api key `acorn`, Pushover token and user from files), project rules `deployment.failed`. Resource `broken` exits at start: 5 deployments in a row fail with the same code; each fake received exactly one "Deployment failed" message, 15 s after the first arrived; `acorn notify channel list` shows the last sends                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| 5   | A volume as a tar to the S3 server; its restore into a new volume is identical (checksum); retention applies                    | Resource `files` with a retained volume `data` the app fills with three files. S3 destination (S3Mock) and two policies through the API: plain with retention count 2, encrypted with count 1. `acorn backup run --wait` three times on the plain one: the bucket keeps the last 2 objects, the first is deleted; the latest object is a tar of the three files (`tar -tvf`). The encrypted run's object starts with `ACBK`; `acorn backup restore <run> --volume restored` creates a new volume whose `sha256sum` of every file equals the original's                                                                                                                                                                                                                                                                                            |
| 6   | A preview's PostgreSQL database seeded from production (`prod-snapshot`) before the app starts; closing the PR removes it       | Project `seeded`: GitHub App through the manifest flow and installed (fake GitHub), the app pushed to `main`, a postgres 18 database `db` (API) with a table of 3 rows written with psql, an app `web` from the repository, linked and bound to `db`. Preview policy on (`--ignore-ci`) and seed policy `prod-snapshot` (API). PR 1 opened: `pr-1` gets its own `db` and `web`; `web` counted 3 rows before it started listening, psql in the preview database finds the production row, and the deployment's steps run `seed` before `apply`. PR 1 closed: `pr-1` is gone, and so are the container and volume of its database; the production database keeps its rows                                                                                                                                                                           |
| 7   | A `manual` certificate (test CA) served by the edge; the J-30 alert sent for a certificate expiring in 20 days                  | openssl makes a test CA and a 20-day leaf for `secure.m5.test`; `acorn domain add --tls manual` and `acorn domain certificate` upload it; after a deployment curl checks the site against the test CA, the served certificate's SHA-256 is the uploaded one, and the edge's probe marks it `valid` (`criterion-7-domain.png`). Rules `certificate.expiring` to both channels, the API restarted: both fakes receive "Certificate expiring: secure.m5.test ... expires in 20 days"                                                                                                                                                                                                                                                                                                                                                                 |
| 8   | Non-regression: the M1 to M4 acceptances, `bun run check`                                                                       | The M1 acceptance in full (its own `bun run check` and the integration tests), then the M2, M3 and M4 acceptances with `--skip-checks`, each report kept in the evidence; skipped by `--skip-checks`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |

Criterion 8 runs each acceptance in its own Compose projects (`ntacorn-m5-m1*` to `-m4*`), on ports
chosen for lot AF away from the lots still running, each movable with an `M5_M1_*` to `M5_M4_*`
variable named after the acceptance's own (`M5_M2_AGENT_PORT` moves `M2_AGENT_PORT`, `M5_M1_API_PORT` moves `POC_API_PORT`):

| Run | Ports                                                                                                      | Edge and network                            |
| --- | ---------------------------------------------------------------------------------------------------------- | ------------------------------------------- |
| M1  | PostgreSQL 55641, Redis 56561, API 18780, edge 18781 and 18782                                             | `acorn-caddy-m5-m1`, `acorn-platform-m5-m1` |
| M2  | PostgreSQL 18783, Redis 18784, API 18785, agent 18786, node 18787 and 18788, edge 18789 and 18790          | `acorn-caddy-m5-m2`, `acorn-platform-m5-m2` |
| M3  | PostgreSQL 55642, Redis 56562, API 18791, fake GitHub 18792, edge 18793 and 18794                          | `acorn-caddy-m5-m3`, `acorn-platform-m5-m3` |
| M4  | edge 18795 and 18796, agent 18797, node 18798 and 18799, fake GitHub 18800, fake OIDC 18801, control 18802 | inside its own Docker-in-Docker hosts       |

## Evidence

With `--artifacts <dir>`, the run keeps there: `install.log` (the bootstrap token masked), one
`criterion-<n>.md` per criterion with its verdict and evidence lines, the screenshots
(`criterion-3-stats.png`, `criterion-7-domain.png`), and the logs and reports of criterion 8
(`criterion-8-M<n>.log`, `m<n>-report.md`, the M4 evidence in `m4/`). Without it, they live in the
run's temporary directory, removed at the end unless `--keep`. Every secret the run handles (the
bootstrap token, the owner's password and API token, the providers' and channels' credentials, the
secret values of criteria 1 and 2) is masked in what it writes.

The CI job `M5 acceptance` (`.github/workflows/ci.yaml`) runs it with `--skip-checks` and uploads the
report and the evidence; the `quality`, `integration` and M1 to M4 acceptance jobs are criterion 8.

## Found by the M5 acceptance

No criterion needed a fix outside the acceptance. Left open, to turn into tickets:

1. **The local server's build logs escape the log retention** (lot AB, M5-E): the retention prunes
   the node's file logs of a resource (`/var/lib/acorn/logs/<resource>`) to the last 10 revisions,
   but on the local server a build log is the control plane's `deployments/<id>/build.log`
   (deviation 177), which nothing prunes. After 11 revisions `acorn logs <resource> --revision 1`
   (the build stream by default) still answers; only `--stream runtime` answers 404. Criterion 2
   checks the runtime stream and records the build stream's answer. **Resolved (NTA-103)**: the
   control plane prunes those build logs to the same count, and criterion 2 checks that the build
   stream of revision 1 answers 404 too.
2. **The CLI cannot create a database resource** (lot AD): `acorn resource create --type` accepts
   `application` and `container` only, and backup destinations, policies and the preview seed policy
   have no CLI either (the web UI covers destinations and policies, the seed policy is API only).
   Criteria 5 and 6 use the API for them. **Resolved (NTA-104)**: the CLI covers them, and the
   seed policy has a panel on the project's previews page.
3. **The daily certificate expiry job cannot be run on demand** (lot AE): it runs when the API
   starts, then every day. Criterion 7 restarts the API to trigger it. **Resolved (NTA-105)**:
   `acorn domain certificates check` (`POST /certificates/expiry-check`, owners) runs a pass now.
4. **A restart of the API drops the probes scheduled after an activation** (NTA-84): a domain
   activated a few seconds before the restart keeps `pending` until the next five-minute poll.
   Criterion 7 waits for `valid` before it restarts the API. **Resolved (NTA-106)**: when the API
   starts, the poller plans again the probes still due for the pending hosts of the resources
   activated within the window of those probes (5 s, 30 s, then 2 min).

Notes on the test world, not defects: an image resource is always pulled (lot D pins its digest),
so the run pushes the app to a registry in the host (`localhost:5000`) instead of loading it; the
app's image owns `/data`, since a fresh named volume takes the ownership of its mount point and the
app runs as `bun`; Bun maps every `*.localhost` name to the loopback in a container, hence the
`*.m5.test` names of the outside services.
