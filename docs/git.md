# M3 acceptance: Git and previews

Milestone M3 (spec M3, kept outside the repository) connects GitHub to NTAcorn: one GitHub App per
instance created through GitHub's manifest flow, repositories linked to resources, branch and tag
triggers behind a CI gate, pull request previews and the GitHub Deployments API. Its acceptance runs
against the fake GitHub of `packages/test-utils` (owner decision M3-D): no GitHub secret in CI and
deterministic runs. The run against the real GitHub is manual; see [Real GitHub](#real-github-manual).

## Running the acceptance

```bash
bun install --frozen-lockfile
bun run test:acceptance:m3                      # the nine criteria, M1 and M2 included in criterion 9
bun run test:acceptance:m3 --skip-checks        # criteria 1 to 8 only
bun run test:acceptance:m3 --report report.md   # also writes the verdicts and their evidence
bun run test:acceptance:m3 --keep               # leaves everything in place to inspect it
```

Prerequisites: Docker with the Compose and Buildx plugins, Git, curl, and the loopback ports reserved
to lot S (spec M3 6.4). Nothing reads `.env` or `~/.acorn`.

| What                                           | Default                                                                                                       | Override                                                                                                                                                                                                                            |
| ---------------------------------------------- | ------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Compose project of PostgreSQL and Redis        | `ntacorn-m3`                                                                                                  | `M3_COMPOSE_PROJECT`                                                                                                                                                                                                                |
| PostgreSQL, Redis                              | 55540, 56460                                                                                                  | `M3_POSTGRES_PORT`, `M3_REDIS_PORT`                                                                                                                                                                                                 |
| API (on the host), fake GitHub (in the script) | 18610, 18611                                                                                                  | `M3_API_PORT`, `M3_GITHUB_PORT`                                                                                                                                                                                                     |
| Edge                                           | `acorn-caddy-m3`, 18612 and 18613                                                                             | `M3_EDGE_CONTAINER`, `M3_EDGE_HTTP_PORT`, `M3_EDGE_HTTPS_PORT`                                                                                                                                                                      |
| Edge network, Compose project, image           | `acorn-platform-m3`, `ntacorn-m3-edge`, built                                                                 | `M3_PLATFORM_NETWORK`, `M3_EDGE_COMPOSE_PROJECT`, `M3_CADDY_IMAGE`                                                                                                                                                                  |
| Criterion 9, M1 run                            | PostgreSQL 55541, Redis 56461, API 18614                                                                      | `M3_M1_POSTGRES_PORT`, `M3_M1_REDIS_PORT`, `M3_M1_API_PORT`                                                                                                                                                                         |
| Criterion 9, M2 run                            | projects `<M3_COMPOSE_PROJECT>-m2*`, ports 18620 to 18627, edge `acorn-caddy-m3-m2` on `acorn-platform-m3-m2` | `M3_M2_POSTGRES_PORT`, `M3_M2_REDIS_PORT`, `M3_M2_API_PORT`, `M3_M2_AGENT_PORT`, `M3_M2_NODE_HTTP_PORT`, `M3_M2_NODE_HTTPS_PORT`, `M3_M2_EDGE_HTTP_PORT`, `M3_M2_EDGE_HTTPS_PORT`, `M3_M2_EDGE_CONTAINER`, `M3_M2_PLATFORM_NETWORK` |
| Criterion 8, preview TTL and sweeper period    | `30s`, 5000 ms                                                                                                | `M3_PREVIEW_TTL`, `M3_PREVIEW_SWEEP_MS`                                                                                                                                                                                             |
| Observation of "nothing happens"               | 10000 ms                                                                                                      | `M3_QUIET_MS`                                                                                                                                                                                                                       |

[`tests/poc/m3.ts`](../tests/poc/m3.ts) then:

1. compiles the CLI and runs it with its own `HOME`;
2. starts PostgreSQL and Redis ([`tests/poc/m3/compose.yaml`](../tests/poc/m3/compose.yaml)), builds
   the edge image and starts `acorn-caddy-m3` from [`deploy/edge/compose.yaml`](../deploy/edge/compose.yaml)
   as shipped, on its own network;
3. starts the fake GitHub in its own process ([`tests/poc/m3/github.ts`](../tests/poc/m3/github.ts)),
   with the repository `acme/sample-app` made from the [sample app](../tests/fixtures/sample-app);
4. starts the API on the host with a fresh administrator token and instance key, pointed at the fake
   GitHub (`ACORN_GITHUB_API_URL`, `ACORN_GITHUB_WEB_URL`), with `ACORN_PUBLIC_URL` as the origin
   GitHub reaches it at and `ACORN_GIT_ALLOW_FILE_URLS=true`, since the fake GitHub's repositories are
   cloned over `file://`;
5. replays the criteria below. NTAcorn is driven through the CLI only. GitHub's side (the browser on
   the manifest page, the installation, pushes, tags, pull requests, CI results) goes through the fake
   GitHub, which signs and delivers the webhooks GitHub would send. The CLI, the fake GitHub's records
   (deployments and their statuses), `curl --resolve` against the edge's internal CA, `psql` and
   Docker observe the result;
6. removes what it created: the objects labelled with the run's instance id, the Compose projects and
   their volumes, the edge and its image, the fake GitHub's repositories and its temporary directory.
   Criterion 9 runs after the M3 instance is gone, through the same edge, which goes last.

The CI job `M3 acceptance` (`.github/workflows/ci.yaml`) runs it with `--skip-checks` and uploads
the report; the `quality`, `integration`, `M1 acceptance` and `M2 acceptance` jobs are criterion 9.

## The criteria and how they are verified

| #   | Criterion (spec M3 6.5)                                                     | What the script does and checks                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| --- | --------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | App through the manifest flow, secrets encrypted, never returned nor logged | `acorn git app setup` writes the manifest page; the script posts its form to the fake GitHub as a browser would and follows the redirect to the API callback; `acorn git app show` gives the fake App's id; an `installation` webhook makes `acme/sample-app` appear in `acorn git repos`. `git_apps` and `preview_policies` hold `enc:v1:` ciphertexts only; at the end of the run, no line of the App key, webhook or client secret, installation token, basic auth password, admin token or instance key appears in the API log nor in any CLI or API answer        |
| 2   | `sample-app` linked to `api`; trigger `branch main` to production, CI gate  | `acorn resource create api --git …`, `acorn resource link api acme/sample-app` (repository id of the fake GitHub), a first deploy, `acorn trigger add api --branch main` with `requireCiPass` on the production environment                                                                                                                                                                                                                                                                                                                                            |
| 3   | Push on `main`: nothing while the CI is pending, then revision N+1          | A commit and its `push` (202), a pending check run and status: no new revision nor GitHub deployment for 10 s; the CI passes (`check_run`, `status`): revision N+1 `active`, trigger `git_push`, on the pushed commit; the GitHub deployment of `production` went `in_progress` then `success`, `environment_url` on the primary host, which serves the new deployment                                                                                                                                                                                                 |
| 4   | A tag `v1.0.0` fires the trigger `tag v*`                                   | `acorn trigger add api --tag 'v*'`, a tag push on the head of `main`: a revision with trigger `git_tag` on that commit, its `sourceRef.ref` `refs/tags/v1.0.0` and `v1.0.0@<sha>` in `acorn status api` (NTA-92), and its GitHub deployment `success`. GitHub deployments name the exact commit, so each one is matched to its NTAcorn deployment through the `deploymentId` of its payload                                                                                                                                                                            |
| 5   | A pull request deploys `pr-<n>` with basic auth and `PREVIEW_URL`           | `acorn preview policy --enable --basic-auth preview:<file>`, `acorn var set GREETING=from-preview --profile preview`; PR 1 opened with a passing CI: environment `pr-1` of kind `preview`, `api-pr-1-shop.ntacorn.localhost` answers 401 without and 200 with the credentials, the container has `PREVIEW_URL` (the URL of the resource itself, exposed resources only) and the preview profile (absent from production), the GitHub deployment `preview/pr-1` is transient and `success` with the preview URL. `synchronize` gives revision 2 in the same environment |
| 6   | Closing it removes the environment and its objects                          | `closed`: `pr-1` leaves `acorn env list` and `acorn preview list`, no container, network or volume of it is left (its `retain` volume included, I33), every GitHub deployment of `preview/pr-1` is `inactive`                                                                                                                                                                                                                                                                                                                                                          |
| 7   | Fork, signature, redelivery                                                 | PR 2 from the fork `mallory/sample-app` (head only at `refs/pull/2/head`): `awaiting_approval`, no environment nor deployment for 10 s; `acorn preview approve 2 --sha <head>` deploys it, the fetcher getting that head by its SHA. A push with a forged signature gets 401 `WEBHOOK_SIGNATURE_INVALID`; the redelivery of the push of criterion 3 (same `X-GitHub-Delivery`) creates no revision nor GitHub deployment                                                                                                                                               |
| 8   | A failed CI drops the trigger; the TTL sweeper                              | A push whose CI fails: no revision, and a later success of the same commit deploys nothing either. `acorn preview policy --ttl 30s`, PR 3 opened and left alone: the sweeper removes `pr-3` and its GitHub deployments become `inactive`                                                                                                                                                                                                                                                                                                                               |
| 9   | Non-regression                                                              | After the M3 instance is removed: `bun run test:acceptance` (M1, with `bun run check` and the integration tests) through `acorn-caddy-m3`, then `bun run test:acceptance:m2 --skip-checks`, whose own criterion 9 is the M1 run                                                                                                                                                                                                                                                                                                                                        |

## Real GitHub (manual)

This run is not automated: it needs a GitHub App that the owner creates in an account or organization
they control (creating one in the NeoTamia organization is the owner's decision, M3-D) and a public
HTTPS URL for GitHub's webhooks and redirects. Nothing below runs in CI, and no GitHub secret is
stored in the repository: the App's private key, webhook secret and client secret stay encrypted in
the instance's database.

### What is needed

- A test repository on GitHub with the sample app (`tests/fixtures/sample-app` at its root) and a
  GitHub Actions workflow that reports a check, for instance a job that runs `bun build server.ts`.
  Add a second account (or ask someone) to open a pull request from a fork for criterion 7.
- A public HTTPS URL that forwards to the API, chosen by the owner. With Nook, while `bun run dev`
  serves `https://api.ntacorn.localhost`, `nook tunnel alias api.ntacorn` publishes it through ngrok;
  `nook run --tunnel cloudflare` or `--funnel` (Tailscale Funnel) are the other Nook options. Any other
  tunnel works too. GitHub must reach `POST /api/v1/webhooks/github` and the browser must reach
  `GET /api/v1/git/github/app/callback`; every other route stays behind the admin token.
- The edge on a host whose preview and platform hostnames resolve, if the preview URLs must open from
  GitHub's page: the local `*.localhost` names still work for `curl --resolve` checks on the host.

### Steps

1. Start the stack as in the [developer guide](README.md), with `ACORN_PUBLIC_URL` set to the public
   URL (it builds the manifest's webhook and redirect URLs) and without `ACORN_GITHUB_API_URL` and
   `ACORN_GITHUB_WEB_URL`, which then default to `https://api.github.com` and `https://github.com`.
   Never set `ACORN_GIT_ALLOW_FILE_URLS` here.
2. `acorn git app setup --name "<unique App name>"` (add `--org <organization>` for an organization
   App) and open the printed page in a browser signed in to GitHub as the owner. GitHub shows the App
   from the manifest; create it. GitHub redirects to the callback and NTAcorn stores the App.
   Check `acorn git app show`: the App id and client id, never a secret.
3. Install the App on the test repository from its page (`acorn git app show` prints the install URL),
   then `acorn git repos` lists it.
4. Replay criteria 2 to 8 with the CLI, using the test repository instead of `acme/sample-app`:
   `acorn resource link api <owner>/<repo>`, `acorn trigger add api --branch main`, a push on `main`
   (the deployment waits for the workflow), `git tag v1.0.0 && git push --tags`, a pull request with
   `acorn preview policy --enable --basic-auth <user>:<file>`, a push on its branch, closing it, a
   pull request from a fork and `acorn preview approve <n> --sha <head>`, a workflow made to fail.
5. Check GitHub's side: the repository's **Deployments** page (and the pull request's timeline) shows
   `production` and `preview/pr-<n>` with their states and URLs; **Settings > Developer settings >
   GitHub Apps > <App> > Advanced** lists the deliveries, where **Redeliver** replays one (criterion 7:
   nothing new happens) and the response of a delivery with a bad signature is a 401.
6. For the TTL, set `acorn preview policy --ttl 10m` before opening a pull request and wait for the
   sweeper's next pass after the TTL.
7. Clean up: `acorn preview destroy <n>` for any preview left, `acorn git app remove`, then delete the
   App on GitHub (its page, **Advanced > Delete GitHub App**) and stop the tunnel.

Record the outcome of each criterion with its evidence (CLI output, screenshots of the Deployments
page, delivery ids) in the milestone's tracking ticket.

## Who may link a repository (lot J7)

Owners and admins link any repository the GitHub App reaches. Anyone else with `manageGit` on a
resource (a project admin) links only repositories of the installations the project allows, which
owners and admins keep (security review M13, NTA-120):

```bash
acorn project installations list --project shop
acorn project installations allow acme --project shop   # the installation's account or id
acorn project installations deny 12345 --project shop
```

The web app has the same list under **Repository access** on the project page. A refused link answers
`GIT_INSTALLATION_NOT_ALLOWED` (403). Removing an installation from the list keeps the links already
made: their resources still build, deploy on push and may change their path.
