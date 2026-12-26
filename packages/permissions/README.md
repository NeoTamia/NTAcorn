# @neotamia/ntacorn-permissions

CASL abilities of NTAcorn (spec M4 2, NTA-6, NTA-31). Pure TypeScript on `@casl/ability` and the
contracts: the API guard and the web's `useCan()` share it.

- `ROLE_PARENT`, `inheritedRoles`, `roleIncludes`: owner > admin > project_admin > deployer > viewer;
  `member` inherits nothing.
- `defineAbilityFor(principal, context)`: the ability of a principal, from its organization roles,
  project roles and their ABAC conditions (`environment.kind`, `environment.serverId`,
  `project.tags`), narrowed by its scopes. `context` is reserved for licences (NTA-6).
- `toAbilitySubject(target)`: an `AuthzTarget` of the contracts as a CASL subject.
- `createAuthorizer(context)`: the `Authorizer` port; `assert` throws `FORBIDDEN`.

Capabilities, subjects and roles live in the contracts (`auth.ts`): `CAPABILITIES`,
`SUBJECT_TYPES`, `CAPABILITY_SUBJECTS`, `ROLES`.
