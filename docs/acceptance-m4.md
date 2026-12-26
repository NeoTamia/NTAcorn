# M4 acceptance: integration MVP

Milestone M4 (spec M4, kept outside the repository) makes NTAcorn usable end to end from the UI. Its
acceptance (lot Z, spec M4 4.4 and 4.6) replays the NTA-73 flow in a browser, on an instance that
`install.sh` installs on a throwaway Docker host, with a second node (M2) and the fake GitHub (M3),
then NTA-44, the permissions and the authentication. Playwright drives the UI; NTAcorn is never
driven through its CLI or its database, except where a criterion says so.

## Running the acceptance

```bash
bun install --frozen-lockfile
bunx playwright install chromium
bun run test:acceptance:m4                                # the nine criteria, criterion 9 included
bun run test:acceptance:m4 --skip-checks                  # criteria 1 to 8, as in CI
bun run test:acceptance:m4 --report report.md             # also writes the verdicts and their evidence
bun run test:acceptance:m4 --artifacts <dir>              # keeps screenshots, traces and reports there
bun run test:acceptance:m4 --grep '\[[1-3]\]'             # only some criteria (no criterion 9)
bun run test:acceptance:m4 --keep                         # leaves everything in place to inspect it
bun run test:acceptance:m4 --hold                         # sets the world up and waits (see below)
```

Prerequisites: Docker with the Compose and Buildx plugins and the right to run a privileged
container, Git, Chromium for Playwright, and these free loopback ports, each movable with its
variable:

| Port  | Variable             | Use                                                     |
| ----- | -------------------- | ------------------------------------------------------- |
| 18680 | `M4_EDGE_HTTP_PORT`  | Edge of the installed instance, HTTP                    |
| 18681 | `M4_EDGE_HTTPS_PORT` | Same, HTTPS: the web app, the API and the deployed apps |
| 18682 | `M4_AGENT_PORT`      | `acorn-agent` of node 2 (mTLS)                          |
| 18683 | `M4_NODE_HTTP_PORT`  | `acorn-caddy` of node 2, HTTP                           |
| 18684 | `M4_NODE_HTTPS_PORT` | Same, HTTPS                                             |
| 18685 | `M4_GITHUB_PORT`     | Fake GitHub (REST API and web pages), through its proxy |
| 18686 | `M4_OIDC_PORT`       | Fake OIDC provider (and its GitHub OAuth endpoints)     |
| 18687 | `M4_CONTROL_PORT`    | The run's control API, called by the specs only         |

Nothing reads `.env` or `~/.acorn`. The run uses the Compose project `ntacorn-m4`
(`M4_COMPOSE_PROJECT`) and builds the images `ntacorn-m4.local/ntacorn-{api,web,caddy,agent}:m4`
from the checkout (`M4_SKIP_BUILD=1` reuses them). Everything else lives inside the two
Docker-in-Docker hosts, whose anonymous volumes `down --volumes` removes.

### Layout

```text
machine loopback                    ntacorn-m4 network                   host (docker:dind)
browser (Playwright) --https-->  127.0.0.1:18680/18681 ------------->  install.sh in /opt/acorn:
                                                                         acorn-caddy, api, web,
fake GitHub 127.0.0.1:18685  <--  proxy on <gateway>:18685  <--------   postgres, redis
fake OIDC   127.0.0.1:18686  <--  proxy on <gateway>:18686  <--------   (api: github.m4.test,
control API 127.0.0.1:18687 (specs)                                       oidc.m4.test)
node 2 agent 127.0.0.1:18682 --> node2:7443 <-----------------------   api: node2.m4.test
node 2 edge  127.0.0.1:18683/18684                                    node2 (docker:dind):
                                                                         deploy/agent/compose.yaml
```

[`tests/m4/run.ts`](../tests/m4/run.ts):

1. builds the four images and starts the two hosts of
   [`tests/m4/compose.yaml`](../tests/m4/compose.yaml), then loads the images into them;
2. starts the fake GitHub (the M3 driver, `acme/sample-app` made from the sample app) and the fake
   OIDC provider of `packages/test-utils`, each behind a proxy on its fixed port (see below);
3. runs `install.sh --yes` in the host, exactly as on a fresh server (`ACORN_URL=https://acorn.m4.localhost:18681`,
   images from the run's registry), and keeps the bootstrap link it prints;
4. applies the test overlay [`tests/m4/instance.override.yaml`](../tests/m4/instance.override.yaml)
   to the installed Compose project, fetches the edge's internal CA and waits for the API;
5. starts Playwright with [`tests/m4/playwright.config.ts`](../tests/m4/playwright.config.ts): one
   test per criterion in [`tests/m4/specs/acceptance.e2e.ts`](../tests/m4/specs/acceptance.e2e.ts),
   in order. The specs ask the run, through its control API, for what GitHub, a CI or the operator of
   node 2 does, and for Docker observations of the two hosts;
6. writes the report from Playwright's results and the evidence lines of each criterion, removes
   the hosts and the images, then runs criterion 9.

### What only the test adds

The installed instance is the one `install.sh` writes. The run adds only what the test world needs
and says why:

- **The overlay** gives the API the fake GitHub (`ACORN_GITHUB_API_URL`, `ACORN_GITHUB_WEB_URL`), the
  fake's `file://` clones (`ACORN_GIT_ALLOW_FILE_URLS`, the repositories mounted at the path of
  their clone URL), the generic OIDC provider and the GitHub sign-in on the fake OIDC provider, host
  entries for the fakes and node 2, and a 5 s agent heartbeat. `install.sh` does not take sign-in
  provider secrets yet (NTA-95): they are plain test values here.
- **Names.** The browser resolves `*.localhost` itself, but Bun maps every `*.localhost` name to the
  loopback in a container, whatever `/etc/hosts` says. The fakes and node 2 therefore use
  `*.m4.test` names: the API container resolves them through its host entries, and Chromium through
  `--host-resolver-rules=MAP *.m4.test 127.0.0.1`.
- **The proxies.** Each fake announces its own loopback origin in what it serves (discovery document,
  REST URLs). Its proxy publishes it on the loopback and on the Compose network's gateway, and
  rewrites that origin into the public one, so the browser and the API container use the same URLs.
- **The repositories.** The fake GitHub's repositories live in the run's directory. The run copies
  them into the host, owned by uid 1000 (git refuses another owner's repository, and the CI runner's
  uid is not 1000), before each webhook that announces a change.
- **Node 2** runs `deploy/agent/compose.yaml` as shipped, with the variables of the join command the
  UI shows (the operator fills in the agent address and the bind address).
  [`tests/m4/agent.override.yaml`](../tests/m4/agent.override.yaml) makes the agent trust the edge's
  internal CA and adds a TCP forwarder in its network namespace
  ([`tests/m4/forward.ts`](../tests/m4/forward.ts)): the control plane URL is under `*.localhost`,
  so the forwarder stands in for a DNS record.
- **TLS in the browser.** The edge serves `tls internal` certificates for `*.localhost`: the browser
  ignores the chain (`ignoreHTTPSErrors`); the run itself checks the API against the internal CA.
- **The GitHub App manifest.** The web CSP allows `form-action 'self' https://github.com` only, so
  Chromium refuses the post to the fake GitHub. Criterion 3 records the refusal, then runs the
  manifest step in a browser context with `bypassCSP`, and its report says so (see below).
- **Network changes.** Chromium aborts its requests with `net::ERR_NETWORK_CHANGED` whenever the
  machine's network configuration changes, which a Docker daemon causes at container starts and
  stops (on a shared workstation, other projects' too). Navigations, and the restart, deploy and
  terminal steps, are replayed up to five times, at once, when, and only when, one of the page's
  requests failed that way ([`tests/m4/specs/support/network.ts`](../tests/m4/specs/support/network.ts)).
  Each replay is a `retried:` line of the criterion's report; any other failure fails the criterion
  at once.
- **Token expiry.** Criterion 8 moves the expiry of a personal token into the past in PostgreSQL,
  as if its 30 days went by: no shorter expiry can be chosen in the UI.

### `--hold`

`--hold` sets the world up, prints the state file and waits for Ctrl+C (or SIGTERM) with the fakes
and the control API running, without running Playwright. Criteria then replay against it while specs
are written:

```bash
M4_STATE=/tmp/ntacorn-m4-XXXXXX/state.json bun playwright test -c tests/m4/playwright.config.ts --grep '\[3\]'
```

A criterion that already ran leaves its state (the owner exists after criterion 1).

## The criteria and how they are verified

| #   | Criterion (spec M4 4.6)                                                                                                                 | What the test does and checks                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| --- | --------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 1   | Clean install by `install.sh`: owner through the bootstrap link, public sign-up off                                                     | `GET /auth-config` says `bootstrapRequired`; the bootstrap link opens the page, the token leaves the address bar; the owner is created and signed in (`GET /users/me` has `owner`); `/auth-config` then says `bootstrapRequired: false`, `registrationEnabled: false`; the link opened again says the instance has an owner and `POST /bootstrap` again is refused; the sign-up page is refused, and so is an unknown NTAuth account                                                                                                                                                                                                                                                       |
| 2   | Email and password with TOTP, then GitHub OAuth (fake) and generic OIDC                                                                 | TOTP turned on from `/auth/account` with the code computed by WebCrypto ([`tests/m4/totp.ts`](../tests/m4/totp.ts), RFC 6238) from the secret shown; sign-out, then email and password lead to `/auth/two-factor` and the code signs in; "Continue with GitHub" and "Continue with NTAuth" sign the same owner in through the fake provider, which recorded both authorizations                                                                                                                                                                                                                                                                                                            |
| 3   | From the UI: a server online, the GitHub App and a linked repository, a push on `main` deploys production, GitHub status `success`      | "Add server": the join command shown once is copied with its button (the clipboard holds the text shown) and run on node 2; the dialog goes from `pending` to `online`. `/git`: the manifest flow, `/git/callback` stores the App; the installation webhook lists `acme/sample-app`. Project `shop`, resource `api` from the repository, linked from `/git/resources/:id` with the trigger `branch main` waiting for the CI; production variables `GREETING` (secret, shown masked, value never in the page) and `COLOR=blue`. A push on `main` (CI pending, then passing) gives a GitHub deployment of `production` that ends `success` with its URL, and the app answers with the secret |
| 4   | A pull request gives a preview with basic auth, its URL in the GitHub status                                                            | Preview policy enabled from `/previews/:projectId` with basic auth; PR 1 opened with a passing CI: GitHub deployment `preview/pr-1`, transient, `success`, `environment_url` `https://api-pr-1-shop...`; that URL answers 401 without and 200 with the credentials; the page lists PR 1 `active` with its URL                                                                                                                                                                                                                                                                                                                                                                              |
| 5   | Live logs, restart and terminal (admin) from the UI                                                                                     | Deployment page, runtime stream: the start line, "Live", and a request made while the page is open appears in the log; "Restart" gives a new container start time and the app answers again; the palette's "Open a terminal in api" connects and `echo m4-$((6*7))` prints `m4-42` in xterm.js                                                                                                                                                                                                                                                                                                                                                                                             |
| 6   | A viewer sees no action button, the API refuses with 403, the audit records it; a deployer limited to previews cannot deploy production | Invitations from `/users/invitations` (link shown once), accounts created from the links. The viewer sees none of 16 action buttons on 9 pages (the owner sees Deploy on the same page); deploy, restart, project creation and terminal answer 403; `/settings/audit?action=authz.denied` lists the refusals. The deployer (Deployer, "previews only") has no Deploy button on production and gets 403 there, and has Deploy on the pr-1 preview, where the API accepts it                                                                                                                                                                                                                 |
| 7   | NTA-44: a variable changed during a deployment is pending, the running deployment is not altered                                        | A push whose build sleeps 45 s starts a deployment in the background; on the resource page the variables editor says the revision is deploying, `COLOR=green` (a resource variable, which wins over the environment's `blue`) is saved and the page says "Saved as a pending change"; the deployment ends active with `COLOR=blue`, the resource page shows "Changes pending"; Deploy from the UI then runs with `green` and the alert is gone                                                                                                                                                                                                                                             |
| 8   | No v1 route without authentication (enumeration); tokens follow scope and expiry                                                        | Every operation of `/openapi/json` under `/api/v1`, except `/auth/*` and the routes the guard declares public, is called without credentials: all answer 401. A token limited to "read" reads projects and gets 403 on restart; a token with every right gets `TOKEN_EXPIRED` once expired; a revoked token gets 401                                                                                                                                                                                                                                                                                                                                                                       |
| 9   | Non-regression                                                                                                                          | The M1 acceptance in full (its own `bun run check` and the integration tests), then the M2 and M3 acceptances with `--skip-checks`, each report kept in the evidence; skipped by `--skip-checks`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |

Criterion 9 runs each acceptance in its own Compose projects (`ntacorn-m4-m1*`, `-m2*`, `-m3*`), on
ports chosen for lot Z, each movable with an `M4_M1_*`, `M4_M2_*` or `M4_M3_*` variable named after
the acceptance's own (`M4_M2_AGENT_PORT` moves `M2_AGENT_PORT`):

| Run | Ports                                                                                             | Edge and network                            |
| --- | ------------------------------------------------------------------------------------------------- | ------------------------------------------- |
| M1  | PostgreSQL 55581, Redis 56501, API 18744, edge 18753 and 18754                                    | `acorn-caddy-m4-m1`, `acorn-platform-m4-m1` |
| M2  | PostgreSQL 18745, Redis 18746, API 18747, agent 18748, node 18749 and 18750, edge 18751 and 18752 | `acorn-caddy-m4-m2`, `acorn-platform-m4-m2` |
| M3  | PostgreSQL 55580, Redis 56500, API 18740, fake GitHub 18741, edge 18742 and 18743                 | `acorn-caddy-m4-m3`, `acorn-platform-m4-m3` |

## Evidence

With `--artifacts <dir>`, the run keeps there: `install.log` (the bootstrap token masked), one
`criterion-<n>.md` per criterion with its verdict and evidence lines, the screenshots each criterion
takes (`criterion-<n>-*.png`), Playwright's screenshots and traces of every test (`playwright/`), its
HTML report (`html/`) and JSON results, the logs and reports of criterion 9 (`criterion-9-M<n>.log`, `m<n>-report.md`). Without it, they live in the
run's temporary directory, removed at the end unless `--keep`. Secrets (bootstrap token, join
token, client secrets, the fake GitHub's keys) are masked in every log the run writes.

The CI job `M4 acceptance` (`.github/workflows/ci.yaml`) runs it with `--skip-checks` and uploads the
report and the evidence; the `quality`, `integration` and M1 to M3 acceptance jobs are criterion 9.

## Found by the M4 acceptance

Fixed in separate commits, each with its test, for the pilot to accept or hand back to the owning lot:

1. **A secret variable made every deployment fail** (`fix(core)`): the configuration engine writes it
   as an `acorn` reference, the Docker runtime refuses references (`UNSUPPORTED`) and nothing
   resolved them (`SecretResolver` is M5), while M4-D relies on the built-in encrypted variables. The
   pipeline now hands the agent a spec whose `acorn` references carry the values the deployment's
   context loaded when it started; the stored snapshot keeps the references. A rollback gets the
   current value of a secret.
2. **The browser terminal never connected on an installed instance** (`fix(web)`): the production CSP
   listed the API as `connect-src https://api...`, which CSP3 does not match against
   `wss://api.../api/v1/terminal`. The dev server sets no CSP, so the web E2E could not see it.

3. **The previews integration test read the GitHub status too early** (`test(api)`): the status is
   posted after the activation, asynchronously; under the load of the M1 acceptance (criterion 9)
   the test found `in_progress` only. It now waits for it, as the same file does elsewhere.

Left open, to turn into tickets:

4. **The heartbeat integration test "an agent answering for another server is refused" is racy**
   (`apps/api/tests/integration/servers.integration.test.ts`): under load, one of its three ticks
   can be absorbed by a heartbeat already in flight, which answered before the test changed the
   agent's answer, and the server stays `online`. It failed once in three full integration runs on
   a loaded workstation, never in eight runs of the file alone. Its fix (waiting for the in-flight
   heartbeat) belongs to the M2 owners. When it fails, criterion 9 is KO with the M1 report saying
   which test.
5. **The CSP's `form-action` allows `https://github.com` only**: the GitHub App manifest cannot be
   posted to GitHub Enterprise Server, nor to the fake GitHub. No variable adds an origin; criterion
   3 runs that step with `bypassCSP` and records the refusal in its evidence. The policy could
   follow the GitHub web URL the API is configured with.
   **Resolved (NTA-98)**: it follows `ACORN_GITHUB_WEB_URL` (deviation 207 of the developer guide).
6. **`install.sh` takes no sign-in provider secret nor SMTP password** (NTA-95, known): the overlay
   gives the OIDC and GitHub sign-in values directly. **Resolved (NTA-95)**: `install.sh` takes them
   as files ([install](install.md#sign-in-providers-and-mail)); the overlay still sets the values.
7. **The environment page saves a variable during a deployment without saying it is pending**: only
   the resource page knows the live revision ("Saved as a pending change"); the environment page
   shows the "changes pending" badge of the resource afterwards. Criterion 7 therefore changes a
   resource variable. **Resolved (NTA-100)**: the environment page names the deployments in flight.
8. **Platform URLs leave out the edge port**: the GitHub deployment statuses name
   `https://api-production-shop.apps.acorn.m4.localhost/` while this edge listens on 18681. Only an
   edge on another port than 443 is concerned. **Resolved (NTA-101)**: the API reads
   `ACORN_EDGE_HTTPS_PORT`, which `compose.production.yaml` passes on, and keeps a port other than 443.
9. **The terminal is reachable from the command palette only**, not from the resource page.
   **Resolved (NTA-102)**: the resource page has a Terminal button for whoever may open one.

Notes on the test world, not defects: the run reports the CI of a pushed commit as pending before
it delivers the `push`, as a workflow starting would, so that the CI gate is what releases the
deployment; and it copies the repository into the host before the webhook leaves, since the API may
fetch as soon as it gets it. Bun resolves every `*.localhost` name to the loopback inside a
container, whatever `/etc/hosts` says, hence the `*.m4.test` names and node 2's forwarder.
