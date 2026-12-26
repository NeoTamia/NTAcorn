# @neotamia/ntacorn-project-config

Configuration engine of NTAcorn (lot E): `paas.yaml` parsing, per-field precedence, merge with
provenance, inheritance and `DeploymentSpec` derivation. Pure functions, no I/O.

| Export                 | Role                                                                                    |
| ---------------------- | --------------------------------------------------------------------------------------- |
| `parsePaasYaml`        | `Bun.YAML`, then `PaasConfigV1Schema` and `validatePaasConfig`; issues with their line  |
| `configFieldMeta`      | Precedence of each effective field, by JSON pointer prefix                              |
| `mergeConfig`          | paas.yaml and API values, field by field, with `sources`, `conflicts` and `warnings`    |
| `resolveInheritance`   | Merge plus inheritance into the `EffectiveConfig` frozen by the resolve step            |
| `deriveDeploymentSpec` | The only producer of `DeploymentSpec` (I16), keys sorted (I17)                          |
| `specHash`             | SHA-256 of the canonical JSON (keys sorted by code unit, as in RFC 8785), lowercase hex |

## Parsing

- Every issue has the code `INVALID_PAAS_CONFIG`, a JSON pointer and, when it can be located, its
  1-based `line`. `Bun.YAML` reports no position: a small scanner of block mappings finds the lines,
  and a syntax error gets the first line from which no longer prefix of the file parses.
- Duplicate keys are errors (`Bun.YAML` would silently keep the last one), `__proto__` keys are
  refused, files over 64 KiB are refused before parsing.
- `build.type: compose` is refused with `UNSUPPORTED_BUILD_TYPE` (M1).

## Precedence

`configFieldMeta` (NTA-8): `/resource/source/build`, `/resource/healthCheck` and
`/resource/exposure/http/port` come from the file, everything else from the API.

| Mode                    | Both sides set a value                                                  |
| ----------------------- | ----------------------------------------------------------------------- |
| `file`                  | The paas.yaml value, whole                                              |
| `ui`                    | The API value, whole                                                    |
| `ui-with-file-defaults` | Objects merge key by key; the API wins every other value                |
| `merge`                 | Same, but arrays keep the API items followed by the new paas.yaml items |

A side that sets nothing never wins nor conflicts. Two different values competing for one place
always produce a `ConfigConflict`; union variants (health checks, builds) are never mixed.

The `services` entry of a resource is the one named after its slug, else the only entry. Its
`port` replaces the exposed port (and the declared http port it named) only when the API exposes
the resource: paas.yaml never exposes anything. Values with no place in the resource are
warnings.

## Inheritance

| Field         | Levels, most specific first                                      |
| ------------- | ---------------------------------------------------------------- |
| strategy      | resource, environment, project, instance                         |
| limits        | resource, environment, project, instance (each field on its own) |
| TLS defaults  | environment, project, instance (each field on its own)           |
| domain TLS    | the domain's own `tls`, then the resolved TLS strategy           |
| network scope | project, instance                                                |
| variables     | resource, then environment                                       |

Domains are sorted by host and variables by name, so the order the database returns rows in never
changes the spec. A secret variable becomes `{ provider: "acorn", key: "<level>/<id>/<KEY>" }`,
never its value; the spec hash therefore does not change when only a secret value changes.

## Bindings

`resource.spec.bindings` (NTA-83) resolve against `DeploymentContext.linkedResources`, the targets
the API loaded, into `EffectiveConfig.bindings`. Each binding gives the deployment
`<PREFIX>_HOST` (the target's network alias `<resource>.<environment>`) and `<PREFIX>_PORT` (its
exposed port, else its first declared port, else the engine default of a database or cache; no
`_PORT` without any). The prefix is the binding `alias`, else the target slug, upper-cased with `-`
as `_`. The resolve step refuses, with the pointer of the binding: a missing target, a target in
another environment, the resource itself, an invalid prefix (`VALIDATION_ERROR`), and a name that is
reserved (`ACORN_*`), already a user variable at any level or injected by another binding
(`CONFIG_CONFLICT`). A resource without bindings keeps its spec and hash.

A postgres target (M5-J) also gives its connection URL as a secret, never in the env: `<PREFIX>_URL`,
and `DATABASE_URL` when it is the only database bound and the resource does not define that
variable itself. Both reference the database's own secret variable `DATABASE_URL`
(`databaseUrlSecretRef`, `resource/<id>/DATABASE_URL` of the builtin provider), which the API
generates with its password when the database is created; they become `DeploymentSpec.secrets`.

## Derivation

One service named after the resource, on the network of its scope (`app`). Platform variables
`ACORN_DEPLOYMENT_ID`, `ACORN_ENVIRONMENT`, `ACORN_REVISION`, `ACORN_URL` (primary host, `http://`
when its TLS is `off` or `platform_only`), `ACORN_GIT_SHA` and, in previews, `PREVIEW_URL` override
user variables of the same name. `caddy*` and `re.neotamia.acorn.*` user labels are dropped (I10,
I13). `image.digest` stays a separate field: for a local build it is the local image id, never
appended to the reference.

Golden specs live in `tests/fixtures/specs`, their hashes are pinned in `tests/unit/derive.test.ts`.
After an intended change, run `UPDATE_GOLDEN=1 bun test tests/unit`, review the diff and update the
pinned hashes: every deployed resource would otherwise show pending changes (NTA-44).
