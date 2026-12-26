# @neotamia/ntacorn-permissions

CASL abilities of NTAcorn (spec M4 2, NTA-6, NTA-31). Pure TypeScript on `@casl/ability` and the
contracts: the API guard and the web's `useCan()` share it, so the UI hides exactly what the API
refuses.

- `ROLE_PARENT`, `inheritedRoles`, `roleIncludes`: owner > admin > project_admin > deployer > viewer;
  `member` inherits nothing.
- `defineAbilityFor(principal, context)`: the ability of a principal.
- `toAbilitySubject(target)`: an `AuthzTarget` of the contracts as a CASL subject.
- `createAuthorizer(context)`: the `Authorizer` port; `assert` throws `FORBIDDEN` (403). It also
  exposes `abilityFor(principal)`, built once per principal object.
- `decisionWithoutSubject(ability, action, type)`: true or false when no applicable rule has
  conditions, null when the subject's attributes decide (the API guard loads the subject then).
- `abacConditions(projectId, action, conditions)`: the CASL conditions of a project role.

## Rules

The grants live as data in `src/grants.ts`; a role holds its own grants and those of every role it
inherits.

| Role            | Grants                                                                                                                                     |
| --------------- | ------------------------------------------------------------------------------------------------------------------------------------------ |
| `viewer`        | `read` Project, Environment, Resource, Deployment, Domain, Variable, Trigger, RepositoryLink                                               |
| `deployer`      | `deploy` Resource, Environment                                                                                                             |
| `project_admin` | `manage` Project, Environment, Resource, Domain, Variable, Trigger; `manageGit` RepositoryLink; `terminal` Resource                        |
| `admin`         | `read` Server, GitApp, Membership, Invitation, ApiToken, AuditEvent; `manageServers`; `manageGit` GitApp; `manageUsers`; `manage` ApiToken |
| `owner`         | `manageInstance` InstanceSettings                                                                                                          |

- **Organization roles** (`owner`, `admin`) hold the project role grants they inherit on every
  project, without conditions. **Project roles** hold them on their project only
  (`project.id`). Every user also reads the instance settings and reads and manages its own API
  tokens (`ownerId`); a project admin of any project reads the GitHub App to link a repository.
- **ABAC conditions** of a project role (`environmentKinds`, `serverIds`, and `projectTags` in code
  only until projects have tags) narrow what the role changes: `deploy`, `manage`, `manageGit`,
  `terminal`. Reading follows the project role, so a deployer limited to previews still sees the
  production environment, and cannot deploy it. A subject without the attribute a condition reads
  fails the condition.
- **Scopes** other than `*` keep only the listed capabilities, for API tokens and services alike.
  A `service` (NTSites, Q12) gets the capabilities of its scopes on every subject they cover.
- **The static administrator token** (`kind: "admin"`) may do everything, like an owner (M4-C).
- **`manage` is a plain capability.** CASL's "any action" wildcard is renamed, so `manage` does not
  imply `deploy` or `terminal`.
- **Licences (NTA-6).** `context.features` lists licensed features; a capability whose feature
  (`FEATURE_GATES`, or `context.gates`) is missing is removed. `FEATURE_GATES` is empty in M4.

A type alone (`can("deploy", "Resource")`) asks whether the principal may act on some subject of
that type, which is what a page needs to show a "New" button. Decide on a subject whenever one
exists: `{ type: "Resource", project: { id }, environment: { kind, serverId } }`.

Capabilities, subjects and roles live in the contracts (`auth.ts`): `CAPABILITIES`,
`SUBJECT_TYPES`, `CAPABILITY_SUBJECTS`, `ROLES`.
