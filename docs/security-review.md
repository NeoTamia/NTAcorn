# Security review before the first release

End-to-end review of NTAcorn asked by spec M5 (3.3) before any release proposal to `main`. It
covers `dev` at `3ab8232` (M1 to M5 delivered) and the fixes of branch `lot/security-review`.

## Summary

| Severity | Found | Fixed on this branch | Left as tickets |
| -------- | ----- | -------------------- | --------------- |
| Critical | 0     | 0                    | 0               |
| High     | 7     | 7                    | 0               |
| Medium   | 13    | 0                    | 13              |
| Low      | 13    | 0                    | 13              |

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
- **Left to do (hardening):** give caddy-docker-proxy a read-only Docker API proxy (containers and networks only) instead of the raw socket, so no future routing bug ends in host root.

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
- **Left to do:** an allowlist of directives (`header`, `encode`, `basic_auth`, `respond`, `handle` with allowlisted children...) instead of a denylist. This changes owner decision Q11 and belongs to the owner.

### H7. A project admin can attach the instance's own API or web host

- **Fixed** in `1c0e7f7` `fix(api): refuse custom domains on the instance's own hosts`.
- **Principal:** a project admin (`manage Domain`).
- **Scenario:**
  1. The API and web hosts are labels of their containers (`compose.production.yaml:138`), not domain rows, so the unique index did not cover them.
  2. The admin attaches `ACORN_API_HOST` to a resource, whose DNS already points at the edge.
  3. caddy-docker-proxy merges sites with the same address across containers (the wildcard design relies on it), so the resource joins the control plane's site: part of the sign-in traffic, cookies and passwords included, reaches the tenant's upstream.
- **Status:** the exact merged config was not tested on a live caddy-docker-proxy (needs validation), but the precondition is in the code. Fixed as a precaution.
- **Fix:** `ControlPlaneDependencies.reservedHosts` (hosts of `ACORN_PUBLIC_URL`, `BETTER_AUTH_URL`, `ACORN_WEB_URL` and `CORS_ORIGINS`, set in `apps/api/src/index.ts`). `attachDomain` answers `DOMAIN_TAKEN` for them.
- **Regression test:** `apps/api/tests/integration/catalog.integration.test.ts`, "the hosts of the API and the web app cannot be attached".

## Medium findings (tickets)

### M1. The 2FA requirement is not checked for API tokens

- **Principal:** an admin without a second factor, or anyone holding their token.
- **Scenario:** a member creates a `*` token, is later promoted to admin, or the owner turns the setting on after admins created tokens. `createApiTokenAuthenticator` rebuilds the principal with current roles and no 2FA check, so the account keeps full admin rights without ever enrolling.
- **Evidence:** `apps/api/src/auth/authenticators.ts:110-123`.
- **Fix:** share the elevated-role check of the session authenticator (TOTP, or the H1 rule) and call it for token principals. Test: promote a member holding a token, turn the setting on, expect `TWO_FACTOR_REQUIRED`.

### M2. An admin can demote or remove an owner

- **Principal:** an organization admin, while there are two or more owners.
- **Scenario:** `PATCH /users/<owner> {role: "member"}` or `DELETE /users/<owner>`. `ensureMayGrant` only checks the granted role; the repository only protects the last owner.
- **Evidence:** `apps/api/src/auth/service.ts:130-133, 285-299, 393-406`.
- **Fix:** refuse (403) when the target is an owner and the caller is neither an owner nor the admin token; same for replacing an owner's pending owner invitation.

### M3. OAuth and OIDC sign-in links accounts by verified email and skips TOTP

- **Principal:** someone who controls the victim's mailbox.
- **Scenario:** the attacker verifies the victim's address on GitHub or Google, then uses "Continue with GitHub". `accountLinking: { enabled: true }` links implicitly, and the session is issued without TOTP (deviation 125 accepts the IdP as the factor). The account is taken over, admins included.
- **Evidence:** `apps/api/src/auth/better-auth.ts:182`; Better Auth `oauth2/link-account.mjs`.
- **Fix (owner decision):** `disableImplicitLinking: true` with linking from the account page, and adjust `docs/acceptance-m4.md` section 2.

### M4. The control plane follows an agent's redirects to plain HTTP, with method and body

- **Principal:** a compromised node (agent operator, or code execution in the agent container).
- **Scenario:** the agent answers a control-plane call with `307 Location: http://<internal host>/...`. `mtlsFetch` sets no redirect policy, so Bun follows it without TLS, pin or chain check; POST bodies are kept on 307 and 308, and up to 300 characters of a JSON `detail` come back in `AGENT_REJECTED`. This is SSRF from the API's networks (reproduced with local servers).
- **Evidence:** `packages/transport/mtls/src/fetch.ts:91-98`; `packages/agent-client/src/errors.ts:28-38`.
- **Fix:** `session.fetch(input, { ...rest, redirect: "manual" })`, which the caller cannot override; test with a 307 to a local sink that must see no request.

### M5. An agent's first join over plain HTTP trusts whoever answers

- **Status:** needs validation (is `http://` meant for production?).
- **Principal:** a network attacker on the path of a node's first join.
- **Scenario:** `ACORN_CONTROL_PLANE_URL` accepts `http:`. The attacker either answers with their own CA and `controlPlaneSubject` (consistent with themselves, so `checkJoinResponse` accepts it, and they then drive the node's Docker), or replays the sniffed token first and gets the node's place.
- **Evidence:** `apps/agent/src/env.ts:78-82`; `apps/agent/src/certificates/join.ts:88-95`.
- **Fix:** refuse `http:` outside loopback (or behind a test-only flag), and add the CA fingerprint to `joinCommand` for the agent to compare.

### M6. Live runtime logs of `env`-only secrets are not redacted after a restart

- **Principal:** a project viewer (`read Deployment`).
- **Scenario:** a deployment has only `env` secrets, so no tmpfs file is written. After an agent or API restart the in-memory map is empty, the redactor falls back to identity, and `GET /deployments/:id/logs?stream=runtime&follow=true` shows any secret the app prints (M5-D says every line).
- **Evidence:** `packages/runtime/docker/src/adapter/index.ts:215-231, 532-549`.
- **Fix:** always store the deployment's secret values in `secretFiles` (mount only the `file` targets), or fail closed when no redactor can be built.

### M7. A fork approval is not tied to the commit that was reviewed

- **Principal:** the author of a fork pull request, with no rights on the repository.
- **Scenario:** the admin reviews commit X. The attacker pushes Y. The `synchronize` webhook replaces the held row's `commitSha`, and `acorn preview approve <n>` releases every held row of the PR, so Y deploys with the template's variables. This needs a push between review and approval, which the attacker cannot time: medium rather than high.
- **Evidence:** `apps/api/src/control-plane/triggers.ts:332, 396-423`; `packages/database/src/repositories/git-gates.ts:193-205`; the route has no body (`apps/api/src/routes/v1.ts:302-306`).
- **Fix:** make the approval carry the head SHA and release only that commit (409 with the current head otherwise). This changes the API, the CLI and the web UI.

### M8. A deployer can deploy the code of an unapproved fork pull request

- **Principal:** a project deployer (no `manage` right), alone or with a fork author.
- **Scenario:** `POST /resources/:id/deployments {ref: <40-hex head SHA of a fork PR>}`. The clone lacks the object, so the fetcher runs `git fetch origin <sha>`; GitHub serves `refs/pull/*/head` from the base repository, so unreviewed fork code runs in production with its secrets. Reproduced with a local `file://` repository.
- **Evidence:** `packages/git/cli/src/index.ts:164-170`; `packages/core/src/pipeline.ts:369-371`.
- **Fix:** allow the by-SHA fetch only for pull request deployments, and otherwise require the commit to be reachable from a branch or tag.

### M9. A trigger pattern can freeze the API (ReDoS)

- **Principal:** a project admin who writes the pattern, plus anyone who can push a branch name.
- **Scenario:** `**a**a**a**a**a**a**ac` passes `validateTriggerPattern` and compiles to a backtracking RegExp. A 100-character branch name takes 1.6 s with 6 groups and more than 120 s with 8. The git worker runs in the API process, so the API stops answering.
- **Evidence:** `packages/contracts/src/git.ts:518-563`.
- **Fix:** a linear glob matcher (two pointers with a backtrack index), or a cap on `*` groups and name length.

### M10. Wildcard-zone matcher names can collide between tenants

- **Status:** needs validation on a live caddy-docker-proxy.
- **Principal:** a project admin using `wildcard_dns01` on the shared zone.
- **Scenario:** the matcher name is a 32-bit FNV-1a hash of the host, so a colliding host is cheap to find. Merged under one `*.<zone>` site, two tenants would share a matcher and its `handle` (traffic leak), or the merged config would be rejected (the zone's updates stop).
- **Evidence:** `packages/edge/caddy/src/labels.ts:177`; `packages/contracts/src/naming.ts:62`.
- **Fix:** derive the matcher name from the resource id or a full SHA-256 of the host.

### M11. A restore authorizes neither its target nor its run beyond organization roles

- **Principal:** an organization admin; reachable across organizations once several exist (one organization in M4-A).
- **Scenario:** `POST /backup-runs/:runId/restore` resolves no project from `:runId`, looks the run up without its organization, and accepts any `body.resourceId`.
- **Evidence:** `apps/api/src/authz/routes.ts:250-257`; `apps/api/src/backups/engine.ts:289`.
- **Fix:** check the run's organization and `manage` on the target resource in `service.restore`, and resolve `:runId` in the subject loader.

### M12. One unknown custom label can freeze the edge for every tenant

- **Status:** partly mitigated by H6 (braces refused); needs validation for unknown directives.
- **Principal:** a project admin.
- **Scenario:** a `caddy.<unknown directive>` label passes the key check; caddy-docker-proxy then fails to adapt the whole Caddyfile and keeps the last good config, so no route, domain or certificate change of any tenant applies while the label stays.
- **Fix:** the directive allowlist of H6, or a `caddy adapt` check of the generated route before deploying.

### M13. Every project admin can link any repository the instance's GitHub App reaches

- **Status:** owner decision (is a project a boundary for repository access?).
- **Principal:** a project admin of project A.
- **Scenario:** `PUT /resources/:id/repository {owner, repo}` searches every installation, including other teams' private repositories; a build and the terminal then reveal the source, and that repository's pushes fire A's triggers.
- **Evidence:** `apps/api/src/control-plane/git.ts:131-156, 207-226`; `PROJECT_ADMIN_EXTRA_GRANTS` in `packages/permissions/src/grants.ts`.
- **Fix:** a per-project allowlist of installations or repositories, set by an organization admin.

## Low findings (tickets)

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

## Hardening (no reachable violation found)

- **Edge socket:** `acorn-caddy` keeps root-equivalent Docker access. Use a socket proxy limited to reading containers and networks (see H5 and H6).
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
- **`compose.production.yaml`** says every exposed resource is on `acorn-platform`; the runtime attaches the edge to the resources' own networks instead. Fix the comment.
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

1. Merge this branch, and validate H7 and M10 on a lab caddy-docker-proxy.
2. Fix M1, M2, M4, M6 and M9 before the release: each is a small, local change.
3. Take the owner decisions on M3 (implicit account linking), M7 and M8 (fork policy), M13 (repository access) and the customLabels allowlist of H6.
4. Move `acorn-caddy` to a read-only Docker socket proxy before offering NTAcorn to mutually untrusted tenants. Until then, document that a project admin is close to an instance administrator.
