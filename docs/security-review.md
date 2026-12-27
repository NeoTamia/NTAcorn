# Security review before the first release

End-to-end review of NTAcorn asked by spec M5 (3.3) before any release proposal to `main`. It
covers `dev` at `3ab8232` (M1 to M5 delivered) and the fixes of branch `lot/security-review`. Lot J6
(branch `lot/j6-security-fixes`) then fixed the medium findings and four low ones: each is marked
below with its commit and its regression test. Lot J7 (branch `lot/j7-edge-hardening`, owner
decisions of 2026-12-27) then hardened the edge: a read-only Docker API proxy for `acorn-caddy`, an
allowlist of custom label directives in place of the H6 denylist (which closes M12), and repository
links restricted per project (M13). Lot J8 (branch `lot/j8-low-findings`) then fixed the nine low
findings left as tickets and the CA fingerprint of M5 (NTA-112), each with its regression test.

## Summary

| Severity | Found | Fixed (security review) | Fixed (lot J6) | Fixed (lot J7) | Fixed (lot J8) | Left as tickets |
| -------- | ----- | ----------------------- | -------------- | -------------- | -------------- | --------------- |
| Critical | 0     | 0                       | 0              | 0              | 0              | 0               |
| High     | 7     | 7                       | 0              | 0              | 0              | 0               |
| Medium   | 13    | 0                       | 12             | 1 (M13)        | 0              | 0               |
| Low      | 13    | 0                       | 4              | 0              | 9              | 0               |

Lot J8 also finished M5, which lot J6 had fixed in part: the join command now pins the instance CA.

M12 was fixed first by lot J6 (`caddy validate` on the edge); lot J7 closes it at the API with the
allowlist of directives, and keeps the `caddy validate` check as a second barrier. Lot J7 also
hardened H5 and H6 (the edge's Docker proxy, the allowlist).

No finding gives an anonymous caller code execution or data access: every high finding needs a
signed-in role (project admin, deployer) or write access to a linked repository. Three of the
highs, however, end in root on the host or in the secrets of other projects, so the fixes below are
a condition of the release.

Severity scale:

- **critical**: an unauthenticated actor gains code execution, full data access or arbitrary account takeover;
- **high**: an explicit control is fully defeated with real consequences (2FA bypass, cross-project read or write, authenticated code execution on the host);
- **medium**: a real boundary violation with a limited blast radius or uncommon preconditions;
- **low**: minor disclosure, or an effect that needs sustained effort for little gain.

## Method and coverage

- Source review against the invariants of the specs (I13, I22 to I25, I31, I34, M2-C, M3-C, M4-B,
  M4-C, M4-E, M5-A to M5-D), with the `security-audit` skill: architecture map, six focused
  hunters in parallel (authentication, authorization and IDOR, mTLS and agent, Git and webhooks,
  runtime and edge, secrets and outbound requests), then terminal, web headers and `install.sh`
  reviewed directly. Every high finding was re-traced and reproduced before its fix.
- Local evidence only: throwaway harnesses, `caddy adapt` in a container without network, a label
  propagation check on the local Docker daemon, and the regression tests of each fix against a
  disposable PostgreSQL and Redis (Compose project `ntacorn-sec`, ports 18900 and 18901 on
  127.0.0.1, removed afterwards). No external service was contacted.
- Not covered in depth: `apps/cli` (only its config file modes), the Vue components beyond XSS
  sinks, and a live caddy-docker-proxy merge test (H7 and M10 say what remains to validate). The
  skill's JSON ledger and validators were not produced: this document is the deliverable.

Checks after the fixes: `bun run check` passes, the API integration suite passes (173 tests), the
Docker runtime integration test passes, and the unit suites of `secrets`, `edge-caddy` and
`runtime-docker` pass.

## High findings (fixed)

### H1. A passkey counts as the admin second factor, but password sign-in never asks for it

- **Fixed** in `12c17d1` `fix(api): require the passkey of passkey-only admins at sign-in`.
- **Principal:** anyone who knows the password of an owner or admin (phished, reused, leaked).
- **Scenario:**
  1. `requireTwoFactorForAdmins` is on. Admin A meets it with a passkey and has no TOTP.
  2. The attacker calls `POST /api/v1/auth/sign-in/email` with A's email and password.
  3. Better Auth's two-factor step only runs for users with `twoFactorEnabled` (TOTP), so a full session cookie comes back.
  4. The session authenticator accepts it, because A `hasPasskey`. The attacker is admin on the password alone.
- **Evidence:** `apps/api/src/auth/authenticators.ts:94` accepted `twoFactorEnabled || hasPasskey`; the passkey plugin never sets `twoFactorEnabled`.
- **Fix:** a Better Auth `after` hook on `/sign-in/email` (`apps/api/src/auth/better-auth.ts`, `passkeyFactorOnPasswordSignIn`). While the requirement is on, an owner or admin with a passkey and no TOTP gets `403 PASSKEY_REQUIRED`, and the new session is deleted. It runs after the password check, so a wrong password still answers 401 and reveals nothing. Deviation 125 updated.
- **Regression test:** `apps/api/tests/integration/auth.integration.test.ts`, "an admin whose second factor is a passkey cannot sign in with the password alone".

### H2. A secret reference with `..` escapes the path the owner bound (Vault, Infisical)

- **Fixed** in `9490432` `fix(secrets): keep secret ref keys below the bound path`.
- **Principal:** a project admin (`manage Variable`) of project A.
- **Scenario:**
  1. An owner binds one Vault provider to project A (`path: project-a`) and project B (`path: project-b`).
  2. A's admin sets a variable `secretRef: { provider, key: "../project-b#DB_PASSWORD" }`, then deploys.
  3. `locate` joins it to `project-a/../project-b`. The request URL `.../v1/secret/data/project-a/../project-b` is normalized by fetch to `.../data/project-b`. Further `../` segments reach any mount the token reads.
  4. The value is injected into A's container, and A's admin reads it through the terminal.
- **Evidence:** `packages/secrets/src/vault/index.ts:40-46`; `packages/secrets/src/infisical/index.ts:35-41` builds `secretPath=/project-a/../project-b` the same way (server-side resolution not verified). Both hunters reproduced the Vault case with a fake fetch.
- **Fix:** `leavesScope` in `packages/secrets/src/support.ts`. Both providers answer `SECRET_NOT_FOUND`, before any request, for a key with a `.` or `..` segment (backslash counted as a separator).
- **Regression test:** `packages/secrets/tests/unit/scope.test.ts`.

### H3. A resource spec can borrow another resource's repository link, or send its token to any host

- **Fixed** in `b9f7a17` `fix(api): keep the repository link of a resource out of its spec`.
- **Principal:** a project admin (`manage Resource`).
- **Scenario A (cross-project):**
  1. A's admin `PATCH`es its resource with `source.repository.repositoryLinkId` set to project B's link (visible to any viewer of B in `GET /resources/:id`).
  2. On deploy, `createGitCredentialPort.forSource` mints an installation token for B's repository.
  3. The fetcher sends it to the URL of A's spec. With B's clone URL, B's private code is built into A's resource and readable through the terminal; with an attacker URL, the token itself leaks.
- **Scenario B (own link):** the admin keeps its own link and changes `url` to `https://attacker.example/x.git`. The fetcher answers git's 401 with `x-access-token:<token>`, reproduced against a local TLS server.
- **Evidence:** `packages/contracts/src/common.ts:71` makes the field writable; `apps/api/src/git/github.ts:150-155` never compares the link with the resource; `packages/git/cli/src/index.ts:136-137` scopes the credential to the spec's origin.
- **Fix:** `ensureLinkUnchanged` in `apps/api/src/control-plane/catalog.ts`. A spec cannot set `repositoryLinkId` at creation, and an update must keep both the link and its clone URL. Only `PUT /resources/:id/repository` sets them. Previews are not affected: they write through the repositories.
- **Regression test:** `apps/api/tests/integration/git.integration.test.ts`, "repository link of a spec".

### H4. A preview seed can restore another project's database backup

- **Fixed** in `4199a95` `fix(api): seed previews only from the project's own backups`.
- **Principal:** a project admin (`manage Project`) of project A.
- **Scenario:**
  1. `PUT /projects/<A>/preview-policy/seed` with `source: { kind: "s3", policyId: <B's policy> }`. Policy ids are listed by `GET /resources/:id/backup-policies`, readable by a viewer of B.
  2. A pull request on A's repository creates a preview.
  3. The seeder restores B's latest backup into A's preview database, decrypted with the instance backup key.
- **Evidence:** `apps/api/src/backups/service.ts:231-241` only checked the `prod-snapshot` source; `apps/api/src/backups/engine.ts:454-467` restored any run.
- **Fix:** `ensureOwnBackup` in `apps/api/src/backups/service.ts` requires a postgres backup of the project itself. The engine checks it again at seed time, for policies stored before the fix.
- **Regression test:** `apps/api/tests/integration/backups.integration.test.ts`, "preview seeds".

### H5. Edge labels inherited from an image give the Docker socket, so root on the host

- **Fixed** in `91550eb` `fix(runtime-docker): refuse edge labels inherited from an image`.
- **Principal:** anyone who can deploy an image of their choice, or push the Dockerfile of a linked repository (a fork pull request once approved, too).
- **Scenario:**
  1. The image carries `LABEL caddy=pwn.example caddy.reverse_proxy=unix//var/run/docker.sock`.
  2. Docker merges image labels into container labels; checked on the local daemon (`docker inspect` shows both keys next to the Compose ones).
  3. caddy-docker-proxy reads the labels of every container of the daemon (no filter is configured) and creates the site, even for an unexposed resource (I10 defeated).
  4. `acorn-caddy` mounts the Docker socket (`:ro` does not stop API writes). A `POST /containers/create` with a host bind through `pwn.example` gives root on the host and every tenant.
- **Evidence:** spec labels were filtered (`packages/project-config/src/derive.ts:201`), but nothing ever read the image's `Config.Labels`; socket mounts in `compose.production.yaml:213` and `deploy/edge/compose.yaml`.
- **Fix:** in `packages/runtime/docker/src/adapter/index.ts`, `apply` inspects each service image before `compose up` and answers `EDGE_LABEL_CONFLICT` when it carries `caddy` labels. When the image was not on the node (Compose pulls it, for a rollback after a prune, say), the created containers are checked, removed and refused if they hold an edge label the emitter did not write.
- **Regression tests:** `packages/runtime/docker/tests/unit/runtime/adapter.test.ts` (refused before Compose; containers removed after a pull).
- **Hardened** by lot J7 in `536a717` `feat(deploy): read Docker through a read-only proxy in acorn-caddy`: `acorn-caddy` no longer mounts the Docker socket. caddy-docker-proxy reads Docker through `acorn-docker-proxy`, which answers GET only, on the endpoints it calls (see Hardening), so a future routing bug no longer ends in host root. Tests: `packages/edge/caddy/tests/integration/caddy-edge.test.ts`, "acorn-caddy reads Docker through the proxy, which refuses writes, files and other clients", and `packages/edge/caddy/tests/unit/compose.test.ts`.

### H6. Custom edge labels reach the Docker socket, the edge's secrets and its certificate keys

- **Fixed** in `fe627da` `fix(edge-caddy): refuse custom labels that reach past the route`.
- **Principal:** a project admin who sets `exposure.http.customLabels`.
- **Scenario:** only `reverse_proxy`, `redir` and `tls*` were reserved (owner decision Q11). `caddy adapt` (Caddy 2.11.9, no network) accepts all of these:
  - `caddy.forward_auth: unix//var/run/docker.sock` with `.uri` and `.method POST`: requests to the Docker API, the same host takeover as H5;
  - `caddy.templates`: the resource's own app answers `{{env "CLOUDFLARE_API_TOKEN"}}` and Caddy renders the token of the DNS zone;
  - `caddy.handle_path.root: "* /data"` with `file_server`: serves the ACME account and every tenant's TLS private key;
  - `php_fastcgi`, `log` outputs (writes files of the edge), `import`, `invoke`, `bind`, `metrics`.
- **Evidence:** `packages/edge/caddy/src/custom-labels.ts:34-38`.
- **Fix:** these directives are refused at any depth (`isUnsafeEdgeKey`, `EDGE_LABEL_CONFLICT`). A value with a brace outside a placeholder is refused too: `caddy adapt` rejects such a Caddyfile, and one bad label stops caddy-docker-proxy from applying any route update. README updated.
- **Regression tests:** `packages/edge/caddy/tests/unit/labels.test.ts`.
- **Hardened** by lot J7 in `2715141` `feat(contracts): allow only safe directives in custom edge labels` (owner decision of 2026-12-27, replacing the denylist and Q11's "any other key"): `validateCustomEdgeLabels` (`packages/contracts/src/edge-labels.ts`) accepts only `header`, `request_header`, `reverse_proxy.header_up` and `header_down`, `encode`, `redir`, `rewrite`, `uri`, `respond`, `request_body.max_size` and site matchers, each with arguments Caddy loads, and values that keep to request and response placeholders. Key segments are read as caddy-docker-proxy reads them, so an ordering prefix (`caddy.1_forward_auth`, which passed the denylist), an isolating suffix or another case hides nothing. `validateResourceSpec` runs it, so the API refuses such a resource (`VALIDATION_ERROR`, `EDGE_LABEL_CONFLICT` for routing keys) before any deployment; the edge checks the labels again when it generates them. Tests: `packages/contracts/tests/unit/edge-labels.test.ts` (allowed, refused and trapped labels) and `packages/edge/caddy/tests/unit/labels.test.ts`.

### H7. A project admin can attach the instance's own API or web host

- **Fixed** in `1c0e7f7` `fix(api): refuse custom domains on the instance's own hosts`.
- **Principal:** a project admin (`manage Domain`).
- **Scenario:**
  1. The API and web hosts are labels of their containers (`compose.production.yaml:138`), not domain rows, so the unique index did not cover them.
  2. The admin attaches `ACORN_API_HOST` to a resource, whose DNS already points at the edge.
  3. caddy-docker-proxy merges sites with the same address across containers (the wildcard design relies on it), so the resource joins the control plane's site: part of the sign-in traffic, cookies and passwords included, reaches the tenant's upstream.
- **Status:** confirmed by lot J6 on a lab caddy-docker-proxy 2.13.1 (Caddy 2.11.9, image `acorn-caddy`, its own label prefix, loopback ports): a container labelled like the API (`caddy=api.lab.test`, `caddy.reverse_proxy={{upstreams 80}}`) and a tenant attaching the same host merge into one site, `api.lab.test { reverse_proxy <api>:80 <tenant>:80 }`, load balanced: 3 of 8 requests to the API host reached the tenant. The fix below is therefore required, not a precaution.
- **Fix:** `ControlPlaneDependencies.reservedHosts` (hosts of `ACORN_PUBLIC_URL`, `BETTER_AUTH_URL`, `ACORN_WEB_URL` and `CORS_ORIGINS`, set in `apps/api/src/index.ts`). `attachDomain` answers `DOMAIN_TAKEN` for them.
- **Regression test:** `apps/api/tests/integration/catalog.integration.test.ts`, "the hosts of the API and the web app cannot be attached".

## Medium findings (tickets)

### M1. The 2FA requirement is not checked for API tokens

- **Fixed** in `7a3948a` `fix(api): require the admin second factor for API tokens too` (NTA-108): The token authenticator runs the session's check (`ensureSecondFactor`, TOTP or passkey) on the token's current roles.
- **Regression test:** `apps/api/tests/integration/auth.integration.test.ts`, "the API token of an admin without a second factor gets TWO_FACTOR_REQUIRED too".
- **Principal:** an admin without a second factor, or anyone holding their token.
- **Scenario:** a member creates a `*` token, is later promoted to admin, or the owner turns the setting on after admins created tokens. `createApiTokenAuthenticator` rebuilds the principal with current roles and no 2FA check, so the account keeps full admin rights without ever enrolling.
- **Evidence:** `apps/api/src/auth/authenticators.ts:110-123`.
- **Fix:** share the elevated-role check of the session authenticator (TOTP, or the H1 rule) and call it for token principals. Test: promote a member holding a token, turn the setting on, expect `TWO_FACTOR_REQUIRED`.

### M2. An admin can demote or remove an owner

- **Fixed** in `372ad16` `fix(api): let only an owner demote or remove an owner` (NTA-109): `ensureMayChange` in `apps/api/src/auth/service.ts`: changing or removing an owner, or replacing or revoking its pending owner invitation, needs an owner or the administrator token; the last owner still cannot go.
- **Regression test:** `apps/api/tests/integration/tokens.integration.test.ts`, "only an owner demotes or removes an owner, and the last owner stays".
- **Principal:** an organization admin, while there are two or more owners.
- **Scenario:** `PATCH /users/<owner> {role: "member"}` or `DELETE /users/<owner>`. `ensureMayGrant` only checks the granted role; the repository only protects the last owner.
- **Evidence:** `apps/api/src/auth/service.ts:130-133, 285-299, 393-406`.
- **Fix:** refuse (403) when the target is an owner and the caller is neither an owner nor the admin token; same for replacing an owner's pending owner invitation.

### M3. OAuth and OIDC sign-in links accounts by verified email and skips TOTP

- **Fixed** in `0573197` `fix(api): ask the second factor after a provider sign-in` (NTA-110, owner decision): a provider sign-in of a user with TOTP gets Better Auth's pending two-factor step and goes to `/auth/two-factor`; a passkey user goes back to `/auth/login?error=PASSKEY_REQUIRED` (`secondFactorOnProviderSignIn`). Implicit linking stays, with `trustedProviders: []` and `requireLocalEmailVerified: true`, so only an email the provider verified links. `docs/acceptance-m4.md` section 2 and the M4 acceptance updated.
- **Regression test:** `apps/api/tests/integration/oauth.integration.test.ts`, "second factor after a provider sign-in (NTA-110)".
- **Principal:** someone who controls the victim's mailbox.
- **Scenario:** the attacker verifies the victim's address on GitHub or Google, then uses "Continue with GitHub". `accountLinking: { enabled: true }` links implicitly, and the session is issued without TOTP (deviation 125 accepts the IdP as the factor). The account is taken over, admins included.
- **Evidence:** `apps/api/src/auth/better-auth.ts:182`; Better Auth `oauth2/link-account.mjs`.
- **Fix (owner decision):** `disableImplicitLinking: true` with linking from the account page, and adjust `docs/acceptance-m4.md` section 2.

### M4. The control plane follows an agent's redirects to plain HTTP, with method and body

- **Fixed** in `6ec5c15` `fix(transport-mtls): never follow a redirect of an agent` (NTA-111): `mtlsFetch` forces `redirect: "manual"`, which no caller can override.
- **Regression test:** `packages/transport/mtls/tests/integration/mtls.test.ts`, "never follows a redirect of the agent, whatever the request asks" (a 307 to a plain HTTP sink that must see no request).
- **Principal:** a compromised node (agent operator, or code execution in the agent container).
- **Scenario:** the agent answers a control-plane call with `307 Location: http://<internal host>/...`. `mtlsFetch` sets no redirect policy, so Bun follows it without TLS, pin or chain check; POST bodies are kept on 307 and 308, and up to 300 characters of a JSON `detail` come back in `AGENT_REJECTED`. This is SSRF from the API's networks (reproduced with local servers).
- **Evidence:** `packages/transport/mtls/src/fetch.ts:91-98`; `packages/agent-client/src/errors.ts:28-38`.
- **Fix:** `session.fetch(input, { ...rest, redirect: "manual" })`, which the caller cannot override; test with a 307 to a local sink that must see no request.

### M5. An agent's first join over plain HTTP trusts whoever answers

- **Fixed** in `60fa200` `fix(agent): require https for the first join outside loopback` (NTA-112): the first join refuses an `http` control plane URL unless its host is `localhost`, `127.0.0.0/8` or `::1`, or `ACORN_ALLOW_HTTP_CONTROL_PLANE=true` (development only, documented in `apps/agent/README.md` and forwarded by `deploy/agent/compose.yaml`); the join follows no redirect. The CA fingerprint in `joinCommand` was left to lot J8 (below).
- **Regression test:** `apps/agent/tests/unit/agent.test.ts`, "joins over plain HTTP only on loopback, or with the development flag".
- **Completed** by lot J8 in `e40b799` `fix(agent): check the instance CA fingerprint before the first join` (NTA-112): the join command of `POST /servers` and of a rotation carries `ACORN_CA_FINGERPRINT`, the SHA-256 of the instance CA certificate. On its first start the agent reads the certificate from the public `GET /api/v1/agents/ca`, compares its fingerprint and stops with `AGENT_REJECTED` before the token and the CSR leave; the join answer must bring the same CA. Without the variable (a join command of an older control plane) it logs `agent.ca_not_pinned` and joins as before.
- **Regression tests (lot J8):** `apps/agent/tests/unit/agent.test.ts`, "joins only a control plane whose CA has ACORN_CA_FINGERPRINT, checked before the token leaves (NTA-112)"; `apps/api/tests/integration/servers.integration.test.ts`, "the join command pins the instance CA, which any agent may read first (NTA-112)"; the M2 acceptance, criterion 1.
- **Status:** needs validation (is `http://` meant for production?).
- **Principal:** a network attacker on the path of a node's first join.
- **Scenario:** `ACORN_CONTROL_PLANE_URL` accepts `http:`. The attacker either answers with their own CA and `controlPlaneSubject` (consistent with themselves, so `checkJoinResponse` accepts it, and they then drive the node's Docker), or replays the sniffed token first and gets the node's place.
- **Evidence:** `apps/agent/src/env.ts:78-82`; `apps/agent/src/certificates/join.ts:88-95`.
- **Fix:** refuse `http:` outside loopback (or behind a test-only flag), and add the CA fingerprint to `joinCommand` for the agent to compare.

### M6. Live runtime logs of `env`-only secrets are not redacted after a restart

- **Fixed** in `22e36b3` `fix(runtime-docker): keep env-only secrets in the tmpfs for redaction` (NTA-113): every secret value of a deployment is written to its tmpfs, `env` ones included; only the `file` targets are mounted.
- **Regression test:** `packages/runtime/docker/tests/unit/runtime/secrets.test.ts`, "keeps env-only secrets in the tmpfs, unmounted, so logs stay redacted after a restart".
- **Principal:** a project viewer (`read Deployment`).
- **Scenario:** a deployment has only `env` secrets, so no tmpfs file is written. After an agent or API restart the in-memory map is empty, the redactor falls back to identity, and `GET /deployments/:id/logs?stream=runtime&follow=true` shows any secret the app prints (M5-D says every line).
- **Evidence:** `packages/runtime/docker/src/adapter/index.ts:215-231, 532-549`.
- **Fix:** always store the deployment's secret values in `secretFiles` (mount only the `file` targets), or fail closed when no redactor can be built.

### M7. A fork approval is not tied to the commit that was reviewed

- **Fixed** in `5d1ad46` `fix(api): bind a fork preview approval to the reviewed head commit` (NTA-114, owner decision): `POST /projects/:projectId/previews/:pr/approve` takes `{ headSha }` (`acorn preview approve <pr> --sha <commit>`, the head shown by the web page); a newer head answers `CONFIG_CONFLICT` with that head and waits for an approval of its own.
- **Regression test:** `apps/api/tests/integration/git.integration.test.ts`, "a fork approval covers the reviewed head only: a new push needs a new approval (NTA-114)".
- **Principal:** the author of a fork pull request, with no rights on the repository.
- **Scenario:** the admin reviews commit X. The attacker pushes Y. The `synchronize` webhook replaces the held row's `commitSha`, and `acorn preview approve <n>` releases every held row of the PR, so Y deploys with the template's variables. This needs a push between review and approval, which the attacker cannot time: medium rather than high.
- **Evidence:** `apps/api/src/control-plane/triggers.ts:332, 396-423`; `packages/database/src/repositories/git-gates.ts:193-205`; the route has no body (`apps/api/src/routes/v1.ts:302-306`).
- **Fix:** make the approval carry the head SHA and release only that commit (409 with the current head otherwise). This changes the API, the CLI and the web UI.

### M8. A deployer can deploy the code of an unapproved fork pull request

- **Fixed** in `579745f` `fix(core): refuse a manual deploy of an unapproved fork commit` (NTA-115, owner decision): the fetcher asks `SourceFetchContext.allowCommitOutsideRefs` before fetching a commit no branch or tag holds; the pipeline allows `pull_request` deployments and the commits a pull request deployment of the project already ran (`pendingTriggers.pullRequestDeployed`). Otherwise the deployment fails with `PREVIEW_FORK_NOT_APPROVED`.
- **Regression test:** `apps/api/tests/integration/git.integration.test.ts`, "a manual deployment refuses a commit only an unapproved fork pull request holds (NTA-115)", and `packages/git/cli/tests/integration/fetcher.integration.test.ts`.
- **Principal:** a project deployer (no `manage` right), alone or with a fork author.
- **Scenario:** `POST /resources/:id/deployments {ref: <40-hex head SHA of a fork PR>}`. The clone lacks the object, so the fetcher runs `git fetch origin <sha>`; GitHub serves `refs/pull/*/head` from the base repository, so unreviewed fork code runs in production with its secrets. Reproduced with a local `file://` repository.
- **Evidence:** `packages/git/cli/src/index.ts:164-170`; `packages/core/src/pipeline.ts:369-371`.
- **Fix:** allow the by-SHA fetch only for pull request deployments, and otherwise require the commit to be reachable from a branch or tag.

### M9. A trigger pattern can freeze the API (ReDoS)

- **Fixed** in `d360937` `fix(contracts): match trigger patterns without backtracking` (NTA-116): the glob runs as a state-set automaton (`globMatches`), linear in the name length; checked equal to the old RegExp on 126 000 random cases.
- **Regression test:** `packages/contracts/tests/unit/git.test.ts`, "matches in linear time, whatever the stars (no ReDoS)" (patterns that took more than 120 s now under 500 ms in all).
- **Principal:** a project admin who writes the pattern, plus anyone who can push a branch name.
- **Scenario:** `**a**a**a**a**a**a**ac` passes `validateTriggerPattern` and compiles to a backtracking RegExp. A 100-character branch name takes 1.6 s with 6 groups and more than 120 s with 8. The git worker runs in the API process, so the API stops answering.
- **Evidence:** `packages/contracts/src/git.ts:518-563`.
- **Fix:** a linear glob matcher (two pointers with a backtrack index), or a cap on `*` groups and name length.

### M10. Wildcard-zone matcher names can collide between tenants

- **Fixed** in `a4645ab` `fix(edge-caddy): name wildcard matchers with a full SHA-256 of the host` (NTA-117): the matcher name is `@acorn-<SHA-256 of the host>`.
- **Regression test:** `packages/edge/caddy/tests/unit/labels.test.ts` and, on a live acorn-caddy, `packages/edge/caddy/tests/integration/caddy-edge.test.ts`, "wildcard_dns01 tenants whose hosts share a short hash keep their own handle (NTA-117)".
- **Status:** confirmed by lot J6 on the lab caddy-docker-proxy 2.13.1 of H7: `t439599.lab.test` and `t622382.lab.test` share the FNV-1a hash `9675895b` (found in half a second), and their labels merge into `@acorn-9675895b { host t439599... ; host t622382... }` with `handle @acorn-9675895b { reverse_proxy <tenant A> <tenant B> }`: 3 of 8 requests to A's host reached B. With the fix, each host keeps its own matcher and handle, 8 of 8.
- **Principal:** a project admin using `wildcard_dns01` on the shared zone.
- **Scenario:** the matcher name is a 32-bit FNV-1a hash of the host, so a colliding host is cheap to find. Merged under one `*.<zone>` site, two tenants would share a matcher and its `handle` (traffic leak), or the merged config would be rejected (the zone's updates stop).
- **Evidence:** `packages/edge/caddy/src/labels.ts:177`; `packages/contracts/src/naming.ts:62`.
- **Fix:** derive the matcher name from the resource id or a full SHA-256 of the host.

### M11. A restore authorizes neither its target nor its run beyond organization roles

- **Fixed** in `ebd2360` `fix(api): authorize restores on the projects of the run and target` (NTA-118): the subject loader resolves `:runId` and `:policyId` to their resource, so project roles apply to the backup routes; `restore` checks the run's organization and `manage` on a different target resource.
- **Regression test:** `apps/api/tests/integration/backups.integration.test.ts`, "a restore is authorized on the run's project and on its target, by project roles".
- **Principal:** an organization admin; reachable across organizations once several exist (one organization in M4-A).
- **Scenario:** `POST /backup-runs/:runId/restore` resolves no project from `:runId`, looks the run up without its organization, and accepts any `body.resourceId`.
- **Evidence:** `apps/api/src/authz/routes.ts:250-257`; `apps/api/src/backups/engine.ts:289`.
- **Fix:** check the run's organization and `manage` on the target resource in `service.restore`, and resolve `:runId` in the subject loader.

### M12. One unknown custom label can freeze the edge for every tenant

- **Fixed** by lot J7 with the allowlist of H6 (`2715141`): a label outside it is refused when the API stores the resource, so it never reaches the edge; a spec stored before the allowlist fails its own deployment at the configuration step. Every allowlisted label set is served by a live acorn-caddy, then a later route of another container still applies (`caddy-edge.test.ts`, "every allowlisted custom label set loads"), and passes the `caddy validate` check below ("every allowlisted custom label set passes the edge's caddy validate").
- **Second barrier**, first fix of lot J6 in `c54737c` `fix(edge-caddy): validate custom labels with the edge's Caddy first` (NTA-119), kept by lot J7: it still works behind the Docker proxy, since the runtime runs `caddy validate` through its own socket (lot J7 fixed its render of ordering prefixes in `7fa5a21`). The Docker runtime renders the labels of each service with custom labels as caddy-docker-proxy does and runs `caddy validate` in the edge container before Compose (`createCaddyLabelCheck`, `edgeLabelCheck`); a refusal answers `EDGE_LABEL_CONFLICT` with Caddy's error.
- **Regression test:** `packages/runtime/docker/tests/unit/runtime/adapter.test.ts`, "refuses custom edge labels the edge's Caddy cannot load, before Compose (NTA-119)", and the live check in `packages/edge/caddy/tests/integration/caddy-edge.test.ts`.
- **Status:** checked by lot J6 on the lab caddy-docker-proxy: an unknown directive only loses its own site (caddy-docker-proxy logs "Removing invalid block" and applies the rest), but a block that adapts and fails when Caddy provisions it (`caddy.@bad.path_regexp: "("`) makes Caddy refuse the whole merged configuration ("Failed to send configuration"): a route added afterwards for another tenant was not applied.
- **Principal:** a project admin.
- **Scenario:** a `caddy.<unknown directive>` label passes the key check; caddy-docker-proxy then fails to adapt the whole Caddyfile and keeps the last good config, so no route, domain or certificate change of any tenant applies while the label stays.
- **Fix:** the directive allowlist of H6, or a `caddy adapt` check of the generated route before deploying.

### M13. Every project admin can link any repository the instance's GitHub App reaches

- **Fixed** by lot J7 in `d09fe5e` `feat(api): restrict repository links to the project's installations` (NTA-120, owner decision of 2026-12-27: a project is a boundary for repository access). Linking a repository to a resource needs an owner or an admin (`manageGit` on the GitHub App), or an installation in the project's allowlist (`project_git_installations`), which owners and admins keep through `GET`, `PUT` and `DELETE /projects/:projectId/git/installations[/:installationId]`, `acorn project installations allow|deny|list` and the Repository access panel of the project page. Otherwise `PUT /resources/:id/repository` answers `GIT_INSTALLATION_NOT_ALLOWED` (403). Existing links stay valid, and a resource may keep and edit the repository it is linked to; the list starts empty, so after the upgrade only owners and admins link new repositories until they allow installations.
- **Regression tests:** `apps/api/tests/integration/git.integration.test.ts`, "a project admin links repositories of the installations its project allows; links made stay"; `packages/database/tests/integration/git-repositories.integration.test.ts`, "projectInstallations"; `apps/api/tests/unit/authz-routes.test.ts`, "installations a project may link repositories from"; `apps/cli/tests/unit/git.test.ts`.
- **Status:** owner decision taken (2026-12-27).
- **Principal:** a project admin of project A.
- **Scenario:** `PUT /resources/:id/repository {owner, repo}` searches every installation, including other teams' private repositories; a build and the terminal then reveal the source, and that repository's pushes fire A's triggers.
- **Evidence:** `apps/api/src/control-plane/git.ts:131-156, 207-226`; `PROJECT_ADMIN_EXTRA_GRANTS` in `packages/permissions/src/grants.ts`.
- **Fix:** a per-project allowlist of installations or repositories, set by an organization admin.

## Low findings

| Id  | Finding                                                                                                                                                                                                                      | Evidence                                                                                  | Fix                                                                                     |
| --- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------- |
| L1  | The device approval page pre-fills the code from the URL, defaults to scope `*` and does not name the requesting client: a phished admin approves an attacker's `acorn login` in one click.                                  | `apps/web/app/pages/auth/device.vue:27-30`; `apps/api/src/auth/service.ts:533-545`        | Make the user type the code, show the client name and age, default to a narrower scope. |
| L2  | `ACORN_TRUSTED_PROXIES` defaults to the whole `acorn-platform` /24, where the API, the web app and the edge live: a compromised web container picks its own rate-limit bucket and audit IP. Tenants are not on that network. | `compose.production.yaml:84`; `apps/api/src/auth/rate-limit.ts:112-126`                   | Give `acorn-caddy` a fixed address and trust only it.                                   |
| L3  | A read-only API token can accept an invitation: `signed-in` rules skip the scope check.                                                                                                                                      | `apps/api/src/authz/guard.ts:116`; `apps/api/src/auth/service.ts:470-480`                 | Sessions only on the accept route, or `*` scope for mutating signed-in routes.          |
| L4  | Renewal pins the fingerprint the agent reports, not the certificate the CA signed.                                                                                                                                           | `apps/api/src/agent/certificates.ts:233-241`                                              | Pin `ca.fingerprint(certificatePem)` and refuse a mismatch.                             |
| L5  | The join token holder chooses the endpoint the heartbeat connects to every 15 s; the error codes reveal open ports.                                                                                                          | `apps/api/src/control-plane/servers.ts:128`                                               | Declare the expected endpoint host at `POST /servers` and compare it at join.           |
| L6  | `signCsr` signs any key type (M2-C says P-256), and renewal is scheduled from the expiry the agent reports.                                                                                                                  | `packages/transport/mtls/src/ca.ts:190-203`; `apps/api/src/agent/heartbeat.ts:105`        | Check the CSR key type and curve; derive the expiry from the pinned certificate.        |
| L7  | The redactor misses the JSON-escaped form of a value, base64 at a non-aligned offset (`Basic` headers) and lowercase percent-encoding.                                                                                       | `packages/secrets/src/redact.ts:20-27`                                                    | Add those variants to `variantsOf`.                                                     |
| L8  | `secrets.bind` does not check the project's organization, and `forRef` loads any provider by id.                                                                                                                             | `apps/api/src/secrets/service.ts:106-107`; `apps/api/src/secrets/registry.ts:80-85`       | Compare organizations in both.                                                          |
| L9  | Every signed-in user reads secret provider endpoints and bindings (project ids, Vault paths), and the URL schema allows userinfo (`https://user:pass@vault`).                                                                | `apps/api/src/authz/routes.ts:195-201`; `packages/contracts/src/secrets.ts:22`            | Refuse userinfo; restrict bindings to `manageInstance`.                                 |
| L10 | A captured signed webhook can be replayed under a new `X-GitHub-Delivery`, which the HMAC does not cover (for example to redeploy an old commit).                                                                            | `packages/git/github/src/provider.ts:93-110`; `apps/api/src/control-plane/git.ts:313-337` | Deduplicate on a SHA-256 of the body too.                                               |
| L11 | A `paas.yaml` symlink makes the control plane read a file outside the clone; parse errors reveal whether it exists and its key names.                                                                                        | `apps/api/src/worker/workspace.ts:11-14`                                                  | Resolve it with `resolveInside` (or refuse symlinks) and check its size first.          |
| L12 | The manifest callback silently replaces an existing GitHub App, dropping every installation and link.                                                                                                                        | `packages/database/src/repositories/git-links.ts:109-117`                                 | Refuse unless the manifest request asked to replace.                                    |
| L13 | Another tenant's custom label holding a certificate path stops `servedBy` from removing that certificate.                                                                                                                    | `packages/edge/caddy/src/certificates/install.ts`                                         | Match only `tls` keys of managed containers.                                            |

Fixed by lot J6 (NTA-121), each with its regression test:

- **L4** in `286d410` `fix(api): pin the renewed agent certificate the CA signed`: the pin is `ca.fingerprint` of the signed certificate, and a mismatching report fails the renewal with the old pin kept (`servers.integration.test.ts` and `heartbeat.test.ts`, "(L4)").
- **L7** in `dd633a1` `fix(secrets): redact JSON-escaped and unaligned base64 secret forms`: `variantsOf` adds the JSON-escaped form, base64 at offsets 1 and 2 and lowercase percent-encoding (`packages/secrets/tests/unit/redact.test.ts`, "(L7)").
- **L11** in `77eaf2c` `fix(api): read paas.yaml only from inside the checkout`: a symlink is followed only inside the clone, the file is capped at 1 MiB (`apps/api/tests/unit/workspace.test.ts`).
- **L12** in `e7955b2` `fix(api): never replace a configured GitHub App through the manifest`: the manifest request and its callback answer `CONFIG_CONFLICT` while an App is configured (`git.integration.test.ts`, the manifest flow).

Fixed by lot J8 (NTA-121), each with its regression test, checked to fail without the fix:

- **L1** in `d95fd7e` `fix(web): have the device page ask for the code and name the client`: the verification URL no longer carries the code and the page ignores one in its URL, so the user types the code the terminal shows; `POST /tokens/device/inspect` returns the client name, when it asked and when the code expires, which the page shows before the approval; the scopes default to `read` and `deploy`, `*` is opt-in (`tokens.integration.test.ts`, "the approval page sees the client's name and age, never in the link (L1)"; `apps/web/tests/unit/components/core.test.ts`, "(L1)").
- **L2** in `62b90dd` `fix(deploy): trust X-Forwarded-For from acorn-caddy's address only`: `acorn-caddy` has the fixed address `.2` of `ACORN_PLATFORM_SUBNET` (`172.30.250.2`), outside the `ip_range` (`.128/25`) Docker hands out on `acorn-platform`, and `ACORN_TRUSTED_PROXIES` holds that address alone; `install.sh` derives the gateway, the range and the address from the subnet (`packages/edge/caddy/tests/unit/compose.test.ts`, "the edge is the only trusted proxy (L2)"; the install test, "Only the edge is a trusted proxy (L2)", where 21 device-code requests from the web container with forged `X-Forwarded-For` end in 429).
- **L3** in `b2220c1` `fix(api): keep narrowed API tokens off mutating signed-in routes`: a `signed-in` route other than GET and HEAD needs a session or a token of scope `*` (`POST /config/validate` is marked read-only); otherwise `FORBIDDEN`, audited as `authz.denied` (`tokens.integration.test.ts`, "a read-only API token cannot accept an invitation; the session can (L3)").
- **L5** in `1081f7d` `fix(api): compare the agent endpoint with the host declared for it`: `POST /servers` takes an optional `expectedEndpointHost` (`PATCH` changes it, `null` removes it; `acorn server add --endpoint-host`, the web form; migration `20261227112629_server_expected_endpoint_host`), compared with the endpoint host at the join before the token is spent (`VALIDATION_ERROR`); servers without one join from any host, as before. A failed heartbeat reports `AGENT_UNREACHABLE` with one message whatever the transport said (`servers.integration.test.ts`, "a declared endpoint host is the only one the token may join from; none keeps any host (L5)"; `heartbeat.test.ts`, "a refused port, a TLS failure, a bad answer and a timeout read the same (L5)").
- **L6** in `2d301e1` `fix(transport-mtls): sign ECDSA P-256 agent keys only`: `signCsr` reads the CSR's public key and refuses anything but ECDSA P-256; `CertificateAuthority.notAfter` gives the expiry of the certificate signed, which the join and the renewal store, and the heartbeat no longer writes the one the agent reports; an expiry later than any certificate of the CA (reported before) makes the certificate due (`packages/transport/mtls/tests/integration/ca.test.ts`, "signs only ECDSA P-256 keys (L6)"; `heartbeat.test.ts` and `servers.integration.test.ts`, "(L6)").
- **L8** in `fed6dee` `fix(api): keep secret providers inside their organization`: a binding to a project of another organization answers `PROJECT_NOT_FOUND`, and `forRef` refuses a provider of another organization than the environment's before decrypting its settings (`apps/api/tests/unit/secrets.test.ts` and `catalog.integration.test.ts`, "(L8)").
- **L9** in `0c452ef` `fix(api): show secret provider endpoints and bindings to owners only`: `GET /secret-providers/:id/bindings` needs `manageInstance`, the list and the read leave the endpoint out below it (names and kinds stay readable for secret references; the settings page offers the bindings to owners only), and the provider URLs refuse `user:password@` (`authz.integration.test.ts`, "secret providers below manageInstance (L9)").
- **L10** in `69aa429` `fix(api): deduplicate GitHub webhooks on a SHA-256 of their body`: `webhook_deliveries.body_sha256` (unique, migration `20261227113707_webhook_delivery_body`); a body already received within the retention is a redelivery whatever its delivery id (`packages/database/tests/integration/git.integration.test.ts`, "(L10)"; `apps/api/tests/integration/git.integration.test.ts`, the webhooks test).
- **L13** in `3eed1ff` `fix(edge-caddy): look only at managed tls labels in servedBy`: checked first, the lot J7 allowlist does not stop the finding (`caddy.header: X-Cert /data/acorn/certificates/<id>.crt` passes), so `servedBy` now reads only `caddy.tls` and `caddy_<n>.tls` of managed containers, whose value names the file itself (`packages/edge/caddy/tests/unit/served-by.test.ts`, both cases).

## Hardening (no reachable violation found)

- **Edge socket (done by lot J7):** `acorn-caddy` no longer mounts the Docker socket. Its caddy-docker-proxy reads Docker through `acorn-docker-proxy`, [wollomatic/socket-proxy](https://github.com/wollomatic/socket-proxy) 1.14.0 pinned by digest, in `compose.production.yaml`, `deploy/edge/compose.yaml` and `deploy/agent/compose.yaml` (kept equal by `packages/edge/caddy/tests/unit/compose.test.ts`):
  - **why this proxy:** it filters each HTTP method with an anchored regular expression on the path, where tecnativa/docker-socket-proxy and its linuxserver fork only toggle whole sections: their `CONTAINERS=1` also opens `GET /containers/<id>/archive` and `/export` (the files of every container, the API's secrets included), `/logs` and `/attach/ws`. It is a static Go binary in a `scratch` image (no shell, nothing else to exploit), maintained (releases through 2026-11), with signed images, a per-client allowlist and a socket watchdog;
  - **what it allows:** GET only, on `_ping`, `version`, `info`, `events`, `containers/json`, `containers/<64-hex id>/json` and `networks/<64-hex id>`, with or without the `/v1.N` prefix, and `HEAD /_ping`: exactly what caddy-docker-proxy 2.13.1 calls (its loader and generator, checked with the proxy's debug log). Every other request answers 403 (405 for other methods), from `acorn-caddy` only (`-allowfrom=acorn-caddy`);
  - **where:** on `acorn-edge-docker`, an internal network of the two containers only, with no published port; the proxy runs as nobody in the socket's group (`DOCKER_GID`), read-only, without capabilities, and stops when the socket goes away so that Docker restarts it;
  - **what is left:** a compromised edge still reads the configuration of every container (`containers/<id>/json` returns environment variables, `env` secrets included), since caddy-docker-proxy inspects its own container by id to find its networks and the proxy cannot tell that id from another. It can no longer write, exec, or read files, logs or images;
  - **unchanged:** the API (LocalAgent) and the agents keep the real socket: they attach the edge to networks and write the manual certificates into it through the Docker API, as before (`apps/agent/tests/integration/edge-certificates.integration.test.ts` and `packages/edge/caddy/tests/integration/manual-certificates.test.ts` run the proxied edge).
- **Image labels:** image labels under `re.neotamia.acorn.*` are inherited too (the Compose labels override the identity keys, not `probe` or `kind`). Consider refusing them like edge labels.
- **Cookies and passkeys:** cookies use the `__Secure-` prefix, not `__Host-`, so a sibling subdomain of the platform can set a parent-domain cookie (login CSRF; the Origin checks still stop mutations). Passkey `userVerification` is `preferred`; `required` would keep a PIN-less key from being a single factor.
- **Removed users** keep their sessions and tokens, with no roles. Revoke both on removal.
- **Static admin token:** no minimum length, and the 2FA requirement does not apply to it. Recommend `ACORN_ADMIN_TOKEN_DISABLED=true` once an owner exists.
- **Bootstrap:** its global rate-limit bucket can be kept full before the owner exists (DoS of the bootstrap). Delete the token file after use.
- **Fork previews** receive the template's variables once approved. Consider the `preview` profile only.
- **Webhooks:** no body size cap (Bun's 128 MiB default) before HMAC and decryption. Cap at 25 MiB.
- **Builds** run on the host daemon's default bridge and can reach host services on 0.0.0.0. Build arguments are visible in `ps` on the build node.
- **Log forwarder** `post` follows redirects with custom headers (`x-api-key`, `x-scope-orgid`). Add `redirect: "error"`, as the providers and notifications already do.
- **Backups:** local backup files are written with the default umask (0644), and backup sidecars lack the managed and instance labels (I13), so reconcile never cleans them up.
- **Image pulls** use the platform's `DOCKER_CONFIG`: tenants may pull private images the instance is logged in to.
- **Engine client:** `inspectImage` does not encode its reference; only trusted references reach it today.
- **`compose.production.yaml`** said every exposed resource is on `acorn-platform`; the runtime attaches the edge to the resources' own networks instead. Lot J8 fixed the network's comment with L2.
- **`ACORN_SECRETS_DIR`** names both the host directory of the instance secrets and, in the API container, the deployment tmpfs. A manual run reusing the `.env` value would write deployment secrets to disk. Rename one of them.

## Controls checked and found sound

- **Guard:** every v1 route has a rule; a route without one is refused (403); unknown or foreign ids give a subject only organization roles pass; bindings, triggers, preview templates and notification channels check their body ids.
- **Sessions:** CSRF on cookie mutations (Origin check plus Better Auth's own), `HttpOnly`, `Secure`, `SameSite=Lax`, the CORS list limited to `ACORN_URL`.
- **OIDC:** issuer pinned, ID token verification, PKCE and nonce.
- **Bootstrap and invitations:** the bootstrap is serialized with a timing-safe compare; invitations are 256-bit, hashed, single-use and bound to the invited email.
- **API tokens and device flow:** tokens are hashed, with expiry, revocation and scope narrowing; device codes are single-use.
- **mTLS (I22, I23):**
  - the join token is hashed and single-use in one conditional UPDATE;
  - a hostile CSR gets `CN=agent:<slug>`, `CA:FALSE`, `serverAuth` only (subject, SAN and extensions cannot be injected into `openssl`);
  - the agent refuses any client certificate without `clientAuth` and the exact control-plane CN;
  - the pin is checked on every path, terminal and SSE included.
- **Secrets:**
  - AES-256-GCM with random 96-bit nonces and associated data per row and column, so swapped or truncated ciphertexts fail;
  - versions are keyed HMACs;
  - tmpfs files are 0400 in 0700 directories, with UUID-checked paths;
  - no view returns a value or a credential.
- **Git:**
  - HMAC SHA-256 over the raw body with a constant-time compare;
  - the manifest `state` is 256-bit, hashed, single-use and 1-hour;
  - git runs with `--`, `--end-of-options`, `GIT_ALLOW_PROTOCOL=https`, no hooks, and the token in a credential helper;
  - clone tokens are scoped to one repository, read-only.
- **Runtime:**
  - argv arrays everywhere, with `sh -c` only on constant scripts;
  - Compose files go through a YAML serializer;
  - no host binds, privileged mode, capabilities or host network can be emitted;
  - names derive from ids.
- **Terminal (M4-E):** a signed, single-use session token valid for one minute, behind the `terminal` capability; the exec targets only running containers labelled with the resource, the instance and the server; fixed command; 15-minute idle close; audited.
- **Web:** a CSP with a per-page nonce, `frame-ancestors 'none'`, no `v-html`; the admin token lives in `sessionStorage`.
- **`install.sh`:** secrets from `/dev/urandom` written with `umask 077` and mode 0600; the edge on loopback unless told otherwise; PostgreSQL and Redis on an internal network.

## Is it ready for a first release?

Not as `dev` stood at `3ab8232`: H1 to H7 let a project admin, a deployer or a repository writer take the host or read other projects' secrets and data. With this branch merged, I would accept a first release for **instances whose project admins and deployers are trusted members of one team**, on these conditions:

1. Merge this branch, and validate H7 and M10 on a lab caddy-docker-proxy (done by lot J6: both confirmed).
2. Fix M1, M2, M4, M6 and M9 before the release: each is a small, local change (done by lot J6, with M3, M5, M7, M8, M10, M11 and M12).
3. Take the owner decisions on M3 (implicit account linking), M7 and M8 (fork policy), M13 (repository access) and the customLabels allowlist of H6 (M3, M7 and M8 decided and fixed by lot J6; M13 and the allowlist decided on 2026-12-27 and done by lot J7).
4. Move `acorn-caddy` to a read-only Docker socket proxy before offering NTAcorn to mutually untrusted tenants (done by lot J7). A compromised edge still reads the configuration of every container, environment included (see Hardening); the nine low findings left as tickets were fixed by lot J8, with the CA fingerprint of M5.
