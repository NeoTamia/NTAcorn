# NTAcorn developer guide

NTAcorn is a self-hosted PaaS that deploys projects as Docker containers behind a Caddy edge. This
guide covers the foundation (the "socle", steps S0 to S3 of the start-up spec) and how the parallel
lots A to H build on it. The start-up spec (`ntacorn-spec.md`, kept outside the repository) remains
the source of truth; the owner decisions at its top take precedence over the rest of it.

## Running the project

Prerequisites: Bun 1.5.0 (`mise install`), Docker with the Compose plugin, Git, and Nook for the
local HTTPS URLs.

```bash
cp .env.example .env                 # loopback ports, no secret
bun install --frozen-lockfile
docker compose up -d postgres redis  # Compose project "ntacorn"
bun run db:migrate
bun run dev                          # https://api.ntacorn.localhost, https://web.ntacorn.localhost
```

Every container port is published on `127.0.0.1` only, on ports chosen away from the usual
defaults because other local projects already use them. Override them in `.env`:

| Service                                         | Variable                                        | Default      |
| ----------------------------------------------- | ----------------------------------------------- | ------------ |
| PostgreSQL (also its port inside the container) | `POSTGRES_HOST_PORT`                            | 55460        |
| Redis                                           | `REDIS_HOST_PORT`                               | 56380        |
| API in `docker compose up`                      | `API_HOST_PORT`                                 | 18480        |
| Web in `docker compose up`                      | `WEB_HOST_PORT`                                 | 18430        |
| `acorn-caddy`, HTTP and HTTPS (lot C)           | `ACORN_EDGE_HTTP_PORT`, `ACORN_EDGE_HTTPS_PORT` | 18481, 18444 |
| Playwright servers                              | `E2E_API_PORT`, `E2E_WEB_PORT`                  | 18490, 18491 |

Under Nook, the apps get `https://<app>.ntacorn.localhost` (`api`, `web`) whatever their port.

The API refuses every `/api/v1` request until it has an administrator token. Generate one outside
the repository and point the API at it:

```bash
mkdir -p ~/.config/ntacorn && openssl rand -hex 32 > ~/.config/ntacorn/admin-token
echo "ACORN_ADMIN_TOKEN_FILE=$HOME/.config/ntacorn/admin-token" >> .env
```

Checks and tests:

```bash
bun run check              # format, lint, deps, types, unit tests, builds
bun run test:integration   # PostgreSQL, needs `docker compose up -d postgres`
bun run test:e2e           # Playwright, needs Chromium (bunx playwright install chromium)
bun run test:acceptance    # M1 acceptance on the local Docker engine, see docs/poc.md
bun run test:acceptance:m2 # M2 acceptance with a second node in Docker-in-Docker, see docs/multi-node.md
docker compose down        # stop the services (add --volumes to drop the data)
```

## What the socle provides

| Step | Result                                                                                                                                                                                                                                                                          |
| ---- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| S0   | Nested workspaces (`packages/*/*`) and every M1 workspace with its scripts. Dockerfiles, Compose volumes, Release Please and the API image (Docker CLI, Compose plugin, git) are updated once for all of them, so the lots never touch these files. Redis is in `compose.yaml`. |
| S1   | `packages/contracts`: domain model (NTA-79), `DeploymentSpec` and ports (NTA-60), TLS and domains (NTA-78), `paas.yaml` v1 (NTA-11), Docker naming and labels, events, error codes, API v1 bodies. See its [README](../packages/contracts/README.md).                           |
| S2   | `packages/database`: schema of spec section 5, migration `20261224235712_initial_schema` with the snapshot immutability trigger (I6), `DeploymentStore` on PostgreSQL, repository signatures.                                                                                   |
| S3   | `packages/core`: registries, typed event bus, deployment pipeline. `packages/test-utils`: fakes of every port. Typed stubs of every lot package. `apps/api`: `bootstrap.ts`, `LocalAgent`, admin token guard and every v1 route with its schemas, answering 501.                |

The deployment pipeline (`packages/core/src/pipeline.ts`) is complete and tested with fakes. What is
missing are the implementations behind its ports, which is exactly the work of the lots.

```text
claim (store) -> fetch (SourceFetcher, git only) -> resolve (project-config) -> build (Builder)
  -> snapshot (project-config, store) -> apply + verify (AgentClient -> RuntimeAdapter) -> activate (store)
```

## Lots and file ownership

A lot only changes the files it owns. Root files (`package.json`, `bun.lock`, `turbo.json`,
`docker/*`, `compose.yaml`, `compose.production.yaml`, `release-please-*`, existing workflows, the
root `tsconfig.json`) belong to the integrator.

| Lot                    | Owns                                                                                                                     | Provides                                                                                                    | Ready | First step                                                                                                                                                   |
| ---------------------- | ------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------- | ----- | ------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| A Compose emitter      | `packages/runtime/docker/src/emitter/**`, its `tests/unit/emitter/**` and `tests/fixtures/compose/**`                    | `createComposeEmitter()`, `serializeCompose()`, `ComposeFile` (already typed in `emitter/types.ts`)         | Yes   | Emit the exposed single-domain whoami spec from `makeDeploymentSpec` with `createFakeEdge`, as the first golden fixture                                      |
| B Docker runtime       | `packages/runtime/docker/src/{engine,network,compose,probe,adapter}/**`, `tests/{unit,integration}/runtime/**`           | `createDockerRuntime(options)`                                                                              | Yes   | Engine API client over the Unix socket (`fetch` with `unix`), then idempotent labelled networks; hand-written Compose fixtures until A merges                |
| C Caddy edge           | `packages/edge/caddy/**`, `deploy/caddy/**`, `deploy/edge/**`, `poc/caddy-edge/**`, `.github/workflows/caddy-image.yaml` | `createCaddyEdge(options)`, the `acorn-caddy` image and its Compose file                                    | Yes   | `deploy/edge/compose.yaml` (Compose project `ntacorn-edge`, ports from `ACORN_EDGE_*` on 127.0.0.1, network `acorn-platform`), then labels for `auto_http01` |
| D Builders and Git     | `packages/build/image/**`, `packages/build/dockerfile/**`, `packages/git/cli/**`, `tests/fixtures/sample-app/**`         | `createImageBuilder()`, `createDockerfileBuilder()`, `createGitCliFetcher()`                                | Yes   | The `sample-app` fixture, then the git fetcher on a local `file://` repository                                                                               |
| E Configuration engine | `packages/project-config/**`                                                                                             | `parsePaasYaml`, `configFieldMeta`, `mergeConfig`, `resolveInheritance`, `deriveDeploymentSpec`, `specHash` | Yes   | `parsePaasYaml` on `Bun.YAML` and `parseWith(PaasConfigV1Schema, validatePaasConfig, ...)`, with line numbers                                                |
| F API control plane    | `apps/api/**`, `packages/database/src/repositories/**` (and the schema and migrations), `.env.example`                   | Repositories, route handlers, `DeploymentContextPort`, Redis `DeploymentQueue`, worker                      | Yes   | Implement `createRepositories` (`projects.create` with its `production` environment, I2), then the project and environment routes                            |
| G CLI `acorn`          | `apps/cli/**`                                                                                                            | `acorn` commands                                                                                            | Yes   | `acorn login` and `~/.acorn/config` (mode 0600), then `acorn project create\|list` on `createApiClient(url, { token })`                                      |
| H Web (optional)       | `apps/web/**`                                                                                                            | Read-only UI                                                                                                | Yes   | Token entry (sessionStorage) and the project list through `useApi()`                                                                                         |
| I Acceptance           | `tests/poc/**`, `compose.production.yaml`, `deploy/production.env.example`, `docs/poc.md`                                | M1 acceptance script (`bun run test:acceptance`, [docs/poc.md](poc.md))                                     | Done  | Run `bun run test:acceptance`                                                                                                                                |
| J M1 follow-ups        | `packages/process/**` and the files of NTA-81 to NTA-85 (integrator files included)                                      | `run()` (`@neotamia/ntacorn-process`), reconcile at start, linked resources                                 | Done  | Read "Reconcile at start" and "Linked resources" below                                                                                                       |

Suggested merge order: E, A, C, D, then B, F, G, H.

## How the lots work together

- Branch `feature/<lot>-<topic>` from `dev`, open the pull request against `dev`, Conventional
  Commits with the package as scope (`feat(runtime-docker): ...`). Before a pull request run
  `bun run check` and, when the lot has some, `bun run test:integration`.
- **Contracts are frozen.** A lot that needs a change opens a small additive `contracts:` pull
  request (optional field, new union member, new code), merged before the lot's own pull request.
  No rename or removal during the parallel phase.
- **No new external dependency** without the owner's approval; the integrator then adds it to the
  root catalog in a separate pull request (this avoids `bun.lock` conflicts). Everything M1 needs is
  native to Bun: YAML (`Bun.YAML`), hashing (`Bun.CryptoHasher`), Redis (`Bun.RedisClient`), HTTP
  over a Unix socket (`fetch` with `unix`), spawning (`Bun.spawn`), argument parsing (`util.parseArgs`).
- Code against the ports in `packages/contracts/src/ports.ts`, never against another lot's package.
  Only `apps/api/src/bootstrap.ts` imports implementations.
- Test with `@neotamia/ntacorn-test-utils`: `makeContext`, `makeDeploymentSpec`, `createFakeEdge`,
  `createFakeRuntime`, `createFakeAgent`, `createFakeBuilder`, `createFakeFetcher`,
  `createMemoryDeploymentStore`, `createMemoryQueue`, `createFakeConfigEngine`. Add a fake there
  rather than in a lot when two lots need it.
- Docker integration tests use a random `instanceId`, remove everything carrying their label in
  `afterAll`, and skip with `test.skipIf` when `docker info` fails, so lots A, B, C, D and I can run
  them at the same time on one daemon.
- Errors that cross a port are `AcornError` with a stable code; their message must be safe to show
  (no token, no raw tool output). The pipeline stores any other error with a generic message.
- Lots A and B share `packages/runtime/docker`: neither edits `src/index.ts` or `package.json`, and
  a change to `src/emitter/types.ts` (owned by A) is announced to B.
- Lot F may split into F1 (CRUD, domains, variables) and F2 (queue, worker, logs), F2 owning
  `apps/api/src/worker/**` only.

### Contracts between lots worth knowing

- **Queue (Q2, Redis).** PostgreSQL stays the source of truth: `DeploymentStore.enqueue` allocates
  the revision and inserts the `queued` row, then the API pushes `{ deploymentId, resourceId }` on
  the Redis `DeploymentQueue`. A worker takes an entry, calls `pipeline.run(deploymentId, { owner })`
  and requeues it with a delay on `not_claimed` while it is still `queued`. `store.listQueued` lets
  the worker recover entries Redis lost. At start the worker calls `pipeline.recoverInterrupted()`.
  Cancelling a `queued` deployment is a plain `store.transition`; cancelling a running one aborts
  the `signal` given to `run` (through Redis pub/sub, for instance).
- **Resource status.** The pipeline sets `deploying` when the runtime starts changing (`starting`),
  then `running` or `failed`. A failure or a cancellation before that leaves the resource as it was,
  since the previous deployment still runs.
- **Verifying.** `AgentClient.deploy` applies then verifies; it emits the runtime event
  `{ type: "step", data: { step: "verify" } }` between both so that the deployment shows `verifying`
  during health checks (see `apps/api/src/agent/local.ts`).
- **Rollback.** `store.enqueue({ trigger: "rollback", rollbackOf, artifact })`: the pipeline then
  skips fetch and build and reuses the effective configuration of the deployment it rolls back to.
- **Local TLS.** No dedicated strategy: Caddy issues certificates from its internal CA for
  `*.localhost` hosts, so `auto_http01` behaves like `tls internal` in development.
- **Reconcile at start (NTA-82).** `apps/api/src/agent/reconcile.ts`, after the server listens and
  before the worker takes deployments (a project it starts applying would look orphan): first
  `pipeline.recoverInterrupted()`, then `DeploymentHistoryRepository.desiredRuntimeState` and
  `AgentClient.reconcile`. A snapshot that is missing, invalid or of another instance is skipped
  and the state is sent `partial`: the runtime then only repairs (networks, edge) and removes or
  detaches nothing. An unreadable state skips the reconcile. Failures are logged
  (`runtime.reconciled` with counts, one line per change and per error code), never fatal.
- **Linked resources (NTA-83).** The context port loads the targets of `spec.bindings` as
  `DeploymentContext.linkedResources`; `project-config` resolves them into
  `EffectiveConfig.bindings` and the deployment gets `<PREFIX>_HOST` and `<PREFIX>_PORT` (see the
  [project-config README](../packages/project-config/README.md#bindings)).
- **Dates on the wire.** The API client converts only `API_TIMESTAMP_KEYS` (contracts) to `Date`;
  any new timestamp field of an API body must be added to that list.

## M2: multi-node agent (foundation S4)

The M2 spec (`ntacorn-m2-spec.md`, kept outside the repository) adds remote Docker nodes driven over
mutual TLS, without SSH. The foundation S4 (`lot/s4-m2-foundation`) froze its contracts and set up
every file the parallel lots K, L, M and N would otherwise all touch.

| Area             | What S4 provides                                                                                                                                                                                                                                                                                                                                                                                                                    |
| ---------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Contracts        | `servers.ts` (`ServerSchema`, `SERVER_TRANSITIONS`, `LOCAL_SERVER_ID`, server bodies, transport defaults), `agent.ts` (join, operations and their SSE journal, resource commands, certificate probes and renewal, `AGENT_PATHS`), `AgentClient.build` and `probeCertificates`, `AgentRegistry`, `CertificateAuthority`, optional `serverId` on `RuntimeResourceRef` and `DesiredRuntimeState`, the M2 error codes, `LABELS.server`. |
| Database         | Migration `20261225175951_servers`: tables `servers` and `server_join_tokens`, `environments.server_id` (FK RESTRICT, default the local server), the `local` server inserted. Repository signatures (`servers`, `joinTokens`, `environments.assignServer`, `domains.updateCertificate`); `joinTokens.issue` and the atomic `consume` are implemented.                                                                               |
| Core             | The pipeline resolves `AgentRegistry.forEnvironment` after the resolve step and builds with `agent.build`; the `builders` dependency is gone.                                                                                                                                                                                                                                                                                       |
| `apps/api`       | `LocalAgent.build` on the local builders, `probeCertificates` answering `pending`, the local server label on what it applies, a provisional "everything to local" registry (`agent/registry.ts`), 501 routes for `/servers`, `/servers/:serverId`, `/servers/:serverId/join-token` and `/agents/join` (outside the admin guard), `serverId` on environments.                                                                        |
| Workspaces       | `apps/agent` (Elysia app with every route of `AGENT_PATHS` and its schemas, exporting `AgentApp`), `packages/transport/mtls`, `packages/agent-client` (dev dependency on `apps/agent` for the type), all typed stubs.                                                                                                                                                                                                               |
| `test-utils`     | `createFakeAgent` builds (through optional builders), reconciles and probes; `createFakeAgentRegistry` (servers, environments, offline set); `createFakeCertificateAuthority` and `fakeCsrPem`.                                                                                                                                                                                                                                     |
| Integrator files | Manifests of the three workspaces in both Dockerfiles, a shared `docker-runtime` stage (Docker CLI, Compose, Buildx, git, openssl) for the `api` and the new `agent` targets, their `node_modules` volumes, Release Please components, the `agent-v*` tag and image in `oci.yaml`.                                                                                                                                                  |

### M2 lots and file ownership

The root and integrator files stay the integrator's. `packages/contracts` is frozen again: an addition
goes through a small `contracts:` change as in M1.

| Lot                    | Owns                                                                                              | Provides                                                                                                                                          | Ready                                                                     | First step                                                                                                                                            |
| ---------------------- | ------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------- |
| K `apps/agent`         | `apps/agent/**`, `deploy/agent/**`                                                                | `AgentService` behind `createAgentApp`, `startAgent`, operation manager, certificate prober, `deploy/agent/compose.yaml`                          | Yes (TLS options written with openssl in fixtures until L merges)         | `createOperationManager` (journal with `seq`, idempotency by key, cancellation, one deploy per resource), tested through `createAgentApp(...).handle` |
| L transport and client | `packages/transport/mtls/**`, `packages/agent-client/**`                                          | `createOpensslCertificateAuthority`, `createCsr`, `inspectCertificate`, `mtlsFetch`, `serverTlsOptions`, `createAgentTreaty`, `createRemoteAgent` | Yes                                                                       | `createOpensslCertificateAuthority` and `fingerprint` (SHA-256 of the DER), then a test mTLS server on 18530 to 18539                                 |
| M control plane        | `apps/api/**`, `packages/database/src/repositories/**`, the schema and migrations, `.env.example` | Server routes and join, real `AgentRegistry`, heartbeat, reconcile per server, certificate renewal and polling, I20, I21, I24, M2-F               | Yes, with `createFakeCertificateAuthority` and fake agents until L merges | `createServerRepository`, then `POST /servers` and `POST /agents/join` on `joinTokens` and the fake CA                                                |
| N CLI and web          | `apps/cli/**`, `apps/web/**`                                                                      | `acorn server add\|list\|show\|remove\|token`, `--server` on `env create\|update`, server views                                                   | Yes against the route types; the routes answer 501 until M merges         | `acorn server add\|list` against `createApp` with a fake `servers` service (see `apps/api/tests/unit/app.test.ts`)                                    |

Lot O (M2 acceptance) is done: `bun run test:acceptance:m2` replays the 9 criteria of spec M2 6.5
(CI job `M2 acceptance`), and [docs/multi-node.md](multi-node.md) describes a real second host.

### M2 contracts worth knowing

- **Local server.** `LOCAL_SERVER_ID` is a fixed id shared by the contracts and the migration, and the
  default of `environments.server_id`. Objects without the server label belong to it (`isOnServer`).
- **Server label (I25).** `LABELS.server` (`re.neotamia.acorn.server`). `withServerLabels(spec,
serverId)` stamps a spec as an agent applies it; the stored spec and its `specHash` never carry it.
- **Operations.** `POST /v1/operations` with `idempotencyKey` `<deploymentId>:<kind>`, then the SSE of
  `OperationEvent` (`id` = `seq`) from `GET /v1/operations/:operationId/events?after=<seq>`; validate
  bodies with `parseWith(StartOperationBodySchema, validateStartOperation, body)` and results with
  `OPERATION_RESULT_SCHEMAS[kind]`.
- **Build on the node (M2-B).** `BuildRequest.repository` carries the `GitSource` the control plane
  fetched, so a `RemoteAgent` sends `{ git: repository, commitSha: source.commitSha }`; the local agent
  reuses `source.path`.
- **Join tokens (I22).** Only `hashJoinToken(token)` is stored; `joinTokens.consume(token)` is one
  conditional `UPDATE` on the database clock, so concurrent joins get exactly one row.
- **Certificates.** A probe reports `active`, `pending` or `failed` (`CertificateProbeResult`);
  `certificateStatusOf` maps it to the stored `CertificateStatus` (`valid`, `expired`, `pending`,
  `error`).
- **Timestamps.** `certificateExpiresAt` and `lastSeenAt` are in `API_TIMESTAMP_KEYS`. Port payloads
  (probes, health, operation events) carry ISO strings, like the M1 port payloads.

## M3: Git and previews (foundation S5)

The M3 spec (`ntacorn-m3-spec.md`, kept outside the repository) connects GitHub: one GitHub App per
instance created through the manifest flow, repository links, branch and tag triggers behind a CI
gate, pull request previews and the GitHub Deployments API. The foundation S5 (`lot/s5-m3-foundation`)
froze its contracts and set up every file the parallel lots P, Q and R would otherwise all touch.

| Area             | What S5 provides                                                                                                                                                                                                                                                                                                                                                                         |
| ---------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Contracts        | `git.ts`: the entities of spec M3 2, `NormalizedGitEvent`, the `GitProvider`, `DeploymentStatusReporter` and `ExternalDeploymentStore` ports, `matchTriggerPattern` and `validateTriggerPattern`, the API bodies of spec M3 4. `GitSource.repositoryLinkId`, the `git_tag` trigger, `VariableProfileSchema`, `SourceFetchContext.credential`, the M3 bus events and error codes.         |
| Database         | Migration `20261225191220_git_and_previews`: `git_apps`, `git_installations`, `repository_links`, `deploy_triggers`, `preview_policies`, `pending_triggers`, `external_deployments`, `webhook_deliveries`, `variables.profile`, the `git_tag` trigger. Repository signatures (`src/repositories/git.ts`); `webhookDeliveries` (I31) is implemented, the others answer `NOT_IMPLEMENTED`. |
| Core             | `GitCredentialPort`: the pipeline asks it for the credential of a linked repository and passes it to the fetcher and to `agent.build`; the git-cli fetcher prefers it over a `credentialRef`.                                                                                                                                                                                            |
| `apps/api`       | 501 routes of spec M3 4 (`control-plane/git.ts`), `POST /webhooks/github` (raw body, `parse: "arrayBuffer"`) and `GET /git/github/app/callback` outside the admin guard, `?profile=` on environment variables (`preview` answers 501).                                                                                                                                                   |
| Workspaces       | `packages/git/github` (`@neotamia/ntacorn-git-github`): typed stubs of the client, App JWT, webhook signature and normalization, manifest flow, CI state, provider and reporter.                                                                                                                                                                                                         |
| `test-utils`     | `createFakeGitProvider`, `createFakeStatusReporter`, `signWebhookBody`; the fake GitHub `createFakeGitHub({ port })` on the `@neotamia/ntacorn-test-utils/github` entry (see below).                                                                                                                                                                                                     |
| Integrator files | Manifest of `packages/git/github` in both Dockerfiles, its `node_modules` volume in `compose.yaml`, its Release Please component (`git-github`). No new image.                                                                                                                                                                                                                           |

### M3 lots and file ownership

The root and integrator files stay the integrator's, and `packages/contracts` is frozen again:
additions go through a small `contracts:` change. Ports and Compose projects follow spec M3 6.4 (P:
fake GitHub on 18580 to 18584; Q: `ntacorn-lotq`, PostgreSQL 55530, Redis 56450, API 18590, fake
GitHub 18591; R: E2E on 18600 and 18601).

| Lot                     | Owns                                                                                              | Provides                                                                                                                                                                                                                                             | Ready                                                                           | First step                                                                                                                                                                 |
| ----------------------- | ------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| P `packages/git/github` | `packages/git/github/**` (its recorded payload fixtures included)                                 | `createGitHubClient` (retries, token cache), `createAppJwt`, `verifyWebhookSignature`, `normalizeWebhook`, `buildAppManifest`, `manifestCreationUrl`, `convertManifestCode`, `combineCiStates`, `createGitHubProvider`, `createGitHubStatusReporter` | Yes, against `createFakeGitHub`                                                 | `createAppJwt` and `verifyWebhookSignature` with unit tests, then `GET /app` and `POST /app/installations/:id/access_tokens` on the fake GitHub                            |
| Q API                   | `apps/api/**`, `packages/database/src/repositories/**`, the schema and migrations, `.env.example` | The routes of spec M3 4, the webhook queue, the trigger engine, the CI gate (events and 60 s poll), the preview lifecycle (template copy, TTL sweeper, limit), the reporter subscriber, `PREVIEW_URL`, the `preview` profile                         | Yes, with `createFakeGitProvider` and `createFakeStatusReporter` until P merges | `gitApps`, `gitInstallations`, `repositoryLinks` and `deployTriggers` repositories, then `POST /webhooks/github` on `webhookDeliveries.record` and `createFakeGitProvider` |
| R CLI and web           | `apps/cli/**`, `apps/web/**`                                                                      | `acorn git app setup\|show\|remove`, `acorn git repos`, `acorn resource link`, `acorn trigger add\|list\|remove`, `acorn preview policy\|list\|approve\|destroy`, `acorn var set --profile preview`, read views                                      | Yes against the route types; the routes answer 501 until Q merges               | `acorn trigger add\|list\|remove` against `createApp` with a fake `git` service (see `apps/api/tests/unit/app.test.ts`)                                                    |

Lot S (M3 acceptance) is done: `bun run test:acceptance:m3` replays the 9 criteria of spec M3 6.5
against the fake GitHub (CI job `M3 acceptance`), and [docs/git.md](git.md) describes the manual run
against the real GitHub.

### M3 contracts worth knowing

- **Ids.** GitHub ids (App, installation, repository) are integers, stored as `bigint`.
  `RepositoryLink.installationId` is the GitHub installation id, so a link alone mints its tokens;
  path parameters carrying a GitHub id (`:installationId`, `:pr`) are digit strings.
- **Secrets (M3-C).** The App private key, webhook secret and client secret, and the preview basic auth,
  are encrypted with the existing `SecretCipher` (AES-256-GCM, `ACORN_SECRET_KEY_FILE`) and
  `gitSecretContext(table, id, column)` as associated data. A check constraint refuses any value that
  is not an `enc:v1:` ciphertext. `GitAppCredentials` is the decrypted form, for the provider only.
- **Webhooks (I31).** Verify the HMAC of the raw bytes, then `webhookDeliveries.record`: true once per
  delivery id within 7 days (an older id is new again), in one statement. `release` forgets a delivery
  that could not be queued; `purge` deletes the old ones. A missing or bad signature answers 401
  `WEBHOOK_SIGNATURE_INVALID`. `ping` and the ignored actions normalize to no event.
- **Manifest callback.** GitHub redirects the browser to `GET /git/github/app/callback`, which carries no
  admin token: the single-use `state` returned by `POST /git/github/app/manifest` authenticates it.
- **Triggers.** `matchTriggerPattern(pattern, shortRefName(ref).name)`: `*` stops at `/`, `**` does not,
  `?` is one character. A trigger deploys its resource's own environment (`environmentId`).
- **Pending triggers.** Refs are full (`refs/heads/main`, `refs/tags/v1`, `refs/pull/3/head`); one row
  per resource and ref, upserted (I35). `waitingFor` is `ci` or `approval` (a fork's pull request,
  I34); `environmentId` for a branch or tag, `prNumber` for a preview.
- **Previews.** `previewEnvironmentSlug(n)` is `pr-<n>`, the GitHub environment
  `previewEnvironmentName(n)` is `preview/pr-<n>`; `platformHostname({ resource, environment: "pr-<n>",
project, baseDomain })` already gives the M3-G host `<resource>-pr-<n>-<project>.<domain>`, with the
  instance `previewDomain` as the preview base domain.
- **Clone credential.** Give the pipeline a `GitCredentialPort` (`credentials`) backed by
  `GitProvider.cloneCredential`; it is used only for a `GitSource` with a `repositoryLinkId`, kept in
  memory and passed to the fetcher (`SourceFetchContext.credential`) and to `agent.build`.
- **Reporter.** `createGitHubStatusReporter` persists through `ExternalDeploymentStore`, which
  `externalDeployments` implements; its errors never fail a deployment.
- **Variables.** `variables.profile` is `default` or `preview`, part of the scope key; a secret of the
  `preview` profile has the suffix `#preview` in its associated data. The repository keeps to one
  profile per scope and `resolve` reads `default` only until Q adds the overlay.
- **Fake GitHub.** `createFakeGitHub({ port })` serves the REST API and the web pages on one origin
  (`url`): manifest form and conversion, `GET /app` with an RS256 JWT, installations and their tokens
  (`expireTokens`, `suspend`), `GET /installation/repositories`, repositories and `contents`, check runs
  and combined status (`setCheckRun`, `setStatus`), Deployments and their statuses (`deployments()`,
  `auto_inactive`), `failNext` (429 with Retry-After, 5xx), git repositories (`addRepository`,
  `commit`, `tag`) cloned over `file://` (the git-cli fetcher needs `allowFileUrls`), `deliver` and
  `redeliver` signed with the App webhook secret, and `payloads` builders.
- **Timestamps.** `suspendedAt` joins `API_TIMESTAMP_KEYS`.

## M4: integration MVP (foundation S6)

The M4 spec (`ntacorn-m4-spec.md`, kept outside the repository) makes NTAcorn usable end to end from
the UI: Better Auth per instance (email and password, OAuth GitHub, Google and Microsoft, a generic
OIDC provider such as NTAuth, TOTP, passkeys, invitations), CASL permissions on every v1 route, an
audit log, personal API tokens for the CLI, the full Nuxt UI with a browser terminal, and
`install.sh`. The foundation S6 (`lot/s6-m4-foundation`) froze its contracts and set up every file
the parallel lots U, V, W, X and Y would otherwise all touch.

| Area             | What S6 provides                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| ---------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Contracts        | `auth.ts`: organizations (`DEFAULT_ORGANIZATION_ID`), memberships, project roles and their ABAC conditions, users, invitations, API tokens and the `acorn login` device flow, audit events, `CAPABILITIES`, `SUBJECT_TYPES` and `CAPABILITY_SUBJECTS`, `AuthzSubject`, instance auth settings, the M4 API bodies. `Principal.userId`, `roles`, `projectRoles` and `tokenId`; the `Authorizer` and `AuditLog` ports; the M4 error codes; `Project.orgId`; `auth` on the instance settings.             |
| Database         | Migration `20261226112606_auth_and_organizations`: `organizations` with `default`, `projects.org_id` (NOT NULL, default the `default` organization), `memberships`, `project_roles`, `invitations`, `api_tokens`, append-only `audit_events`, `instance_settings.auth`, and the Better Auth tables `auth_user`, `auth_session`, `auth_account`, `auth_verification`, `auth_two_factor`, `auth_passkey`. `authSchema` for Better Auth's Drizzle adapter. Organizations and API tokens are implemented. |
| Permissions      | `packages/permissions` (`@neotamia/ntacorn-permissions`, on `@casl/ability`): `ROLE_PARENT` and `inheritedRoles` (real), `defineAbilityFor(principal, context)` (stub), `toAbilitySubject`, `createAuthorizer`.                                                                                                                                                                                                                                                                                       |
| `apps/api`       | `firstOf(...)` around the `StaticTokenAuthenticator`, still the only one; public `/auth/*` (Better Auth placeholder), `/auth-config`, `/bootstrap`, `/invitations/inspect`, `/tokens/device` and `/tokens/device/token`; guarded `/users`, `/invitations`, `/tokens` and `/audit`, all answering 501 except `GET /users/me` for the administrator token. Route modules in their lot's files (`auth/routes.ts`, `routes/users.ts`, `routes/tokens.ts`, `audit/routes.ts`).                             |
| `test-utils`     | `createFakeAuthorizer` (records each check, `assert` throws `FORBIDDEN`), `createFakeAuditLog`, `TEST_PRINCIPALS` per role (`owner`, `admin`, `project_admin`, `deployer`, `viewer`, `service`), `projectMember(role, { conditions })`, `TEST_ADMIN_PRINCIPAL`.                                                                                                                                                                                                                                       |
| `apps/web`       | `useCan(action, subject)` (stub that allows everything).                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| Integrator files | `better-auth` and `@better-auth/passkey` in the API, `@xterm/xterm` and `@xterm/addon-fit` in the web, the permissions package in both; its manifest in both Dockerfiles, its `node_modules` volume in `compose.yaml`, its Release Please component (`permissions`). `bun run deps:check` compares copies by what they link to (deviation 113). No new image.                                                                                                                                         |

### M4 lots and file ownership

The root and integrator files stay the integrator's, and `packages/contracts` is frozen again:
additions go through a small `contracts:` change. In M4 the schema and the migrations belong to lot U;
a lot that needs a column asks U. Ports and Compose projects follow spec M4 4.5 (U: `ntacorn-lotu`,
PostgreSQL 55560, Redis 56480, API 18630, fake OIDC 18631, Mailpit shared; V: `ntacorn-lotv`, 55570,
56490, API 18640; W: E2E 18650 and 18651; X: `ntacorn-lotx`, E2E 18660 and 18661, agent 18662; Y:
`ntacorn-loty` in Docker-in-Docker, edge 18670 and 18671).

| Lot                          | Owns                                                                                                                                                                                                                                                                | Provides                                                                                                                                                                                                                                        | Ready                                                                                                             | First step                                                                                                                                                                                                                |
| ---------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| U authentication             | `apps/api/src/auth/**`, `apps/api/src/routes/users*`, `apps/api/src/routes/tokens*`, `packages/database/src/repositories/auth.ts`, the schema and migrations, `.env.example`, `apps/cli/**` (`acorn login`), `packages/test-utils/src/oidc/**` (fake OIDC provider) | Better Auth on Drizzle, OAuth and generic OIDC (explicit issuer, PKCE), TOTP, passkeys, the sign-up switch, the bootstrap owner, mailed invitations, API tokens, the device flow, `sessionAuth` and `apiTokenAuth` in `firstOf`                 | Yes                                                                                                               | `betterAuth({ database: drizzleAdapter(db, { provider: "pg", schema: authSchema }), basePath: "/api/v1/auth", ... })` behind `AuthService.handle`, then the email and password integration test on the `auth_` tables     |
| V permissions and audit      | `packages/permissions/**`, `apps/api/src/authz/**`, `apps/api/src/audit/**`, `packages/database/src/repositories/audit.ts`, `apps/web/app/composables/useCan.ts`, the guard lines of `apps/api/src/routes/v1.ts`                                                    | `defineAbilityFor` with inheritance and ABAC, the guard on every v1 route and the test that enumerates them, audit of the auth and sensitive actions, `GET /audit`, `useCan()`                                                                  | Yes, with `TEST_PRINCIPALS` and `createFakeAuditLog`                                                              | `defineAbilityFor` and the role x capability x subject matrix test on `TEST_PRINCIPALS`, then `createAuditEventRepository` on `audit_events`                                                                              |
| W core UI                    | `apps/web/app/pages/{auth,projects,environments,resources,deployments}/**` and their components, the shell (`layouts/**`, `components/app/**`, `lib/navigation.ts`) and `components/ui/**` (shadcn-vue copies on Reka UI)                                           | Login, OAuth, 2FA, passkeys and invitation pages; projects, environments, resources with provenance and pending changes; variables, domains, deployment history, live logs; deploy, rollback, restart and stop behind `useCan`                  | Yes against the route types; the auth routes answer 501 until U merges, `useCan` allows everything until V merges | The shell and navigation, then the login page on `GET /auth-config` and the bootstrap page on `POST /bootstrap`, tested with Playwright against fakes (`apps/web/playwright.config.ts`)                                   |
| X operations UI and terminal | `apps/web/app/pages/{servers,git,previews,settings,users}/**`, `apps/web/app/components/palette/**` (Cmd+K), `apps/api/src/terminal/**`, `apps/agent/src/terminal/**`, its one `.use(...)` line in `apps/api/src/routes/v1.ts`                                      | Servers with the copyable join command and live status, the GitHub App and repository links, triggers, preview policy and list, users, roles, invitations and tokens, instance settings (`auth` included), the audit log, the palette, xterm.js | Yes against the route types (501 until U and V merge); the terminal first needs its contracts                     | The users, invitations and tokens pages on `/users`, `/invitations` and `/tokens`, then a small `contracts:` change with the terminal session and frames (M4-E: signed short session, `terminal` capability, 15 min idle) |
| Y installation               | `deploy/install/**`, `install.sh`, `compose.production.yaml`, `deploy/production.env.example`, `docs/install.md`                                                                                                                                                    | Idempotent `install.sh` (prerequisites, secrets in 0600 files, production `.env`, `docker compose up`, local agent and `acorn-caddy`, bootstrap link), `install.sh upgrade` and uninstall keeping the data, its Docker-in-Docker CI test        | Yes                                                                                                               | Prerequisites and the secret files (administrator token, secret key, auth secret, bootstrap token), then `docker compose up` in a throwaway Docker-in-Docker on 18670 and 18671                                           |

Shared files: `apps/web/app/components/ui/**` is W's; X adds a missing shadcn component there as a new
file and tells W, never editing an existing one. `apps/api/src/routes/v1.ts` gets V's guard and X's
terminal line only. Lot Z (M4 acceptance) starts once U to Y are merged.

### M4 contracts worth knowing

- **Principal.** `kind: "admin"` is the static administrator token (bootstrap, may be disabled, M4-C):
  treat it as an owner. A `user` carries `userId`, `orgId`, `roles` (its membership) and
  `projectRoles`, and `tokenId` when it came with a personal API token; `scopes` other than `*` keep
  only the listed capabilities. A `service` (NTSites, Q12) has its scopes only. `auditActor(principal)`
  keeps the identity for the audit log, never the scopes or roles.
- **Roles.** `owner` > `admin` > `project_admin` > `deployer` > `viewer` (`ROLE_PARENT`); `member`
  grants nothing alone. Organization roles apply to every project of the organization, project roles to
  their project. ABAC conditions live on the project role (`conditions.environmentKinds`,
  `conditions.serverIds`): a deployer limited to previews is
  `{ role: "deployer", conditions: { environmentKinds: ["preview"] } }`.
- **Authorization subjects.** An `AuthzTarget` is a subject type (`"Server"`), or an `AuthzSubject`
  `{ type, id, project: { id, tags }, environment: { kind, serverId }, ownerId }`, read by CASL through
  `toAbilitySubject` (conditions such as `"environment.kind": "preview"`). `CAPABILITY_SUBJECTS` lists
  the subjects of each capability; `read` covers all of them.
- **Authenticators.** `firstOf(sessionAuth, apiTokenAuth, staticTokenAuth)`: null lets the next one
  try; throwing an `AcornError` (`TOKEN_EXPIRED`, `TWO_FACTOR_REQUIRED`) stops the request with that
  problem (tested in `apps/api/tests/unit/app.test.ts`). The 401 guard still answers `UNAUTHORIZED`.
- **Better Auth.** Its tables carry the `auth_` prefix; `authSchema` (database) keys them by model name,
  so the configuration sets `user: { modelName: "auth_user" }` (and `session`, `account`,
  `verification`), `twoFactor({ schema: { twoFactor: { modelName: "auth_two_factor" } } })`,
  `passkey({ schema: { passkey: { modelName: "auth_passkey" } } })` and
  `advanced: { database: { generateId: "uuid" } }` (ids come from PostgreSQL). Better Auth 1.7.32's own
  Drizzle schema check finds no difference with that configuration. Mount its handler under
  `/api/v1/auth` (`basePath`). The NTAuth issuer is configured explicitly, never derived from the
  request behind Caddy (spec 1.4).
- **Default organization.** `DEFAULT_ORGANIZATION_ID` is a constant shared by the contracts and the
  migration, and the default of `projects.org_id`; project slugs stay unique on the instance.
- **API tokens (M4-C).** `acorn_pat_` then 43 base64url characters; only the SHA-256 is stored, with
  the prefix and 8 characters for lists. `apiTokens.verify(secret)` gives `valid`, `expired` (database
  clock) or null (malformed, unknown, revoked); `touch` writes `lastUsedAt` at most once a minute;
  `revoke` deletes the row. Scopes are `*` or capabilities (`API_TOKEN_SCOPES`, checked in SQL).
- **Invitations.** The token is in the link only (SHA-256 stored), valid 7 days (`INVITATION_TTL_MS`);
  one pending invitation per organization and email (inviting again replaces it); `accept` is one
  conditional update that also creates the membership and the invitation's project roles. Every dead
  link answers `INVITATION_INVALID` (410).
- **Bootstrap (U and Y).** `install.sh` writes a random token to `ACORN_BOOTSTRAP_TOKEN_FILE` (0600) and
  prints `<public URL>/auth/bootstrap#token=<token>` (a fragment, so the token never reaches a log);
  the page posts it to `POST /bootstrap` with the owner's email, name and password. Refused once an
  owner exists; `GET /auth-config` says `bootstrapRequired` until then.
- **Device flow.** `POST /tokens/device` (public) gives a device code, a user code `ABCD-EFGH` and the
  verification URL; the UI calls `POST /tokens/device/approve` signed in; the CLI polls
  `POST /tokens/device/token` every 5 s until `approved` (with a personal API token), `denied`, or
  `TOKEN_EXPIRED` after 10 minutes. Where pending codes live (Redis, or `auth_verification`) is U's
  choice; only their hash is kept.
- **Audit.** Record through `AuditLog.record(event)` (`repositories.auditEvents`); a failed record is
  logged and never fails the request. `data` holds scalars only, never a secret, token, password or
  variable value. `audit_events` refuses UPDATE; ids are UUIDv7 and `GET /audit` pages with `before`.
  `AUDIT_ACTIONS` lists the action names (`deployment.created`, `authz.denied`, `terminal.opened`...).
- **Instance auth settings.** `InstanceSettingsView.auth` (`registrationEnabled` false by default,
  `requireTwoFactorForAdmins`), patched field by field through `PATCH /instance/settings`.
- **Route modules.** Each lot's routes are an Elysia plugin that uses `principalPlugin(authenticator)`
  (deduplicated by name, so a request is authenticated once) and `responses()` from
  `routes/responses.ts`; registered after the guard in `v1.ts` they inherit it. `invitationResponses`
  adds 410.
- **Timestamps.** `lastUsedAt` and `acceptedAt` join `API_TIMESTAMP_KEYS`.

## M5: production (foundation S7)

The M5 spec (`ntacorn-m5-spec.md`, kept outside the repository) makes NTAcorn ready for production:
secret providers (builtin, Infisical, Doppler, Vault) with secrets frozen per revision, file logs of
the last ten revisions and their forwarding, edge statistics per domain, Apprise and Pushover
notifications, backups of volumes and PostgreSQL to a folder or S3 with preview seeds, `database`
resources (postgres) and manual TLS certificates with expiry alerts. The foundation S7
(`lot/s7-m5-foundation`) froze its contracts and set up every file the parallel lots AA, AB, AC, AD
and AE would otherwise all touch.

The security review asked by spec M5 (3.3) before the first release, its findings and the fixes
made, are in [security-review.md](security-review.md).

| Area             | What S7 provides                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| ---------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Contracts        | `secrets.ts` (providers, settings, bindings, `SecretProvider`, `SecretProviderRegistry`, `DeploymentSecretStore`, `secretRefsOf`), `observability.ts` (`LogStore`, `LogForwarder`, edge statistics), `notifications.ts` (channels, rules, `Notification`, `Notifier`), `backups.ts` (`BackupSource`, `BackupDestination`, policies, runs, `SeedPolicy`, `PreviewSeeder`, `validateCronExpression`), `certificates.ts` (`ManualCertificate`), their API bodies, the six M5 error codes, the `secrets` and `seed` steps, the M5 bus events and audit actions, `secretRef` and `mountPath` on variables, `deploy.secrets` of the agent, `database` executable for postgres. |
| Database         | Migration `20261226163505_production`: `secret_providers`, `secret_provider_bindings`, `deployment_secret_snapshots` (write-once, a trigger refuses UPDATE), `notification_channels`, `notification_rules`, `backup_destinations`, `backup_policies`, `backup_runs`, `seed_policies`, `manual_certificates`, `edge_stats_hourly`, `variables.secret_ref` and `mount_path`. One repository file per lot; `deploymentSecrets` (M5-B) and the variables with a `secretRef` are implemented, the others answer `NOT_IMPLEMENTED`.                                                                                                                                            |
| Core             | The `secrets` step after the snapshot: resolution per provider, write-once snapshot, a rollback reusing the frozen values, the agent receiving a resolver over the snapshot (`RuntimeContext.resolveSecret`). The `seed` step before the apply of a preview. `database` resources (postgres) build from `postgres:<version>`. Both steps run only when their dependency (`secrets`, `seeder`) is given.                                                                                                                                                                                                                                                                  |
| project-config   | Secret variables derive into `DeploymentSpec.secrets` (an environment variable, or a file with `mountPath`); a variable's `secretRef` replaces the builtin reference. A postgres database gets port 5432, a retained `data` volume, `PGDATA` and a `pg_isready` health check.                                                                                                                                                                                                                                                                                                                                                                                            |
| `apps/api`       | 501 routes of the five lots, each in its own module and service (`secrets/`, `observability/`, `notifications/`, `backups/`, `certificates/`), wired in the control plane and `routes/v1.ts`, with their rules in `authz/routes.ts`.                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `apps/agent`     | 501 routes for `AGENT_PATHS.deploymentLogs`, `edgeStats` and `edgeCertificate`, on optional `AgentService` methods.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| Workspaces       | `packages/secrets` (`@neotamia/ntacorn-secrets`: `./infisical`, `./doppler`, `./vault`, `./redact`), `packages/logs` (`./file`, `./forward`, `./access`), `packages/notify` (`./apprise`, `./pushover`), `packages/backup` (`./volume`, `./postgres`, `./destination/local`, `./destination/s3`, `./seed`, `./encryption`): typed stubs, one subfolder per implementation.                                                                                                                                                                                                                                                                                               |
| `test-utils`     | In-memory fakes: `createFakeSecretProvider` (`rotate`, `unavailable`), `createFakeSecretProviderRegistry`, `createMemorySecretStore`, `createFakeNotifier`, `createMemoryLogStore`, `createFakeLogForwarder`, `createMemoryBackupDestination`, `createFakeBackupSource`, `createFakePreviewSeeder`; the fake agent records the secrets it resolved. HTTP fakes on `./services`: `createFakeApprise`, `createFakePushover`, `createFakeLoki`, `createFakeOtlp`, `createFakeInfisical`, `createFakeDoppler`. `./minio`: `startMinio` (image pinned by digest, buckets created, container removed by `stop`) and `dockerAvailable`.                                         |
| Integrator files | Manifests of the four workspaces in both Dockerfiles, their `node_modules` volumes in `compose.yaml`, their Release Please components (`backup`, `logs`, `notify`, `secrets`), and the API and the agent depending on them. No new image.                                                                                                                                                                                                                                                                                                                                                                                                                                |

### M5 lots and file ownership

The root and integrator files stay the integrator's, and `packages/contracts` is frozen again:
additions go through a small `contracts:` change. S7 wrote the M5 schema; a lot that needs a change
adds its own migration on top of `dev` (never editing `20261226163505_production`), and the pilot
regenerates the later one if two lots collide. Ports and Compose projects follow spec M5 3.4 (AA:
`ntacorn-lotaa`, PostgreSQL 55590, Redis 56510, Vault 18710, Infisical 18711, fake Doppler 18712;
AB: `ntacorn-lotab`, 55600, 56520, fake Loki 18720, fake OTLP 18721, edge 18722 and 18723; AC:
`ntacorn-lotac`, 55610, 56530, fake Apprise 18730, fake Pushover 18731; AD: `ntacorn-lotad`, 55620,
56540, MinIO 18740 and 18741; AE: `ntacorn-lotae`, 55630, 56550, edge 18750 and 18751).

| Lot                       | Owns                                                                                                                                                                                                                                                                                                           | Provides                                                                                                                                                                                                          | Ready                                                                                                           | First step                                                                                                                                                                                                         |
| ------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| AA secrets                | `packages/secrets/**`, `apps/api/src/secrets/**`, `packages/database/src/repositories/secrets.ts`, `apps/agent/src/secrets/**` (tmpfs), the secret parts of `packages/runtime/docker` (emitter `secrets:`, adapter check) and of `packages/project-config/src/resolve.ts`, its CLI command and web pages       | `createInfisicalProvider`, `createDopplerProvider`, `createVaultProvider`, `createRedactor`, the builtin provider and the `SecretProviderRegistry` of the API, the tmpfs of M5-A, routes, CLI and UI              | Yes: the pipeline step, the snapshot store and the fakes exist                                                  | The builtin provider on `repositories.variables` behind a `SecretProviderRegistry`, given to `createDeploymentPipeline` as `secrets` with `repositories.deploymentSecrets` (`bootstrap.ts`), then `createRedactor` |
| AB logs and observability | `packages/logs/**`, `apps/api/src/observability/**`, `apps/api/src/control-plane/logs.ts`, `packages/database/src/repositories/observability.ts`, `apps/agent/src/logs/**`, `deploy/caddy/**` (JSON access log), `acorn logs --revision` and the stats page                                                    | `createFileLogStore`, `createLokiForwarder`, `createOtlpForwarder`, `createBatchingForwarder`, `createAccessLogAggregator`, the agent's `deploymentLogs` and `edgeStats`, hourly aggregates, the per-domain stats | Yes, with `createMemoryLogStore`, `createFakeLogForwarder`, `createFakeLoki` and `createFakeOtlp`               | `createFileLogStore` with rotation and `prune` on a temporary state directory, then `AgentService.deploymentLogs` and `LocalAgent.readDeploymentLogs` behind `GET /deployments/:deploymentId/logs`                 |
| AC notifications          | `packages/notify/**`, `apps/api/src/notifications/**`, `packages/database/src/repositories/notifications.ts`, the bus subscriber and its Redis queue, the `apprise-api` service of `compose.production.yaml` (proposed to the pilot), its CLI command and web pages                                            | `createAppriseNotifier`, `createPushoverNotifier`, `createNotifier`, rules and channels, retries and the burst guard (`NOTIFICATION_DEDUP_WINDOW_MS`)                                                             | Yes, with `createFakeNotifier`, `createFakeApprise` and `createFakePushover`                                    | `createAppriseNotifier` and `createPushoverNotifier` against `createFakeApprise({ port: 18730 })` and `createFakePushover({ port: 18731 })`, then the channel repository                                           |
| AD backups and seed       | `packages/backup/**`, `apps/api/src/backups/**`, `packages/database/src/repositories/backups.ts`, the database parts of `packages/project-config/src/{derive,bindings}.ts` (password, `DATABASE_URL`), the scheduler, the seeder wiring in `bootstrap.ts`, its CLI command and web pages                       | Sources, destinations, encryption, `createPreviewSeeder`, scheduling, retention, restore, the pre-deployment backup, postgres resources that start                                                                | Yes, with `startMinio`, `createMemoryBackupDestination`, `createFakeBackupSource` and `createFakePreviewSeeder` | `createS3Destination` on `Bun.S3Client` against `startMinio({ port: 18740, consolePort: 18741 })`, then `createVolumeSource` on the pinned busybox                                                                 |
| AE TLS                    | `apps/api/src/certificates/**`, `packages/database/src/repositories/certificates.ts`, `packages/edge/caddy/**` (`tls <cert> <key>` labels), `deploy/edge/**` (the certificate volume), `apps/agent/src/edge-certificates/**`, the daily expiry job, `acorn domain certificate` and the domain status in the UI | Upload and validation (`CERTIFICATE_INVALID`), delivery to the agent (`installManualCertificate`), Caddy labels, alerts at `CERTIFICATE_EXPIRY_ALERT_DAYS` through the notifications                              | Yes; alerts go through `createFakeNotifier` until AC merges                                                     | Validation of the PEMs with `node:crypto` (`X509Certificate`, `createPrivateKey`: key match, host coverage, dates) on a test CA made with openssl, then `manualCertificates.save`                                  |

Shared files: `apps/api/src/bootstrap.ts` gets one block per lot (AA the pipeline `secrets`, AD the
`seeder`, AB and AE the LocalAgent methods); `apps/api/src/authz/routes.ts` already holds every M5
rule, and a lot changes only its own; `apps/agent/src/service.ts` and `bootstrap.ts` get one line per
optional method, its code living in the lot's folder; the CLI command list and the web navigation
one line each. Lot AF (M5 acceptance) starts once AA to AE are merged.

### M5 contracts worth knowing

- **Secret references.** `SecretRef.provider` is `acorn` (`BUILTIN_SECRET_PROVIDER`, the encrypted
  variables, as in M1) or the id of a `SecretProviderConfig`; its `key` is relative to the provider's
  binding of the environment (its own, else its project's). A variable takes a `secretRef` instead of
  a value (`validateVariableInputs`), and `mountPath` mounts any secret as a file.
- **Spec secrets (M5-A).** `deriveDeploymentSpec` turns every secret variable into a
  `SecretMountSpec` keyed by its name, `target` `env` or `file`; `ServiceSpec.secrets` lists the keys
  and the service env holds clear values only. `secretRefsOf(spec)` also reads the env secrets of M1
  specs. The Docker emitter answers `UNSUPPORTED` for them until AA.
- **Frozen secrets (M5-B).** The `secrets` step resolves the refs, one `provider.resolve` call per
  provider, and writes them once with `DeploymentSecretStore.write` (values encrypted per deployment
  and key, version from the provider or `hmac:<16 hex>` from `SecretCipher.fingerprint`). A rollback
  reuses the frozen value of each key whose ref is unchanged. The agent gets
  `RuntimeContext.resolveSecret`, built on the snapshot; a RemoteAgent sends the values in
  `deploy.secrets` of the operation, never journaled. `GET /deployments/:deploymentId/secrets` shows
  the versions.
- **Seeds (M5-K).** The `seed` step calls `PreviewSeeder.ensureSeeded` before the apply of every
  preview deployment; the seeder answers `skipped` without a policy, for the database itself and once
  seeded. `seed_policies` hangs off the preview policy, the database named by its slug.
- **Database resources (M5-J).** `RESOURCE_TYPES_EXECUTABLE` adds `database`, for the engines of
  `DATABASE_ENGINES_EXECUTABLE` (`postgres`); the image is `databaseImage(spec)`.
- **Logs (M5-E, M5-F).** `deploymentLogPath` places the files; `LogStore.append` takes the
  `LogTarget` the forwarders label with (`ForwardedLogLine`). `LOG_RETENTION_DEFAULTS` and
  `LOG_FORWARD_DEFAULTS` hold the numbers of the spec.
- **Edge statistics (M5-G).** The agent reports `EdgeStatsMinute`; the control plane keeps
  `EdgeStatsHourly` per server, host and hour (aligned, checked by the database).
- **Notifications (M5-H).** Rules follow `NOTIFICATION_EVENTS`; `deployment.started` is the
  `deployment.status_changed` to `starting`, `agent.disconnected` a `server.status_changed` to
  `offline`, `preview.ready` its own bus event. `Notification.dedupKey` drives the burst guard. Lot AC
  follows the bus: another lot notifies by emitting its event, `backup.failed` (AD) or
  `certificate.expiring` (AE, once per threshold), and never calls the notifiers itself. The
  [notify README](../packages/notify/README.md) lists the burst key of each event.
- **Backups (M5-I).** `backupObjectKey` names the objects, `validateCronExpression` checks schedules
  (five fields or a macro, UTC), `backup_runs` allows one queued or running run per policy.
- **Manual certificates (M5-L).** `DomainAttachment.manualCertificateRef` is
  `manualCertificateRef(certificateId)`; the agent writes `manualCertificatePaths(id)` in the edge's
  volume (`MANUAL_CERTIFICATE_DIR`). Lot AE: `Domain.manualCertificateId`, the label
  `caddy.tls=<cert> <key>`, and the daily expiry job (`apps/api/src/certificates/expiry.ts`).
- **Timestamps.** `lastRunAt`, `nextRunAt`, `hour` and `lastSentAt` join `API_TIMESTAMP_KEYS`.

## Deviations from the spec (Écarts avec la spec)

1. **Queue on Redis (owner decision Q2)**: the spec body describes a PostgreSQL queue. Redis only
   dispatches ids (`DeploymentQueue` port); leases and statuses stay in PostgreSQL. `claim` is a
   conditional `UPDATE` by id guarded by the partial unique index (I4) and by revision order, so
   there is no `FOR UPDATE SKIP LOCKED`.
2. **`packages/api-client` instead of `packages/sdk`** (owner decision Q10). It now depends on the
   contracts and disables Eden's `parseDate` in favour of the `API_TIMESTAMP_KEYS` list.
3. **Local ports**: see the table above (the spec suggests 8080 and 8443 for the edge). PostgreSQL
   listens on 55460 inside its container too (`PGPORT`) so the devcontainer keeps working.
4. **S0 stubs** got their typed public API in S3: their types come from the contracts written in S1.
5. **Contract additions** beyond spec section 3: `Issue.severity` and `Issue.line`; codes
   `DOMAIN_NOT_FOUND`, `UNSUPPORTED`, `DEPLOYMENT_STATE_CONFLICT`, `NOT_IMPLEMENTED`,
   `INTERNAL_ERROR`; `AcornError`; `DeploymentStore`, `DeploymentQueue` and `DeploymentRecord`;
   `RESOURCE_TRANSITIONS`; shapes of `SecretRef`, `GitSource`, `PreviewInfo` and `ResourceBinding`
   (unspecified); data schemas of the port payloads for the M2 transport. The configuration engine
   types (`DeploymentContext`, `ResolveInput`, `DeriveInput`...) live in `contracts/config.ts`, not in
   project-config, so that `test-utils` depends on the contracts only (no workspace cycle). Shared
   enumerations sit in `common.ts` to avoid import cycles between contract files.
6. **`parseWith` fills defaults with its own `applyDefaults`**: `Value.Default` of TypeBox 1.4.12
   skips the values of a `Record` and throws on a `Record` with `additionalProperties: false`.
7. **Hostnames** need at least two labels (`localhost` alone is refused).
8. **`bootstrap()` is called by `index.ts`** once the instance settings give the `instanceId`
   (lot F); lot I passes it `ACORN_EDGE_CONTAINER` and the test-only `ACORN_GIT_ALLOW_FILE_URLS`.
9. **`StaticTokenAuthenticator` is already implemented** (listed under lot F): a token of at least
   32 characters from `ACORN_ADMIN_TOKEN` or `ACORN_ADMIN_TOKEN_FILE`, compared in constant time; no
   token means every `/api/v1` request is refused.
10. **API conventions chosen for the skeleton**: lists are `{ items: [...] }`; `DELETE` answers 202
    (cleanup goes through the runtime); `POST /projects` returns the project (its `production`
    environment is listed under it).
11. **Caddy is not a service of the root `compose.yaml`**: `acorn-caddy` is a custom image owned by
    lot C in `deploy/edge/compose.yaml`; the socle only reserves its port variables.
12. **The API image** installs Debian's `docker-cli`, `docker-compose`, `docker-buildx` and `git`
    (Docker 26.1, Compose 2.26, Buildx 0.13; Docker's own packages since NTA-89, see 57) for the
    in-process `LocalAgent`, and creates
    `/var/lib/acorn` for the worker state volume of `compose.production.yaml`.
13. **Release Please** lists every M1 package as a component, libraries included, so no lot edits it.
14. **The template todo UI is gone**: `apps/web` shows a placeholder home page and its e2e test only
    checks it.

### Found during the M1 integration (lot I)

Fixed in `lot/i-integration-m1`, see [docs/poc.md](poc.md) for the acceptance run:

15. **The Compose wrapper sent JSON**: `$` reached Compose interpolation unescaped. It now applies
    the YAML of `serializeCompose`, which doubles every `$`.
16. **Pending changes were always reported for a resource with a `paas.yaml`**: the effective
    configuration view resolved without the file. It now rebuilds the file fields from the active
    deployment's effective configuration (`paasFromEffectiveConfig`).
17. **`sourceRef.commitSha` is never written** by the pipeline: the view and a rollback (which skips
    the fetch step and so lost `ACORN_GIT_SHA`) now read the commit from the spec (`gitShaOf`).
18. **CLI commands added for the acceptance**: `project update --network-scope`, `resource create
--volume`, `resource delete` and `config <resource>` (effective configuration and pending changes).
19. **CI**: the integration job gets the Redis service the API integration tests require
    (`TEST_REDIS_URL`), and a `M1 acceptance` job runs `bun run test:acceptance --skip-checks`.

Left open, turned into tickets (20, 21, 22 and 24 resolved by lot J, `lot/j-m1-followups`):

20. **`process.ts` is duplicated** in `build/image`, `build/dockerfile` and `git/cli` (identical
    files). **Resolved (NTA-81)**: the dependency-free workspace `packages/process`
    (`@neotamia/ntacorn-process`) holds it; it depends on nothing, so the graph of spec 4.3 holds.
21. **`RuntimeAdapter.reconcile` is never called** (spec 4.4, lot B: at start). **Resolved
    (NTA-82)**: see "Reconcile at start" above. An incomplete desired state is sent as `partial`
    and removes nothing.
22. **`DeploymentContext` has no linked resources** (`ResourceSpec.bindings`, reported by lot E).
    **Resolved (NTA-83)**: see "Linked resources" above.
23. **Certificate status stays `pending`**: nothing updates `DomainAttachment` certificate metadata
    from Caddy, so `acorn domain list` never shows `active`.
24. **`activeSpecHash` disappears during a `recreate` deployment**: the previous deployment is
    superseded when the runtime starts, so `pendingChanges` is true until the new one is active.
    **Resolved (NTA-85)**: the effective configuration view compares with
    `DeploymentHistoryRepository.findCurrent`, the deployment that recreate superseded, until the
    new one is active.
25. **The ACME run on a public host is not automated** (Q5): `docs/poc.md` describes the manual run.

### Found during lot J

26. **The desired runtime state is wider than "active"**: besides the active deployments it keeps
    those the runtime is applying (`starting`, `verifying`, whose lease may still be valid after a
    quick restart) and the last deployment of a `stopped` resource, whose stopped containers stay.
    Otherwise reconcile would remove them as orphans.
27. **Contract additions** (all additive): `AgentClient.reconcile`, `DesiredRuntimeState.partial`,
    `DeploymentContext.linkedResources` and `LinkedResource`, `EffectiveConfig.bindings` and
    `ResolvedBindingSchema`.
28. **The acceptance Compose projects can be moved** (`POC_COMPOSE_PROJECT`,
    `POC_EDGE_COMPOSE_PROJECT`), so that parallel runs on one daemon never share a project.

### Found during the M2 foundation (S4)

29. **`CertificateProbeResult`, not `CertificateStatus`** (spec M2 3.2): the M1 contracts already give
    that name to the stored status. `acorn domain list` reads the stored status, so criterion 7 shows
    `valid` where the spec says `active`, unless lot N displays the probe state.
30. **API body names follow `api.ts`**: `CreateServerSchema`, `UpdateServerSchema`,
    `CreateServerResultSchema` (which also returns `expiresAt`), `RotateJoinTokenResultSchema`,
    `ServerListSchema`, without the `Body` suffix of the spec.
31. **The server label is `re.neotamia.acorn.server`**, under the M1 label prefix, not `acorn.server`.
32. **`LOCAL_SERVER_ID` is a constant**, not an id generated by the migration: the column default and
    every label can use it without a lookup. The migration adds `server_id` with that default and
    `NOT NULL` in one statement, which fills the existing environments the same way as an `UPDATE`
    followed by `SET NOT NULL`.
33. **Contract additions beyond spec M2 3**: `BuildRequest.repository`, `AgentBuildContext`,
    `AGENT_PATHS` and `AGENT_JOIN_PATH` (with `GET /v1/health` and `POST /v1/certificates/probe`, whose
    paths the spec leaves open), `StartOperationResult`, `OperationParams`, `OperationEventsQuery`,
    `DeployResult`, `OPERATION_RESULT_SCHEMAS`, `validateStartOperation`, `RemoveResourceBody`,
    `AgentLogsQuery`, `CertificateProbeResponse` (`{ items }`), `InstalledCertificate` (answer of
    `PUT /v1/certificate`), `certificateStatusOf`, `canTransitionServer`, `controlPlaneSubject`,
    `agentSubject`, the transport defaults (`DEFAULT_HEARTBEAT_MS`, `JOIN_TOKEN_TTL_MS`...),
    `isOnServer`, `withServerLabels`, `withServerState`, `ServerJoinToken` and
    `DeploymentContext.server`.
34. **Resolved by lot K.** The runtime does not filter on the server label yet (I25): the LocalAgent labels what it
    applies, but `createDockerRuntime` has no server option, so its reconcile and removals still
    filter on the instance only. `packages/runtime/docker` has no owner in M2: lot K, its first user,
    should add an optional `serverId` option there, with the pilot's approval. The LocalAgent passes
    the reconcile state as lot J wrote it; networks recreated without the label still belong to the
    local server.
35. **Resolved by lot M.** `serverId` on environments answers 501 for any server but the local one until lot M: remote
    servers cannot be created yet. `Environment.serverId` is optional in the schema (additive) and
    always returned by the API.
36. **Resolved by lot M.** `DeploymentContext.server` is declared, not filled: platform hostnames are computed by the API
    when a resource gets exposed (`platformHost` in `control-plane/catalog.ts`), not by project-config.
    Lot M fills the field and uses `server.baseDomain` there (M2-F).
37. **Repositories**: beyond the signatures, `joinTokens.issue` is implemented (a rotation revokes the
    unused tokens of the server) so `consume` can be tested. The active deployments per server are
    left to lot M, as an extension of lot J's `desiredRuntimeState`.
38. **The pipeline resolves the agent at the start of the build step**, after resolve (spec M2 4.2):
    an offline server fails there with `AGENT_UNREACHABLE`, after the control plane fetch. Image builds
    go through `agent.build` too.
39. **Resolved by lot M.** API configuration not added: `ACORN_LOCAL_AGENT`, `ACORN_CA_DIR`, `ACORN_PUBLIC_URL`,
    `ACORN_AGENT_HEARTBEAT_MS` and `ACORN_AGENT_REATTACH_TIMEOUT` belong to lot M (`env.ts`,
    `.env.example`). The provisional registry ignores `ACORN_LOCAL_AGENT`.
40. **Images**: `api` and `agent` share a `docker-runtime` stage; `api` gains openssl for the instance
    CA, and the dev image gains it for the transport tests. `apps/agent` has no `dev` script nor
    `nook.toml`: it needs a join and mTLS, so `bun run dev` is unchanged.
41. **HTTP 502** (`AGENT_REJECTED`) joins the API's `ERROR_STATUSES` and route responses.

### Found while merging the M2 lots (K, L, M, N)

42. **Agent mTLS server on `node:https`** (lots K and L): `Bun.serve` verifies the client chain but
    does not give the certificate to the handler, so the CN check of I23 is impossible there.
    `serveMtls` (transport-mtls) wraps `node:https`, answers 403 `FORBIDDEN` on another CN and
    streams SSE; `reload` serves certificate renewal. Clients use Bun's `fetch` through `mtlsFetch`.
43. **SSE liveness**: the agent sends `: ping` every 15 s; `createRemoteAgent` reconnects with
    `after=<seq>` after 60 s of silence (`streamIdleTimeoutMs`). An agent restart loses its in-memory
    operations: a resume gets `OPERATION_NOT_FOUND`, mapped to `INTERRUPTED`.
44. **Agent error mapping**: a problem document from the agent becomes `AGENT_REJECTED` with
    `agentCode` in `details`; the `error` entry of an operation journal keeps its own code.
45. **Renewal and `status` live on `RemoteAgent`**, not on the `AgentClient` port
    (`createCertificateCsr`, `installCertificate`); the API types them as `RemoteAgentConnection`.
    **Resolved (NTA-91)**: `AgentClient` has the optional pair (additive); `RemoteAgentConnection`
    stays in the API for `close()`, and only makes the pair required. `status` stays on
    `RemoteAgent`.
46. **Join order**: the API checks the token, signs the CSR, then consumes the token atomically
    (I22), so a transient 5xx leaves it usable for the agent's retry; a 401 stops the agent. A node
    already registered may join again with a new token, which replaces the pin. The CSR CN is
    `agent:<endpoint host>` (or `agent:joining`): the CA imposes `agentSubject(slug)`.
47. **Certificate events**: the poll publishes the existing `certificate.status_changed`, only when
    the stored status changes, not a new `certificate.updated`. The probe does not verify the chain on
    purpose; another name gives `failed`, an aborted handshake `pending`.
48. **Server lifecycle**: `removing` is never stored (removal is refused while environments use the
    server, then the row goes at once). `ACORN_LOCAL_AGENT=false` moves the local server `offline`.
    I20 also counts `queued` deployments.
49. **Reconcile when a server comes back `online` is repair only** (`partial`): the worker runs at
    that time and a deployment being applied would look orphaned. Orphans of a remote server are
    removed at API start only.
50. **Platform domains** follow `servers.baseDomain` when an environment moves to another server;
    changing the base domain of a server or of the instance does not rename attached domains (as in M1).
51. **`notBefore` is not backdated** in issued certificates: clock skew between nodes may reject a
    fresh certificate. openssl 3.0 or later is required (keys go through stdin). **Resolved
    (NTA-90)**: `signCsr` and `issueClient` sign with `openssl ca` and explicit `-startdate` and
    `-enddate`, notBefore 5 minutes back (`CERTIFICATE_BACKDATE_MS`), the expiry still `days` from
    now. `x509 -not_before` would need OpenSSL 3.4.
52. **CLI and web**: `acorn domain list` stays per resource (no instance-wide route) and shows the
    stored status (`valid`). The server views have their own Playwright config against fakes
    (`apps/web/playwright.config.ts`, run in the Browser E2E job).
53. **`database/errors.ts`** maps `ON DELETE RESTRICT` violations (`23001`) to a conflict, so
    `projects.remove` and `servers.remove` no longer answer 500.

### Found during the M2 acceptance (lot O)

54. **The agent joins through a relay in the acceptance**: a container of the DinD node cannot reach
    the host loopback where the API listens, so the script forwards only `POST /api/v1/agents/join`
    from the node network gateway (`ACORN_PUBLIC_URL`). A real node reaches the public URL directly.
55. **`deploy/edge/compose.yaml` hard-codes the `acorn-platform` network**: the acceptance runs its
    local edge from `tests/poc/m2/compose.yaml` on `acorn-platform-m2`. To make configurable, as in
    `deploy/agent`. **Resolved (NTA-87)**: `ACORN_PLATFORM_NETWORK` (default `acorn-platform`). The
    M2 acceptance starts its local edge from `deploy/edge/compose.yaml` as shipped (Compose project
    `<M2_COMPOSE_PROJECT>-edge`), and its criterion 9 moves the M1 run's network too.
56. **`ACORN_JOIN_TOKEN` has no `_FILE` variant** in `deploy/agent/compose.yaml`: the spent token stays
    visible in `docker inspect`. **Resolved (NTA-88)**: `ACORN_JOIN_TOKEN_FILE` wins over
    `ACORN_JOIN_TOKEN`, read once at start, never logged; Compose mounts it as a secret (the file must
    be readable by uid 1000). The M2 acceptance joins that way and checks `docker inspect`.
57. **The agent image ships Debian's Docker CLI 26.1** (API 1.45): it would break against a daemon
    that raises its minimum API version above 1.45. **Resolved (NTA-89)**: the `docker-runtime`
    stage installs `docker-ce-cli` 29.10.2 (API 1.57), `docker-compose-plugin` 5.8.1 and
    `docker-buildx-plugin` 0.39.1 from Docker's APT repository, pinned, with its key checked against
    the published fingerprint in a throwaway stage (no gpg in the images). Since lot J9 (224) the two
    plugins are rebuilt from source instead of installed from APT.
58. **CLI `resource restart` and `resource stop`** were added by lot O (criterion 4).

### Found during lot J2 (M2 follow-ups)

59. **The `api` image did not build**: `packages/agent-client` types its calls with the agent's
    `dist/index.d.ts`, which the `api-build` stage never built (TS2307 on `dev`). It now builds the
    agent first.
60. **The CA certificate itself is not backdated**: `req -x509` has no start date in OpenSSL 3.0. It
    is created once, at the first start of the instance, usually long before a node joins.
61. **M2 acceptance names**: the images default to `<M2_COMPOSE_PROJECT>/agent:local` and
    `.../acorn-caddy:local`, so that parallel runs never share a tag; `M2_EDGE_COMPOSE_PROJECT`
    moves the local edge's project. The M1 acceptance reads `ACORN_PLATFORM_NETWORK` for its
    criterion 1 and builds the edge under `ACORN_CADDY_IMAGE`.

### Found during the M3 foundation (S5)

62. **API bodies live in `git.ts`**, like the servers' in `servers.ts`, and follow the `api.ts` names
    (`PutRepositoryLinkSchema`, `CreateDeployTriggerSchema`, `PutPreviewPolicySchema`...).
63. **Contract additions beyond spec M3 3**: `CommitShaSchema`, `GitRepository`, `GitAppCredentials`,
    `GitApp.ownerLogin`, `GitCloneCredential`, `GitWebhookRequest`, `ExternalDeploymentStore`,
    `ExternalDeploymentState` (the GitHub states) and `ReportedDeploymentState`, `Preview` and
    `PreviewState`, `PendingTrigger.triggerId`, the defaults (`DEFAULT_PREVIEW_TTL`,
    `PENDING_TRIGGER_TTL_MS`, `CI_POLL_INTERVAL_MS`, `WEBHOOK_DELIVERY_RETENTION_MS`, `PREVIEW_URL_ENV`),
    `GITHUB_APP_PERMISSIONS` and `GITHUB_APP_EVENTS`, `shortRefName`, `previewEnvironmentSlug` and
    `previewEnvironmentName`, `GitHubAppManifestSchema`, `GitAppManifestResult` (with `state`),
    `GitHubWebhookHeadersSchema`, `VariablesQuery`, `SourceFetchContext`, and a `cause` on
    `trigger.dropped` and `preview.destroyed`.
64. **Fork approval is a pending trigger** waiting for `approval` (I34), not a new table: approving moves
    it to the CI gate. The CI event of `NormalizedGitEvent` also carries its `source` and `name`.
    Since NTA-114 the approval names the reviewed head (`{ headSha }` in the body, `--sha` in the
    CLI): a newer head answers `CONFIG_CONFLICT` and waits for an approval of its own. Since NTA-115
    a commit that no branch or tag holds (GitHub serves any pull request head by its SHA) is fetched
    for a `pull_request` deployment, or once one of the project ran it; a manual deployment of it
    otherwise fails with `PREVIEW_FORK_NOT_APPROVED` (`SourceFetchContext.allowCommitOutsideRefs`).
65. **`RepositoryLink.installationId` is the GitHub installation id**, a foreign key on
    `git_installations.installation_id`. Links cascade when the installation or the App goes; the
    resource keeps its `GitSource`, whose `repositoryLinkId` then fails with `REPOSITORY_NOT_ACCESSIBLE`.
66. **`DeployTrigger.environmentId` is the resource's environment**: a resource lives in one environment,
    so the API defaults to it and refuses another. Triggers are unique by resource, kind and pattern.
67. **The manifest callback is outside the admin guard** (the spec lists it with the admin routes): a
    browser redirect carries no bearer token. Where Q keeps the single-use state (Redis, one hour) is
    its choice.
68. **No per-server preview domain**: the preview base domain of M3-G is the existing
    `InstanceSettings.previewDomain`; a server override would need an additive `servers.preview_domain`.
69. **Core and git-cli changed** (no M3 lot owns them): `GitCredentialPort` in the pipeline and
    `SourceFetchContext.credential` in the git-cli fetcher, so Q only wires the provider.
70. **Variables**: the scope key now includes the profile and the repository filters on it;
    `?profile=preview` answers 501 until Q checks the template environment.
71. **Problem codes are typed as `string`** in the API's error handler: the union of every error code,
    repeated in each route's error type, pushed the App declarations past TS7056 once the M3 routes
    joined. Routes already declared `ApiProblemSchema`, whose `code` is a string.
72. **The fake GitHub** is on its own entry (`./github`) so the in-memory fakes never load Elysia; it
    serves clones over `file://` rather than HTTP, files only in `contents` (no directory listing),
    check runs and the combined status but no check suites, and accepts a JWT whose `iss` is the App id
    or its client id. Its private key is PKCS#1, as GitHub's.
73. **The fake provider** reads the normalized events themselves from a signed body
    (`provider.request(events)`), and answers `success` for a commit without a CI state.
74. **Repositories left to Q** are typed proxies that throw `NOT_IMPLEMENTED`, so `createRepositories`
    keeps its shape.

### Found while merging lot P (GitHub provider)

75. **App JWT**: `exp` is 9 min from now (10 min after the `iat` backdated by 60 s); `iss` is the App id as a string.
76. **Clone token** (lot P): scoped to the linked repository only, read-only (`contents`, `metadata`), cached apart from the installation token.
77. **GitHub error mapping**: 401 on the App JWT gives `GIT_APP_NOT_CONFIGURED`; 403, 404 or 422 on an installation call give `REPOSITORY_NOT_ACCESSIBLE`; 5xx, 429 after retries and network errors give `INTERNAL_ERROR` with `retryable: true` (the contract code `GIT_PROVIDER_UNAVAILABLE` now exists for it); a `Retry-After` above the cap (60 s) fails at once.
78. **CI rule** (`src/ci.ts`): failure wins over pending, otherwise success; no CI at all is a success; `neutral` and `skipped` count as success, `stale`, `action_required` and a missing conclusion as failure; above 1000 check runs the state stays `pending`.
79. **`readFile` paths** are relative to the repository root (the caller adds `link.path`); a 404 checks the repository to tell an absent file from an unreachable repository; a file above 1 MB is `UNSUPPORTED`. A pull request whose `head.repo` is null (deleted fork) counts as a fork.
80. **Reporter**: `started` is idempotent and records `pending`; an update to the recorded state is skipped; `auto_inactive` keeps GitHub's default, so a success makes older deployments of the environment inactive.
81. **Fake GitHub gaps** (lot P): scoped token requests, the `auto_merge`, `required_contexts` and `task` fields of deployments, request headers, rate-limit headers in `failNext` and check-run pagination are not modelled; those cases are covered by unit tests only.

### Found while merging lot R (Git CLI and web)

82. **`acorn git app setup` writes a self-submitting page** (`~/.acorn/github-app-manifest.html`, mode 0600): GitHub's manifest flow needs a form POST, not a URL. The `state` is in that page and in `--json`, never in the text output.
83. **`acorn trigger add` has no `--env` of its own**: a trigger deploys its resource's environment (deviation 66), so `--env` stays the global option that locates the resource.
84. **`acorn preview policy` reads, patches and writes back** the whole policy (`PUT` replaces it); `--basic-auth <user>` without a file keeps the stored password of the same user. Extra options: `--org` and `--name` on setup, `--installation` on link, `--disabled` on trigger add, `--no-basic-auth` and `--require-ci|--ignore-ci` on the policy.
85. **Route expectations of the CLI and web** (lot R, for lot Q): a missing repository link is a 404 other than `RESOURCE_NOT_FOUND`; a missing App answers `GIT_APP_NOT_CONFIGURED`; `GitAppManifestResult.url` carries `?state=`. Optional contract additions proposed: `VARIABLE_PROFILES`, `GitApp.installUrl`, `RepositoryLink.htmlUrl`, `Preview.pullRequestUrl`.

### Found while merging lot Q (Git API, triggers and previews)

86. **Manifest `state`** is single-use, kept one hour in Redis, only its SHA-256 stored. Webhooks go HMAC check, then `record`, then 202, then a dedicated Redis list read by a Git worker (`release` when queuing fails).
87. **`PREVIEW_URL`** is set by project-config's `derive` for exposed resources only, as the resource's own URL: a worker in a preview gets none.
88. **Preview creation** happens when its first trigger fires; only the template's repository-linked resources are copied (with links, platform domains, variables re-encrypted for the new scope, bindings and the basic auth bcrypt hash, copied once). A binding to a resource left out is dropped; a resource linked to the template later is not deployed in existing previews.
89. **Forks** wait for an approval on every new head; when the preview limit is reached an automatic trigger switches to `waitingFor: approval` and `approve` answers 409 while the project is full; an approval expires after the policy TTL. `PREVIEW_FORK_NOT_APPROVED` is unused. The git-cli clone did not fetch `refs/pull/*` (resolved in 92).
90. **Reporting**: a cancelled or stopped deployment is reported `inactive`; a deployment uses the exact commit SHA as its GitHub `ref`; `GIT_PROVIDER_UNAVAILABLE` and retryable `INTERNAL_ERROR` keep a trigger waiting.
91. **Missing contracts** (additive, proposed by lot Q): `PreviewInfo.fork`, `PendingTrigger.headRef` or `PreviewInfo.headBranch`, and the `REPOSITORY_LINK_NOT_FOUND`, `TRIGGER_NOT_FOUND`, `PREVIEW_NOT_FOUND` codes (generic `NOT_FOUND` until then). Migration `20261225225024_enterprise_installations` accepts the `Enterprise` account type.

### Found during the M3 acceptance (lot S)

92. **A fork's head was unreachable**: `git clone` brings branches and tags only, while GitHub keeps
    a pull request head at `refs/pull/<n>/head`. **Resolved**: the git-cli fetcher fetches a full SHA
    that the clone did not bring (`fetchShaArgs`), which GitHub serves for any reachable commit.
93. **Deployments carried the commit, not the ref**: `sourceRef.ref` was the commit SHA for every Git
    trigger (spec M3 5 has `{ ref, commitSha }`), so a tag's deployment did not show `v1.0.0`.
    **Resolved (NTA-92)**: a Git trigger records the full ref it matched (`refs/heads/main`,
    `refs/tags/v1.0.0`, `refs/pull/3/head`) and the exact commit in the existing `source_ref` JSONB
    (no migration, no contract field added); the pipeline fetches `commitSha` when it is set, and
    GitHub deployments still name that commit. `acorn status <resource>` shows `v1.0.0@<sha>` in its
    `SOURCE` column, the web `<url>@v1.0.0 (<sha>)`. The acceptance still matches GitHub deployments
    through `payload.deploymentId`.
94. **A preview was `active` before its first deployment ended**: `acorn preview list` showed no URL
    until the copied resource had its domains. **Resolved (NTA-93)**: the additive `PreviewState`
    `deploying` covers a preview whose environment exists while none of its deployments has been
    activated, and `Preview.url` is given only from that activation on. The CLI (`acorn preview
list`, `approve`) and the web badge know the new state. A preview whose first deployment failed
    stays `deploying` until a later one is activated.
95. **The bus events of M3 were not logged** (`trigger.dropped`...): the acceptance proved a dropped
    trigger by a later CI success on the same commit that deploys nothing. **Resolved (NTA-94)**:
    `logGitEvents` (`apps/api/src/git/events.ts`) writes one line per `git.event.received`,
    `trigger.pending`, `trigger.fired`, `trigger.dropped`, `preview.created` and `preview.destroyed`,
    under the event's name, with fields picked one by one (ids, `ref`, `commitSha`, `reason`,
    `waitingFor`, `cause`, `pullRequest`, `gitEvent` for `X-GitHub-Event`), never a payload. The
    acceptance now also reads `trigger.dropped` (cause `ci_failed`) and `preview.destroyed` (cause
    `expired`) in the API log.
96. **Acceptance names** (spec M3 6.4): criterion 9 replays M1 through `acorn-caddy-m3` and M2 in the
    Compose projects `ntacorn-m3-m2*` on ports 18620 to 18627, its edge `acorn-caddy-m3-m2`.

### Found during the M4 foundation (S6)

97. **API bodies live in `auth.ts`**, like the servers' and Git ones, and follow the `api.ts` names
    (`CreateInvitationSchema`, `CreateApiTokenResultSchema`, `UpdateUserSchema`...).
98. **Contract additions beyond spec M4 3**: `OrganizationSchema`, `DEFAULT_ORGANIZATION_ID` and its
    slug, `ORGANIZATION_ROLES`, `PROJECT_ROLES` and `ROLES`, `ProjectRoleConditions`,
    `PrincipalProjectRole`, `AuthzSubject` and `AuthzTarget`, `CAPABILITY_SUBJECTS`, the subjects
    `Deployment`, `ApiToken` and `AuditEvent` (absent from the table of spec M4 2, needed to guard
    deployments, a user's own tokens and the audit log), `InstanceAuthSettings` and `auth` on the
    instance settings, `AuthConfig`, `BootstrapOwner`, `CurrentPrincipal` (`GET /users/me`),
    `InvitationPreview`, the device flow bodies, `InvitationRecord` and `ApiTokenRecord`,
    `API_TOKEN_SCOPES`, `AUDIT_ACTIONS`, `AuditQuery`, `Principal.tokenId`, `Project.orgId`, and
    `lastUsedAt` and `acceptedAt` in `API_TIMESTAMP_KEYS`.
99. **The audit actor is not the whole Principal** (spec M4 2): `AuditActor` keeps `subject`, `kind`
    (or `anonymous` before authentication), `userId`, `orgId` and `tokenId`, stored as plain columns
    without foreign keys so that the trail outlives users and tokens. Scopes and roles change and are
    not evidence of what happened.
100.  **`UNAUTHENTICATED` joins `UNAUTHORIZED`** (both 401): the M1 to M3 clients dispatch on
      `UNAUTHORIZED`, which the guard still answers. Moving the guard to `UNAUTHENTICATED` is left to U
      and V, together with the web and the CLI. `FORBIDDEN` already existed.
101.  **HTTP 410** (`INVITATION_INVALID`) joins `ERROR_STATUSES`, but only the invitation routes declare
      it (`invitationResponses`): each status repeated on every route weighs on the App declarations
      (deviation 71).
102.  **Better Auth tables written by hand** from the schema Better Auth 1.7.32 generates for Drizzle
      (its CLI is the separate `@better-auth/cli`, not approved): timestamps with time zone, UUID ids
      generated by PostgreSQL (`generateId: "uuid"`), the index names of this schema, and the plugin
      tables named `auth_two_factor` and `auth_passkey`. Better Auth's Drizzle schema check reports no
      difference for the configuration given above.
103.  **Project slugs stay unique on the instance**, not per organization: Docker names and platform
      hostnames derive from them.
104.  **`project.tags` has no column yet**: `AuthzSubject.project.tags` is accepted and absent until a
      `projects.tags` column is added (additive, through U), so the tags condition can only be unit
      tested in M4.
105.  **ABAC conditions are stored on project roles** (`project_roles.conditions`, JSONB checked against
      `ProjectRoleConditionsSchema`); organization roles carry none.
106.  **API token revocation deletes the row** (no `revokedAt`), and `verify` tells `expired` from
      unknown so that U can answer `TOKEN_EXPIRED`. Scopes are capabilities or `*`, which narrow the
      user's own rights.
107.  **Invitations**: one pending invitation per organization and lowercased email (partial unique
      index), the project roles granted on acceptance stored with it (`project_roles` JSONB),
      `accepted_by` set null if the user goes.
108.  **`audit_events` is append-only** through a trigger that refuses UPDATE (`audit_events_immutable`);
      DELETE stays allowed for a retention purge.
109.  **Instance auth settings** live in `instance_settings.auth` (JSONB), patched in one statement with
      `||`, read back through `InstanceAuthSettingsSchema` and defaulted for older rows.
110.  **Repositories**: `organizations` and `apiTokens` are implemented (`generateApiToken`,
      `hashToken`, `isApiTokenSecret` exported); `memberships`, `projectRoles`, `users`, `invitations`
      (U) and `auditEvents` (V) are typed proxies that throw `NOT_IMPLEMENTED` (`notImplemented` moved to
      `repositories/support.ts`).
111.  **Routes beyond spec M4 4.2**: `/auth-config`, `/bootstrap`, `/users/me`,
      `/users/:userId/project-roles`, `/invitations/inspect`, `/invitations/accept` and the device flow
      under `/tokens/device`. Users and invitations share `routes/users.ts` (U); the public routes are in
      `auth/routes.ts`, registered before the guard. `/auth/*` reads no body (`parse: "none"`) and
      delegates to `AuthService.handle(request)`, where U puts Better Auth's `auth.handler`.
      `GET /users/me` already answers for principals without a user (the administrator token).
112.  **Route modules and `principalPlugin`**: the guard of `v1.ts` now derives `principal` through the
      named plugin (Elysia 2 scope `"plugin"`) shared with the lot modules, instead of an inline
      `derive`. The behaviour is unchanged.
113.  **`bun run deps:check` compares copies by what they link to**: Better Auth's optional `vue` peer
      resolves TypeScript 7 in the API while the web resolves the TypeScript 6 alias, so Bun keeps two
      copies of the same Vue. Copies that differ only by their TypeScript now count once; any other
      difference (such as a Drizzle copy resolving `zod`) still fails.
114.  **`packages/permissions`**: role inheritance, `toAbilitySubject` and `createAuthorizer` are real;
      `defineAbilityFor` is the stub. It builds for the browser like the contracts, since `useCan` uses
      it. The API and the web depend on it already, so V changes no manifest.
115.  **`useCan` is a stub that allows everything** (`apps/web/app/composables/useCan.ts`): the API
      decides anyway, and the pages of W and X keep showing their actions until V.
116.  **Ports of S6**: Compose project `ntacorn-s6`, PostgreSQL 55550, Redis 56470; the pilot moved the
      test API from 18620 (spec M4 4.5, now used by the M3 acceptance) to 18695. S6 starts no API
      listener in its tests.

### Found during lot J3 (M3 follow-ups)

117. **Criterion 9 of the M3 acceptance takes `M3_M2_*` overrides** for the ports, edge container and
     platform network of its M2 run (see [docs/git.md](git.md)), so that two M3 runs can share a
     Docker engine. The defaults are unchanged.
118. **A deployment is `active` a moment before its resource is `running`**: the pipeline activates the
     deployment, records the event, then sets the resource status. The window is one statement and
     the deployment stays the source of truth, so the order is kept; the integration test
     `runs to active` now waits for both.

### Found while merging lot Y (install.sh)

119. **`install.sh` uses the in-process `LocalAgent`**: an agent container on the same host would need an mTLS join, hence an authenticated user, which does not exist at install time.
120. **Image tags**: api, web and caddy share one tag (default `sha-<commit>` in a clone); `latest` is refused. The OCI workflow does not publish `ntacorn-caddy` yet, and only amd64 images (the script accepts arm64). Publishing needs the owner.
121. **`compose.production.yaml` holds the whole instance** (API, web, PostgreSQL, Redis, `acorn-caddy`): do not also start `deploy/edge` on that host. `acorn-platform` gets a fixed subnet (`ACORN_PLATFORM_SUBNET`, default `172.30.250.0/24`), trusted by `ACORN_TRUSTED_PROXIES`. Three DNS records are needed: web, `api.<host>` and a wildcard for `apps.<host>`.
122. **`uninstall` without `--purge`** leaves deployed apps running but unreachable without the edge; `--purge` removes them by instance label and needs the API running.

### Found while merging lot U (authentication)

123. **Better Auth errors** keep their `{ code, message }` shape under `/api/v1/auth`, not RFC 9457. Its origin and CSRF checks are forced on (`disableOriginCheck: false`): Better Auth skips them when `NODE_ENV` is `test` or `TEST` is set, which made the CSRF test fail in CI only.
124. **GitHub sign-in uses a dedicated OAuth App** (environment variables), not the M3 App, whose manifest does not declare that callback. GitHub Enterprise and the fake provider go through generic OAuth. Google and Microsoft are configured and listed but their full flows are not tested (fixed endpoints).
125. **Mandatory second factor for admins** requires an active TOTP or passkey, checked on each request: Better Auth asks for TOTP on password sign-in only, so an owner or admin whose second factor is a passkey and not TOTP must sign in with the passkey: a password sign-in answers `PASSKEY_REQUIRED` (403) after the password check (security review). `TWO_FACTOR_REQUIRED` (401) on v1 routes, for API tokens too (NTA-108); the Better Auth routes stay reachable to enable it. A provider sign-in (GitHub, Google, Microsoft, OIDC) no longer stands for the second factor (NTA-110): a TOTP user goes to `/auth/two-factor` with Better Auth's pending sign-in cookie, a passkey user back to `/auth/login?error=PASSKEY_REQUIRED`; implicit linking by email needs an address both the provider and the instance verified.
126. **Device flow** codes are hashed in `auth_verification` (not Redis), without `slow_down`; the issued token defaults to scope `*`, 90 days. Bootstrap mutual exclusion and rate limits are in process memory: one API instance is assumed.
127. **Mail** goes through a small built-in SMTP client (STARTTLS, TLS, AUTH PLAIN): no mail dependency is approved. `install.sh` does not mount the provider client secrets nor the SMTP password yet (NTA-95). **Resolved (NTA-95)**: see 199 and [Sign-in providers and mail](install.md#sign-in-providers-and-mail).
128. **Only an owner (or the admin token) grants `owner`.** Without `BETTER_AUTH_SECRET`, sign-in is off (`/auth/*` answers 422 `UNSUPPORTED`) and the admin token keeps working. Contracts added: `RATE_LIMITED` (429), `ProjectTagsSchema` and `Project.tags` (migration `20261226122204_project_tags`).

### Found while merging lot V (permissions and audit)

129. **The guard runs in Elysia's transform phase**, before validation (in Elysia 2 `beforeHandle` and `derive` run after it): one rule per route in `apps/api/src/authz/routes.ts`, a route without a rule answers 403, and a test enumerates the routes. CASL's any-action wildcard is renamed so `manage` does not imply `deploy` or `terminal`.
130. **ABAC conditions narrow write actions only**: reading follows the project role (a preview-only deployer still sees production); organization roles carry no condition. Grants chosen where the spec is silent: `manageInstance` is owner-only, every user reads the instance settings and manages their own tokens, project admins read the GitHub App, cancel and rollback are `deploy`, approving a preview is `deploy` on a preview environment.
131. **`GET /projects` is filtered in place** by an `onAfterHandle` hook; unknown ids give the route's 404 to organization admins and 403 to project members. The guard's audit records the socket IP (U's own events honour `ACORN_TRUSTED_PROXIES`).

### Found while merging lot W (core UI)

132. **TOTP setup shows the `otpauth://` link and the secret**, no QR code (it would need a dependency). Passkeys use the browser WebAuthn API directly (`lib/webauthn.ts`) and Better Auth is called with plain `fetch` (`lib/auth-client.ts`). The administrator token stays available on the login page as a collapsible section.
133. **`useApiData` sets a custom `getCachedData`**: without it Nuxt 4 clears data shared by two pages when the first unmounts. `useApi` sends cookies (`credentials: "include"`).

### Found while merging lot X (operations UI, palette, terminal)

134. **The terminal has two `.use` lines in `v1.ts`**: the WebSocket `/api/v1/terminal` sits before the guard (a browser sends no Authorization header on a WebSocket; it authenticates with the single-use signed session in its first frame), the `POST /resources/:id/terminal` after it (capability `terminal`, audited `terminal.opened`).
135. **`docker exec` is duplicated** in `apps/agent/src/terminal/docker.ts` and `apps/api/src/terminal/docker.ts`: the Engine client of `runtime/docker` is internal to that package. **Resolved (NTA-96)**: `createDockerTerminals` (and its `createByteQueue`) is exported by `@neotamia/ntacorn-runtime-docker` (`src/exec`), which both apps use; their copies are gone.
136. **Terminal sessions are in memory** with a per-process signing key (several API replicas would need session affinity); idleness counts input only (keystrokes, resizes), so an untouched `top` still closes after 15 min.
137. **GitHub manifest from the UI**: the web rewrites `redirect_url` to `/git/callback`, which forwards `code` and `state` to the API; the CSP `form-action` allows `https://github.com` (a GitHub Enterprise origin must be added).
     **Resolved (NTA-98)**: `form-action` allows the origin of `ACORN_GITHUB_WEB_URL` instead, through
     the web's server runtime config `githubWebUrl` (`NUXT_GITHUB_WEB_URL` in a built image), else
     `https://github.com` (see 207).
138. **Lot X keeps its own `useAction` and `OpsConfirmDialog`** next to W's `useMutation` and `AppConfirm`: a duplication to remove.
     **Resolved (NTA-97)**: the operations pages, the palette and the terminal use `useMutation` (its
     `keepSessionOn401` option keeps the GitHub App callback's refused state from signing out) and
     `AppConfirm` (a `body` slot for the restore's volume field); both doubles are gone (see 206).

### Found during the M5 foundation (S7)

139. **Four workspaces instead of thirteen**: `packages/secrets`, `packages/logs`, `packages/notify`
     and `packages/backup`, one per lot, each implementation in its own subfolder with its own export
     entry (`@neotamia/ntacorn-secrets/vault`, `@neotamia/ntacorn-backup/destination/s3`...). The
     `db-seed` of the spec is `@neotamia/ntacorn-backup/seed`: it is a restore of a postgres backup,
     owned by the same lot. Thirteen manifests would have meant thirteen copies in each Dockerfile,
     Compose volumes and Release Please components for stubs sharing one owner and one support file.
140. **Contracts in their own files** (`secrets.ts`, `observability.ts`, `notifications.ts`,
     `backups.ts`, `certificates.ts`), ports included, as `git.ts` and `auth.ts` did; `ports.ts` only
     gains the optional M5 methods of `AgentClient` (`readDeploymentLogs`, `edgeStats`,
     `installManualCertificate`, `removeManualCertificate`).
141. **Contract additions beyond spec M5 2**: `BUILTIN_SECRET_PROVIDER`, the settings of each kind,
     `SecretProviderScope` and `SecretProviderBinding`, `SecretProviderRegistry`, `FrozenSecret`,
     `DeploymentSecretStore`, `DeploymentSecretVersion`, `DeliveredSecret` and `deploy.secrets` of the
     agent, `secretRefsOf`, `secretsDirectory` and the redaction constants; `LogTarget`, `LogRange`,
     `ForwardedLogLine`, `LogForwarderSettings`, the agent's log and statistics queries,
     `EdgeStatsMinute`; `NotificationFilter`, `Notification`, `NOTIFICATION_EVENTS` and the burst
     window; `BackupTarget`, `BackupRetention`, `SeedSource`, `BackupContext`, `BackupObject`,
     `PreviewSeeder`, `BACKUP_SIDECAR_IMAGES`, `backupObjectKey`, `validateCronExpression`;
     `MANUAL_CERTIFICATE_PROVIDER`, `manualCertificateRef`, `manualCertificatePaths`,
     `CERTIFICATE_EXPIRY_ALERT_DAYS`; the `secrets` and `seed` steps; `RESOURCE_TYPES_EXECUTABLE`,
     `DATABASE_ENGINES_EXECUTABLE`, `isExecutableDatabase`, `databaseImage` and the `POSTGRES_*`
     constants; the events `preview.ready`, `server.status_changed`, `backup.succeeded`,
     `backup.failed`, `restore.succeeded`, `restore.failed` and `certificate.expiring`; the M5 audit
     actions; `secretRef` and `mountPath` on variables with `validateVariableInputs` and
     `SecretMountPathSchema`; `EffectiveConfig.secretMounts` and `ConfigVariable.secretRef` and
     `mountPath`; the agent paths `deploymentLogs`, `edgeStats` and `edgeCertificate`.
142. **`LogForwarder.push` takes `ForwardedLogLine[]`**, a LogLine with its `LogTarget`, not
     `LogLine[]`: Loki labels and OTLP attributes need the project, environment, resource and revision.
     `LogStore.append` takes the target for the same reason.
143. **`SecretRef.provider` is `acorn` or a provider id**, not its name: renaming a provider keeps
     every reference and snapshot valid. The builtin provider (`kind: "builtin"`) keeps the `acorn`
     provider that M1 secret variables already carry, so their references do not change.
144. **Secret variables moved from the service env to `DeploymentSpec.secrets`**: a secret is a
     `SecretMountSpec` keyed by its variable name, `env` by default, `file` with `mountPath`; the env
     keeps clear values. Only the specs of resources with secret variables change hash (the
     `git-preview` golden spec); none of them ever ran, since the Docker emitter refused them. "secretRef
     accepted in variables" is the API and the database accepting it: the emitter still answers
     `UNSUPPORTED` until AA emits Compose `secrets:` (M5-A).
145. **The `secrets` step runs only when the pipeline gets `secrets`** and the spec has secrets; S7
     does not wire it in `bootstrap.ts` (AA does, with the builtin provider), so M1 to M4 behave as
     before. A provider that gives no version gets `hmac:<16 hex>`: HMAC-SHA256 of the value under a
     key derived from the instance key (`SecretCipher.fingerprint`), per reference, so equal values
     compare across deployments; a rollback never reads a fingerprint back as a version. Providers are
     called one after the other, one call each.
146. **The `seed` step runs before the apply of every preview deployment** when the pipeline gets a
     `seeder`, which decides (`skipped` for the database itself, without a policy or once seeded): the
     spec seeds "before the first apply of its applications", which a step after the database's own
     verify could not guarantee. Not wired (AD).
147. **No new authorization subject**: the organization-wide settings that hold credentials (secret
     providers and their bindings, notification channels and organization rules, backup destinations)
     map to `InstanceSettings`, read by every signed-in user without their settings and changed by
     owners (`manageInstance`); the others to `Project`, `Resource`, `Domain` and `Deployment`. Restore
     is `manage Resource`, a manual backup `deploy Resource`. The subject loader knows none of the new
     id parameters (`:providerId`, `:ruleId`, `:policyId`, `:runId`...): organization roles decide
     there until a lot adds the lookup to `authz/subjects.ts`. Subjects of their own would be a
     contracts and permissions change.
148. **`database` resources are a stub at runtime**: the pipeline accepts postgres and derives its
     port, `data` volume (retained) on `/var/lib/postgresql/data`, `PGDATA` below it and a
     `pg_isready` health check, on `postgres:<version>` (not pinned by digest). Without
     `POSTGRES_PASSWORD` the official image refuses to start: AD generates it as a builtin secret and
     the binding's `DATABASE_URL`.
149. **Schema choices**: a variable with a `secretRef` stores `''` as its value (checks tie
     `secret_ref` and `mount_path` to `is_secret`); `seed_policies` is keyed by the preview policy's
     project; one queued or running backup per policy (partial unique index); `edge_stats_hourly`
     checks the hour with `extract(epoch) % 3600`, immutable unlike `date_trunc` on a `timestamptz`;
     one manual certificate per domain; `deployment_secret_snapshots` refuses UPDATE through a trigger.
     No table yet for sent expiry alerts nor for seeded previews (AE, AD). The repositories live in
     one file per lot; only `deploymentSecrets` and the variables' references are implemented.
150. **Agent routes in S7**: `GET /v1/deployments/:deploymentId/logs`, `GET /v1/edge/stats`, `PUT`
     and `DELETE /v1/edge/certificates/:certificateId` answer 501 on optional `AgentService` methods,
     so that AB and AE never edit the same routes. `createRemoteAgent` (agent-client) does not call
     them yet: the lot adds its client call.
151. **The S3 test server is Adobe S3Mock** (`adobe/s3mock:5.2.3`, pinned by digest), behind the
     `startMinio` helper of `test-utils`: MinIO stopped publishing its community images and the pinned
     tag cannot be pulled any more (CI failed on it). S3Mock creates its buckets from
     `COM_ADOBE_TESTING_S3MOCK_STORE_INITIAL_BUCKETS`, accepts any credentials and has no console.
152. **HTTP fakes of Infisical and Doppler** join those the spec lists, for AA (fake Doppler on
     18712, Infisical if its image needs external services). Vault has no fake: AA runs
     `hashicorp/vault` in dev mode.
153. **Ports of S7**: Compose project `ntacorn-s7`, PostgreSQL 55580, Redis 56500, MinIO 18700 and 18701. S7 starts no API listener; the `api` and `agent` images were built under `ntacorn-s7/*`
     and removed.

### Found during lot AC (notifications)

154. **The last failure of a channel** is an additive contract (`lastFailedAt`, `lastError` on
     `NotificationChannel`, `lastFailedAt` in `API_TIMESTAMP_KEYS`) and the migration
     `20261226170255_notification_failures` (two columns of `notification_channels`). The UI shows it;
     the message is the notifier's safe one (kind and HTTP status), never the target's answer.
155. **Two bus events had no emitter.** The heartbeat now emits `server.status_changed` on each
     online/offline transition (not `syncLocalServer` at start). `preview.ready` is emitted by the
     notification subscriber when a preview environment's first deployment is activated, as
     `describePreview` turns `active` (NTA-93); the preview service is unchanged.
156. **What "identical" means** for the burst guard: a failure keys on its resource and error code,
     not its revision, so 5 failures give 1 notification per channel; a start or a success keys on
     its deployment; the other events on their policy, server, environment or host and threshold (see
     the notify README). The guard runs when the job is queued, per channel: a notification that then
     fails for good still holds its window. `NOTIFICATION_DEDUP_WINDOW_MS=0` turns it off.
157. **A filter field applies to the events that carry it**: `statuses` to the deployment events
     (`starting`, `active`, `failed`), the environment and resource fields to the events of an
     environment or a resource. A server going offline carries none, so only a rule's events select it.
158. **`agent.disconnected` goes to organization rules only**, of every organization: servers belong to
     the instance, not to a project. `GET /notification-rules` lists every rule of the organization,
     project rules included (with their `projectId`); `GET /projects/:projectId/notification-rules`
     that project's only.
159. **Retries**: `NOTIFICATION_MAX_ATTEMPTS` (5) attempts, the first retry after
     `NOTIFICATION_RETRY_BASE_MS` (2 s, new), four times longer each time, at most 5 minutes. Timeouts,
     network errors, 408, 424 (apprise-api's failed target), 429 and 5xx are retried; other refusals
     fail at once. The queue (`<prefix>:notifications:ready` and `:delayed`) and the guard
     (`:sent:<sha256>`, SET NX PX) are on Redis; without `REDIS_URL` both are in memory, for one process.
160. **The test button** sends at once, past the queue and the guard, and records `lastSentAt` or the
     failure like a real send. Its message is a `deployment.succeeded` of severity `info`.
161. **Authorization**: the subject loader resolves `:ruleId` to the rule's project, so a project's
     admins manage its rules; an organization rule needs organization roles. Channels stay
     `InstanceSettings` (deviation 147).
162. **apprise-api in `compose.production.yaml`**: `caronc/apprise:2.4.0` pinned by digest, behind the
     `notifications` profile (`docker compose --profile notifications up -d`), stateful mode `simple`
     with its configurations in the `apprise-config` volume. It shares a network of its own,
     `notifications`, with the API only: not internal, since Apprise delivers outside, and kept off
     `acorn-platform` so that resources never reach it. It is not `read_only` (its nginx and gunicorn
     write in place). A channel then uses `http://apprise:8000`. The API gets
     `NOTIFICATION_DEDUP_WINDOW_MS`.
163. **CLI**: `acorn notify channel list|add|show|update|remove|test` and
     `acorn notify rule list|add|update|remove`. Credentials are read from files (`--token-file`,
     `--user-file`, `--urls-file`), never from arguments. A rule is a project's with `--project` or
     `ACORN_PROJECT`, else the organization's: the CLI does not fall back to "the only project".
164. **Web**: one page, `/settings/notifications`, for the channels (state, last success and failure,
     test, enable, remove) and the rules of every scope; its filter offers the environment kinds, the
     API and the CLI also take environment ids and statuses.
165. **Ports of AC**: Compose project `ntacorn-lotac`, PostgreSQL 55610, Redis 56530, fake Apprise 18730
     and fake Pushover 18731 (`TEST_APPRISE_PORT`, `TEST_PUSHOVER_PORT`); the M1 acceptance ran with
     `ntacorn-lotac-poc` and `ntacorn-lotac-edge` (55611, 56531, API 18732, edge 18733 and 18734).

### Found during lot AE (TLS)

166. **Certificates reach acorn-caddy through the Docker Engine API**, not through a mount of their
     volume in the agent: `PUT /containers/<edge>/archive` writes `<id>.crt.new` and `<id>.key.new`
     (mode 0600, root), then a script run with `exec` swaps them in. The LocalAgent runs in the API
     container or on a development host, so a shared mount would differ per setup; the agent already
     holds the socket. The volume `acorn-certificates` is mounted on `MANUAL_CERTIFICATE_DIR` in
     `compose.production.yaml` and `deploy/edge/compose.yaml` only. `deploy/agent/compose.yaml` (not
     AE's) keeps the files in its `caddy_data` volume at the same path, which works as is; the same
     two lines can be added there.
167. **Hot replacement forces a Caddy reload.** Caddy reads `tls <cert> <key>` files when its
     configuration loads, and caddy-docker-proxy pushes a configuration only when labels change. When
     a container label already serves the certificate, the swap script posts the running
     configuration back to Caddy's admin API inside the container (`POST /load`, `Cache-Control:
must-revalidate`); a refused pair puts the previous files back and answers `CERTIFICATE_INVALID`.
     Known limit: a configuration caddy-docker-proxy pushes in the milliseconds between that read and
     that post is overwritten until the next label change.
168. **A replacement keeps the certificate's id**, hence its files and the labels already deployed:
     no deployment. The first upload of a domain needs one (the labels live on the application's
     container). `toAttachment` adds `manualCertificateRef` as soon as a certificate is uploaded,
     whatever the strategy, so the resource shows pending changes.
169. **Removal**: `CONFIG_CONFLICT` while the domain's effective strategy is `manual`, and the agent
     refuses while any container label names the files, because Caddy would refuse every later
     configuration of the edge. The files reach the edge before the domain references them, for the
     same reason. Detaching a domain deletes its certificate row (cascade) and leaves the files on the
     edge, unreferenced.
170. **Contract additions**: `Domain.manualCertificateId`, and both files in mode 0600 (the comment of
     `manualCertificatePaths` said 0400 for the key). The repository's `save` takes the id of a new
     certificate, and `certificateAlerts` joins `ProductionRepositories`.
171. **Sent alerts in `certificate_expiry_alerts`** (migration `20261226173036`, after AC's
     `notification_failures`), keyed by domain, `notAfter` and threshold: the job claims a threshold,
     then emits `certificate.expiring`, which lot AC's subscriber turns into notifications (a warning,
     a failure from J-7). The job never calls a notifier. Two passes at once (two API replicas) alert
     once. A pass that dies between its claim and its emit loses that alert.
172. **Thresholds**: days left rounded up; an expiry alerts under the smallest threshold not below
     them (20 days: J-30), once per pass, so a skipped threshold never alerts late; an expired
     certificate not yet alerted gets J-1 with `daysLeft: 0`. `auto_*` domains use the probes of
     NTA-84 (status `valid` or `expired`) and skip Caddy's internal CA (12-hour leaves Caddy renews).
     Caddy renews an ACME certificate when about a third of its lifetime is left, around 30 days for
     a 90-day one and earlier for shorter ones: a J-30 alert of an `auto_*` domain can precede a
     routine renewal, as the spec asks.
173. **Validation** (`@neotamia/ntacorn-edge-caddy/certificates`): the chain comes from `chainPem` or
     after the leaf in `certificatePem`; each certificate must have issued the previous one and be
     unexpired; no trust store, so a private CA is allowed; an encrypted key is refused; only DNS
     subjectAltNames count (no CN); the key is stored in PKCS#8. The agent checks the pair again
     (without the host) before writing it. Agent refusals come back as `AGENT_REJECTED`; the service
     answers their own code for `CERTIFICATE_INVALID`, `CONFIG_CONFLICT`, `EDGE_UNAVAILABLE` and
     `NOT_IMPLEMENTED`.
174. **Ports of AE**: Compose project `ntacorn-lotae`, PostgreSQL 55630, Redis 56550. The edge
     integration test takes `TEST_EDGE_CONTAINER`, `TEST_EDGE_HTTP_PORT` and `TEST_EDGE_HTTPS_PORT`
     (AE ran `acorn-caddy-lotae` on 18750 and 18751); the agent's certificate test picks free ports.
     NTA-86 (real ACME) was not run: no public host was provided.

### Found during lot AB (logs and observability)

175. **The edge's access log goes to stdout, read through the Docker API**, not to a file in a
     shared volume: the agent (or the API for the local server) follows `docker logs` of the edge
     container it already knows by name (`followEdgeAccessLog`), so neither `compose.production.yaml`
     nor `deploy/agent/compose.yaml` needs a volume. `deploy/caddy/Caddyfile`, merged by
     caddy-docker-proxy (`CADDY_DOCKER_CADDYFILE_PATH`), writes the JSON access log of every host:
     the Caddyfile only enables access logs per site and the generated sites have no `log`, so the
     global `servers { trace }` turns them on for the whole server (its DEBUG handler traces are
     kept by no logger). `compose.production.yaml` bounds the edge's Docker log to 3 files of 50 MB;
     `deploy/edge/compose.yaml` (AE) and `deploy/agent/compose.yaml` should get the same `logging`
     block. The edge must run an image rebuilt from `deploy/caddy`.
176. **`EdgeStatsRepository.record` replaces the hours it writes** instead of adding to them (S7's
     signature said "adds"): the API polls every online server's `edgeStats` each minute and
     recomputes the current and the previous hour (three hours on the first poll of the process)
     from the agent's minutes, which it keeps three hours. A poll that runs twice or after a restart
     never counts a minute twice; an API down for more than about two hours loses those hours. The
     p95 of an hour is the largest p95 of its minutes, and the stats page does the same across
     servers. Hours are kept 90 days (`EDGE_STATS_RETENTION_DAYS`).
177. **Build lines are written before the node knows the revision**: `FileLogStore.append` takes a
     `LogFileTarget` (resource and deployment required, nothing else ever reaches `meta.json`), which
     gains the revision at the deploy; only runtime lines are forwarded (criterion 3 of spec M5 3.5
     names runtime logs). On a remote node the agent writes the build output to its `build.log` while
     the RemoteAgent copies it to the control plane's. The LocalAgent writes no node `build.log`: on
     the control plane's own host that would write every line twice, and its
     `deployments/<id>/build.log` (clone lines included) is the local node's build log.
     `GET /deployments/:id/logs?stream=build` reads the control plane's file, else the node's.
     `packages/core` is untouched.
178. **Redaction (M5-D) uses lot AA's `createRedactor`**, at three places. The Docker runtime
     (given `redactor: createRedactor` by both composition roots) redacts each container's output by
     its deployment's secrets, so the collector writes the runtime lines as they come
     (`runtimeRedacts`, no second masking) and also captures, after a restart of the node, a
     deployment whose values this process no longer knows (the runtime reads them from the tmpfs,
     which holds the `env` secrets too since NTA-113). The collector redacts the build lines on the node
     (`agentRedactor`, `apps/agent/src/logs/index.ts`) with the resource's last values known from
     `RuntimeContext.resolveSecret`, the revision's own being resolved after the build. The API
     masks a build log after the fact with `deploymentSecrets.read` when it serves it
     (`frozenSecretsRedaction`, `control-plane/logs.ts`). `apiRedactor` and `RedactorFactory`
     remain for a runtime that does not redact (the collector then skips a deployment with unknown
     values, `logs.capture_skipped`, rather than write it unredacted).
179. **Runtime capture follows the deployment last applied on the node**: `captureRuntimeLogs`
     wraps the runtime (agent and LocalAgent alike); a successful `apply` attaches the deployment
     with output from the start of the apply, `reconcile` reattaches the active deployments after a
     restart, `remove` detaches. During an apply the previous capture is sealed: it reads its old
     containers to their end but follows no new ones, which would mix the next revision's lines into
     it (found by the Docker test). A new follow after a container restart skips the lines it already
     wrote (Docker's `since` has a one second resolution).
180. **File log details**: page offsets count the lines of the segments still kept, so they shift
     when the oldest segment goes; a line is cut at 16 KiB; `prune` runs when a deployment of the
     resource starts writing, so the logs of a removed resource stay on the node until its state
     directory is cleaned.
181. **Forwarders and retention are configured per node** by environment, the same on the agent and
     on the API: `ACORN_LOG_FORWARD_FILE` (a JSON file of one `LogForwarderSettings` or up to eight,
     a file since OTLP headers may hold credentials), `ACORN_LOG_RETENTION_REVISIONS`,
     `ACORN_LOG_MAX_FILE_BYTES`, `ACORN_LOG_SEGMENTS`, `ACORN_EDGE_STATS=false`. Nothing is in the
     database nor the UI. Loki labels: `source`, `project_id`, `environment_id`, `resource_id`,
     `revision`, `stream`, `service` and the configured ones (no deployment id: cardinality); OTLP
     resource attributes `ntacorn.*`. A refused batch stays in the buffer, the oldest lines are
     dropped beyond 10 000 and counted.
182. **API reading of a revision**: `DeploymentLogsQuery` gains `tail` (contracts). The runtime
     stream of the current deployment, followed, stays the live output of its containers; otherwise
     the API returns the revision's file logs (stdout and stderr merged by time, the last 1 000 lines
     by default), the live output standing in while the node has none yet; a purged revision
     answers 404 `NOT_FOUND`. `acorn logs <resource> --revision N-3` (or a number, or `N`),
     `--deployment <id>` and `--tail`. The API has no `GET /domains/:id`: the stats page
     (`/domains/:id?resource=<id>`) finds the host in its resource's domains.
183. **Edge statistics limits**: at most 1 000 hosts per minute (the Host header is the client's),
     a reservoir of 2 048 durations per host and minute for the p95. Statistics are on by default
     when the settings are loaded (`index.ts` of both apps) and off for a `bootstrap` or `startAgent`
     without them (tests).
184. **Ports of AB**: Compose project `ntacorn-lotab`, PostgreSQL 55600, Redis 56520, fake Loki 18720,
     fake OTLP 18721, `acorn-caddy-lotab` on 18722 and 18723 with its own label prefix
     (`lotab_caddy`), so that the other lots' edges on the shared daemon never route its test host.

### Found during lot AD (backups and seed)

185. **Backups run on the node, through the agent.** The contracts gain a `backup` operation kind,
     `BackupTransfer` (`from` and `to`, each a source subject or a destination object, and an
     optional `encryptionKey`) and the optional `AgentClient.transferBackup`: a backup is a source to
     an object, a restore an object to a source, a `prod-snapshot` seed a source to a source, so
     pg_dump streams straight into pg_restore. The LocalAgent runs `createBackupTransferRunner` of
     `@neotamia/ntacorn-backup/transfer` in process, acorn-agent in its operation runner. Destination
     credentials, database passwords and the backup key travel in the operation body, in memory,
     never journaled; the subjects carry the agent's server label like a deploy (I25).
186. **The postgres sidecar is the database's own image** (same major, pinned, already on the node)
     rather than a separate `postgres:<major>` tag; `SidecarOptions.images.postgres` overrides it. It
     joins the resource's network and reaches `<slug>.<environment>`, the password in its environment
     (`--env PGPASSWORD`, read from the Docker CLI's own), never an argument. The restore is
     `pg_restore --clean --if-exists --no-owner --single-transaction --exit-on-error`: what the dump
     holds is replaced in one transaction, other objects stay.
187. **A volume restore replaces the content** of its target volume. `RestoreBackup.volume` names
     another key of the resource: the volume `acorn-v-<resource>-<key>` is created with the
     resource's labels and `retain`, so it goes with the resource (delete-all). The running
     containers are not stopped: stop the resource before restoring into its live volume. A backup
     refuses a missing volume (`docker run -v` would create an empty one).
188. **Postgres images are pinned by digest** (`POSTGRES_IMAGES`: 16.16, 17.12, 18.7, multi-arch
     indexes), which replaces the unpinned `postgres:<version>` of deviation 148. A version naming a
     major or its pinned release runs the pinned image; any other release (`17.2`) runs its tag.
     `deployments.ts` gives a database the image source ref, the trigger engine too.
189. **Database credentials** are secret resource variables generated when a postgres database is
     created (a `resource.created` subscriber): `POSTGRES_PASSWORD` (24 random bytes) and
     `DATABASE_URL` (`postgres://postgres:<password>@<slug>.<environment>:5432/postgres`). A preview
     copy keeps the password and gets the URL of its own host. Both stay out of the spec: the
     password is a `DeploymentSpec.secrets` entry with an `env` target `POSTGRES_PASSWORD`, and a
     binding to a postgres database injects `<PREFIX>_URL`, and `DATABASE_URL` when it is the only
     database bound and the resource does not define it, as references to the database's own
     `DATABASE_URL` (`ResolvedBinding.secrets`, additive contract); lot AA's `secrets` step resolves
     and freezes them. Its builtin provider resolves only the deployed resource's variables: it now
     also resolves a bound postgres database's `DATABASE_URL`, nothing else of it, when the deployed
     resource binds to that database in its environment. Changing `POSTGRES_PASSWORD` after the
     first start does not change the cluster's password.
190. **Retention keeps what every bound allows**: the `count` most recent succeeded runs and those
     younger than `maxAge`, the most recent success always; failed runs stay as history. A local
     destination is a folder of the node: the control plane deletes its objects only for resources
     of the local server and otherwise logs `backup.retention_skipped` and keeps the runs.
191. **The scheduler** is a loop of the API process (`ACORN_BACKUP_SCHEDULER_MS`, 30 s), not a Redis
     queue: it takes due policies and claims each occurrence by compare-and-set on `nextRunAt`
     (`backupPolicies.scheduled(..., previous)`), so several API processes never run it twice, and a
     policy has one run in flight (partial unique index). Runs left queued or running by a stopped
     control plane fail as `INTERRUPTED` at start. `nextRunAt` is set on creation and when the
     schedule or `enabled` changes, cleared when disabled.
192. **The backup before a production deployment** (`preDeploy`) runs for the environment `production`
     only, in a hook around the pipeline agents' `deploy` (`agentsWithBackups` of `bootstrap.ts`), so
     the core is unchanged. A first deployment has nothing to back up. A failed backup fails the
     deployment with `BACKUP_FAILED` before the runtime changes.
193. **Preview seeds**: a preview copies, besides the repository-linked resources, the template's
     databases they bind to and the seed policy's database (bindings remapped, credentials copied),
     and the trigger engine queues those databases before the applications. The `seed` step of an
     application waits up to 10 minutes for the preview's database to run, then seeds once per
     preview: the new table `preview_seeds` (migration `20261226175639_preview_seeds`, after `20261226173036_certificate_expiry_alerts`) holds the claim, taken again after a failure or 30
     minutes. `prod-snapshot` needs the template database on the preview's server (M3-F keeps it
     there); `s3` restores the run `runId`, else the latest succeeded run of `policyId`. A seed
     policy creates the preview policy row with its defaults when the project has none.
194. **Encryption**: AES-256-GCM in 64 KiB records (header `ACBK` v1 and a random 7-byte nonce
     prefix, a flag on the last record, the header as associated data), so a stream is encrypted on
     the node and checked chunk by chunk; a flipped, cut or extended stream fails `RESTORE_FAILED`.
     `ACORN_BACKUP_KEY_FILE` is a file only and is refused when equal to the instance key.
195. **API**: destinations belong to the principal's organization (`orgId`, else the default one) and
     a policy only uses one of its resource's organization; `runNow` answers the queued run, the run
     going on in the background; a restore answers 202 and emits `restore.succeeded` or
     `restore.failed`, `backup.failed` carries `{ projectId, environmentId, resourceId, policyId,
runId, errorCode }` for lot AC. Repository additions: `backupPolicies.preDeploy`,
     `backupRuns.failInterrupted`, `previewSeeds`.
196. **CLI and web**: `acorn backup run <resource> [--policy] [--wait]`, `acorn backup list <resource>
[--policy]`, `acorn backup restore <run> [--into <resource>] [--volume <key>]`; policies and
     destinations through the web UI or the API. Web: `/settings/backups` (destinations) and the
     Backups tab of a resource (policies, run now, history with size, duration and error, restore).
     The seed policy has no page yet (API only).
     **Resolved (NTA-104)**: the CLI manages databases, destinations, policies and the seed
     (`acorn resource create --type database`, `acorn backup destination|policy ...`,
     `acorn preview seed show|set|remove`), and the project's previews page has a Database seed
     panel (see 210).
197. **Files outside the lot**: `apps/api/src/control-plane/{deployments,previews,triggers,types,index}.ts`,
     `apps/api/src/{env,index,logger}.ts`, `apps/api/src/agent/local.ts`, `apps/agent/src/{bootstrap.ts,operations/*}`,
     `packages/agent-client/src/remote.ts`, `apps/api/src/secrets/builtin.ts` (lot AA, see 189), the API test harness, the
     tests that expected databases to be refused or the backup routes to answer 501, `.env.example`
     and the web navigation (settings section and palette). `servers.integration.test.ts` waits for
     the delayed check of a join before counting missed heartbeats: under the load of the whole
     suite that check could run during the three ticks and merge with one of them (one heartbeat in
     flight per server), leaving the server online.
198. **Ports of AD**: Compose project `ntacorn-lotad`, PostgreSQL 55620, Redis 56540, the S3 test
     server on 18740 (`TEST_MINIO_PORT`); the M1 acceptance ran with `ntacorn-lotad-poc` and
     `ntacorn-lotad-edge` (55621, 56541, API 18742, edge 18743 and 18744).

### Found during lot J4 (M4 and M5 backend follow-ups)

199. **Optional secrets of `install.sh` (NTA-95)**: `ACORN_AUTH_<PROVIDER>_CLIENT_SECRET_FILE` and
     `ACORN_SMTP_PASSWORD_FILE` name a file of the operator, copied into `ACORN_SECRETS_DIR` only when
     given; the `.env` records the copy's path, which `compose.production.yaml` mounts as a Compose
     secret, and `/dev/null` when the setting is empty (the API reads an empty file as no value).
     The same variable is the host path when the file is run by hand. The client ids, the OIDC
     issuer and name and the SMTP settings join the `.env` too: a rerun used to drop them. The
     installer refuses half a provider, an OIDC client without issuer, SMTP without a sender, and
     quotes, `$`, `\`, `#` or backquotes in those values (Compose's dotenv format reads them).
     Compose does not recreate a container when a secret file changes: a created, replaced or
     dropped copy forces the API's recreation. A copy is removed by deleting it and rerunning.
200. **`createDockerTerminals` lives in `@neotamia/ntacorn-runtime-docker`** (`src/exec`, NTA-96),
     exported with `createByteQueue` next to the runtime; it keeps its own `fetch` on the socket,
     since the engine client of `src/engine` answers JSON only and has no hijacked stream. The apps'
     `terminal/index.ts` re-export it, so their imports are unchanged.
201. **One edge port per instance (NTA-101)**: the API reads `ACORN_EDGE_HTTPS_PORT` (default 443),
     which `compose.production.yaml` passes on from the installer, and keeps any other port in every
     URL `primaryUrl` builds: the GitHub `environment_url`, the preview URLs and the notification
     links. Every server's edge is assumed to listen on that port.
202. **Build log retention of the control plane (NTA-103)**: when a deployment starts `preparing`,
     `worker/build-logs.ts` removes `ACORN_STATE_DIR/deployments/<id>` of the resource's deployments
     past the node logs' `retention.revisions` (`ACORN_LOG_RETENTION_REVISIONS`, 10), newest
     revisions first. It applies to every server: on a remote one these files are the copies the
     RemoteAgent writes (177), which escaped the retention the same way. A deployment counts even
     when it wrote no log (cancelled while queued), unlike the node, which counts log directories.
203. **`POST /certificates/expiry-check` (NTA-105)** runs a pass of the daily job (the instance of
     `index.ts`, else one of the service's own) and answers the alerts it sent,
     `CertificateExpiryCheckSchema` `{ items }`, not the hosts it looked at. Rule `manageInstance`
     (owners), audited `certificate.expiry_checked` (contracts addition). `acorn domain certificates
check` prints them. A pass already claimed by the daily run sends nothing again.
204. **Activation probes resumed at start (NTA-106)**: `CertificatePoller.start` plans again the
     probes still due for the resources whose hosts are `pending` and whose active deployment was
     activated less than the sum of `activationDelaysMs` ago (2 min 35 s by default), from the
     attempt they had reached. Older ones wait for the five-minute poll, as before.
205. **Ports of J4**: Compose project `ntacorn-lotj4`, PostgreSQL 55670, Redis 56680, test services
     on 18920 to 18927. The install test takes `LOTY_PROJECT`, `LOTY_HTTP_PORT` and
     `LOTY_HTTPS_PORT` (J4 ran `ntacorn-lotj4-install` on 18930 and 18931); its image tags follow
     the project (`<project>.local/ntacorn-*`), so that two runs never remove each other's images.

### Found during lot J5 (M4 and M5 UI and CLI follow-ups)

206. **`AppConfirm` closed on every click of its action**: reka's `AlertDialogAction` is a
     `DialogClose`, which closes whatever the click handler does, so a refused request never showed
     its problem in the dialog. The action is now a plain button and the caller closes the dialog
     once the request succeeds, as every caller already did. `useAction` also sent a 401 to
     `/login`, which no longer exists; `useMutation` follows `followUnauthenticated`.
207. **The GitHub origin of the CSP is read when the web starts**: `nuxt.config.ts` takes
     `ACORN_GITHUB_WEB_URL` when the server starts (`nuxt dev`) or builds; a built image only reads
     `NUXT_*` variables, so `compose.production.yaml` gives the web `NUXT_GITHUB_WEB_URL` from
     `ACORN_GITHUB_WEB_URL`. A value that is not an http(s) URL falls back to github.com rather than
     break every page (the API refuses to start with it). `compose.production.yaml` still passes
     neither GitHub URL to the API, and the M4 acceptance keeps its `bypassCSP` step: its overlay gives
     the API the fake GitHub but not the web.
208. **The environment page reads the deployments of each of its resources** to name those in flight
     (NTA-100): the API has no deployment listing per environment, and a resource's `deploying`
     status misses a queued deployment. It reads them again when the variables editor opens and
     follows them while one runs; the `preview` profile says nothing, since previews copy the
     variables when they deploy. Resolves item 7 of the M4 acceptance's open points.
209. **The resource page opens the terminal** (NTA-102) in the palette's `TerminalDialog`, behind
     `useCan("terminal", ...)` on the resource with its environment's attributes, and not while the
     resource is being deleted, as the palette does. Resolves item 9 of the M4 acceptance's open
     points.
210. **NTA-104 choices.** `acorn resource create --type database` takes `--engine postgres` (the only
     engine NTAcorn runs) and `--version`, by default the newest major of `POSTGRES_IMAGES`; the
     pipeline gives the database its `data` volume, so `--volume`, `--port` and the sources are
     refused. An S3 destination's secret key is read from `--secret-key-file`, its access key id is
     an argument; `destination update` replaces the settings as a whole, of the same kind, or only
     renames. `backup policy add` dumps a postgres database by default and needs `--volume` for any
     other resource; the schedule (`0 3 * * *`) and the retention (7 runs) default to what the web UI
     proposes, and `policy update` keeps the retention bound it is not given. `preview seed set`
     names its source `--from snapshot|backup` (the contract's `prod-snapshot` and `s3`) and keeps
     the fields it is not given. The web panel (`components/ops/PreviewSeed.vue`, on
     `/previews/:projectId`) offers the template environment's postgres databases and, for a
     backup, the policies that dump the chosen one and their succeeded runs (the latest by default);
     a snapshot source chosen from the CLI keeps its `resourceId`. The e2e fakes gain a backups
     service and `POST /__e2e/database`. Resolves item 2 of the M5 acceptance's open points.

### Found during lot J7 (edge hardening)

211. **acorn-caddy reads Docker through a read-only proxy** (security review H5, owner decision of
     2026-12-27): `acorn-docker-proxy` (wollomatic/socket-proxy 1.14.0, pinned by digest; tecnativa's
     proxy only toggles whole sections, and `CONTAINERS=1` opens the archive, export, logs and
     attach of every container) answers GET only, on what caddy-docker-proxy 2.13.1 calls, to
     `acorn-caddy` only, on the internal network `acorn-edge-docker`. The service is repeated in
     `compose.production.yaml`, `deploy/edge/compose.yaml` and `deploy/agent/compose.yaml`, kept
     equal by `packages/edge/caddy/tests/unit/compose.test.ts`. It runs as nobody in the socket's
     group, so `deploy/edge/compose.yaml` now needs `DOCKER_GID` too (`up` and `down` alike); the
     acceptance scripts set it from the local socket (`ensureDockerGid` in `tests/poc/harness.ts`).
     Each stack gets one more network: on a host whose Docker address pool is nearly full, remove
     the test stacks' networks. The API and the agents keep the real socket: attaching the edge to
     networks and writing manual certificates go through their Docker API, unchanged. A compromised
     edge still reads every container's configuration, environment included (`containers/<id>/json`).
212. **Allowlist of custom edge labels** (H6 and M12, NTA-119; replaces the denylist and owner
     decision Q11's "any other caddy key"): `validateCustomEdgeLabels` in
     `packages/contracts/src/edge-labels.ts`, run by `validateResourceSpec`, so the API refuses such
     a resource when it is stored (`VALIDATION_ERROR`; `EDGE_LABEL_CONFLICT` for the routing keys).
     Allowed: `header`, `request_header`, `reverse_proxy.header_up` and `header_down` (the only
     children of the generated `reverse_proxy`, with the exact segment, since `caddy.1_reverse_proxy`
     would be a second block without upstream), `encode` (`gzip`, `zstd`), `redir`, `rewrite`, `uri`
     (`strip_prefix`, `strip_suffix`, `replace`), `respond`, `request_body.max_size` and site
     matchers (`path`, `method`, `header`, `query`, `protocol`, `remote_ip`, `client_ip`, `not`),
     each with arguments Caddy 2.11.9 adapts and loads (checked with `caddy adapt` and on a live
     acorn-caddy). Values keep to request and response placeholders (no `{env.*}`, `{$*}`, `{file.*}`,
     `{system.*}`), refuse backslashes, backquotes, unquoted `#` and half-quoted arguments; at most 64
     labels of 1024 characters. Regular expressions (`path_regexp`, `uri path_regexp`) stay out: RE2
     only fails once Caddy loads them. Generated keys are never replaced (the basic auth, a
     redirect's `redir`), so `explainLabels` no longer reports `user-override`. A spec stored before
     the allowlist fails its own deployment at the configuration step. Lot J6's `caddy validate`
     check (`edgeLabelCheck`) stays as a second barrier; its render now drops ordering prefixes too.
213. **Repository links per project** (M13, NTA-120, owner decision of 2026-12-27): migration
     `20261226225128_project_git_installations` (`project_git_installations`, cascading with the
     project and the installation). Owners and admins (`manageGit` on `GitApp`, and the static
     administrator token) link any repository; anyone else needs the installation in the project's
     list, or keeps the repository the resource is already linked to. Routes `GET`, `PUT` and
     `DELETE /projects/:projectId/git/installations[/:installationId]` (rules `read RepositoryLink`
     and `manageGit GitApp`, audited `git.installation_allowed` and `git.installation_denied`),
     contract `ProjectGitInstallation`, code `GIT_INSTALLATION_NOT_ALLOWED` (403), CLI `acorn project
installations allow|deny|list`, and a Repository access panel on the project page; the link
     dialog offers only the allowed installations below owners and admins. The list starts empty:
     existing links stay valid, new ones need an owner, an admin or an allowed installation.
     `GET /git/installations` stays readable by project admins (`PROJECT_ADMIN_EXTRA_GRANTS`).
214. **Ports of J7**: Compose project `ntacorn-lotj7`, PostgreSQL 55700, Redis 56710, the test edge,
     proxy and agent on 18960 to 18969; the install test ran as `ntacorn-lotj7-install` on 18970 and
     18971 (`LOTY_*`). The edge tests reuse an image with `ACORN_CADDY_TEST_IMAGE`.

### Found during lot J8 (low findings of the security review)

215. **Device approval** (L1): `DeviceLogin.verificationUrl` no longer carries the code, and the web
     page ignores one in its URL. `POST /tokens/device/inspect` (rule `manage ApiToken`, own) gives
     the pending code's `clientName`, `createdAt` and `expiresAt` (contract `DeviceLoginRequest`,
     repository `deviceLogins.inspect`); `TOKEN_EXPIRED` for an unknown or decided code. The page
     takes several scopes (checkboxes), `read` and `deploy` by default.
216. **Trusted proxy** (L2): `acorn-platform` gets `gateway` and `ip_range` (`.1`, `.128/25`) next
     to its subnet, `acorn-caddy` the fixed `ipv4_address` `.2`, and `ACORN_TRUSTED_PROXIES` that
     address (`ACORN_EDGE_ADDRESS`). `install.sh` writes `ACORN_PLATFORM_SUBNET` (a `/24`),
     `ACORN_PLATFORM_GATEWAY`, `ACORN_PLATFORM_IP_RANGE` and `ACORN_EDGE_ADDRESS` to the `.env`,
     the last three derived on every run. An instance upgraded from an earlier release gets its
     network recreated once by Compose (with the API, web and edge containers).
217. **Signed-in rules** (L3): `SignedInRule.readOnly`; a signed-in route with another method than
     GET or HEAD needs `*` in the principal's scopes (a session, the administrator token, a `*`
     token). `POST /config/validate` is the only read-only POST.
218. **Expected endpoint host** (L5): `servers.expected_endpoint_host` (migration
     `20261227112629_server_expected_endpoint_host`), `Server`, `CreateServer` and `UpdateServer`
     `expectedEndpointHost` (`EndpointHostSchema`, normalized as the CA writes a SAN). The join
     answers `VALIDATION_ERROR` (422) for another host, before signing; the agent does not retry
     it. The heartbeat's failures before the agent proved its identity are all `AGENT_UNREACHABLE`
     with `HEARTBEAT_FAILED`; the answer for another server and an unhealthy agent keep their own.
219. **`CertificateAuthority.notAfter`** (L6): a required method of the port, so every
     implementation needs it (the openssl CA, `lazyCertificateAuthority`, the fake of test-utils,
     which knows the expiry of what it signed). `signCsr` refuses a non ECDSA P-256 key with
     `VALIDATION_ERROR`. `AgentHealth.certificateExpiresAt` is still sent but no longer stored.
220. **Secret providers** (L8, L9): `createSecretService(dependencies, { registry, authorizer })`
     replaces the second positional `registryOverride`; without an authorizer the endpoint is never
     shown. `SecretProviderRegistryOptions.repositories` needs `projects`. The settings' URLs refuse
     userinfo in the schema and in `validateSecretProviderSettings`.
221. **Webhook bodies** (L10): `webhook_deliveries.body_sha256` with the unique index
     `webhook_deliveries_body_key` (migration `20261227113707_webhook_delivery_body`).
     `record` deletes the rows of the id or the body past the retention, then inserts with `on
conflict do nothing`, instead of the conditional update of the delivery id.
222. **CA fingerprint** (NTA-112): `AGENT_CA_PATH` and `AgentCaSchema` in the contracts, public route
     `GET /agents/ca`, `ACORN_CA_FINGERPRINT` in the join command (after the control plane URL) and
     in `deploy/agent/compose.yaml`. The M2 acceptance's join relay forwards that route too.
223. **Ports of J8**: Compose project `ntacorn-lotj8`, PostgreSQL 55710, Redis 56720; the install
     test ran as `ntacorn-lotj8-install` on 18990 and 18991 (`LOTY_*`); the M2 acceptance as
     `ntacorn-j8-m2` (edge `ntacorn-j8-m2-edge`, node `ntacorn-j8-m2-node2`, network
     `acorn-platform-j8m2`, edge container `acorn-caddy-j8m2`), PostgreSQL 55711, Redis 56721, API
     18980, agent 18981, node edge 18982 and 18983, local edge 18984 and 18985.

### Found during lot J9 (Docker plugins)

224. **The image scan rejected the Docker plugins**: Docker's `docker-compose-plugin` 5.8.1 and
     `docker-buildx-plugin` 0.39.1, already the latest releases, embed Go 1.27.4 and
     `golang.org/x/net` v0.60.0 or v0.62.0, and Buildx `github.com/moby/go-archive` v0.2.0: seven
     fixed HIGH each in Trivy. `docker/Dockerfile` now builds them, as `deploy/caddy` builds Caddy,
     in the stages `docker-compose-build` and `docker-buildx-build` (`golang:1.27.5-trixie`, pinned
     by digest): a clone of tag `v5.8.1` and `v0.39.1` checked against its commit, `go get` of
     `golang.org/x/net` v0.64.0 (and `github.com/moby/go-archive` v0.3.3 for Buildx, which vendors
     its modules), and a static build (`CGO_ENABLED=0`) with the official version flags.
     `docker-runtime` keeps `docker-ce-cli` from APT (its binary scans clean) and copies the two
     plugins into `/usr/libexec/docker/cli-plugins/`. The Dockerfile comments say when to drop each
     override. A cold build of the `agent` target went from 57 to 88 seconds (Buildx, about 70
     seconds, is the longest step and runs alongside the Bun stages); cached layers skip it.
225. **Ports of J9**: the install test ran as `ntacorn-lotj9-install` on 18995 and 18996
     (`LOTY_*`); the M2 acceptance as `ntacorn-j9-m2` (edge `ntacorn-j9-m2-edge`, node
     `ntacorn-j9-m2-node2`, network `acorn-platform-j9m2`, edge container `acorn-caddy-j9m2`),
     PostgreSQL 55730, Redis 56740, API 18997, agent 18998, node edge 18999 and 19096, local edge
     19097 and 19098.
