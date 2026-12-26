# @neotamia/ntacorn-secrets

Secret providers of M5 (lot AA, spec M5 2 and M5-A to M5-D), on `fetch` only, the log redactor of
the resolved secrets and the per-deployment tmpfs of secret files. The builtin provider (the
encrypted variables, `SecretRef.provider` `acorn`) and the `SecretProviderRegistry` live in the API
(`apps/api/src/secrets`), since they read the database.

| Entry                                 | Provides                                                                  |
| ------------------------------------- | ------------------------------------------------------------------------- |
| `@neotamia/ntacorn-secrets/infisical` | `createInfisicalProvider`: Universal Auth, then `GET /api/v3/secrets/raw` |
| `@neotamia/ntacorn-secrets/doppler`   | `createDopplerProvider`: service token, `GET /v3/configs/config/secrets`  |
| `@neotamia/ntacorn-secrets/vault`     | `createVaultProvider`: KV v2 with a token or AppRole                      |
| `@neotamia/ntacorn-secrets/redact`    | `createRedactor`, `NO_REDACTION` (M5-D)                                   |
| `@neotamia/ntacorn-secrets/tmpfs`     | `createSecretFileStore`, `isTmpfs` (M5-A)                                 |

## Providers

Each provider takes its decrypted settings and `scopeFor(environmentId)`, the scope of the
environment's binding (its own, else its project's). A ref key is relative to that scope:

| Kind      | Ref key                     | Version                                    |
| --------- | --------------------------- | ------------------------------------------ |
| Infisical | `NAME` or `sub/folder/NAME` | Infisical's version                        |
| Doppler   | `NAME` (the computed value) | none: the snapshot keeps `hmac:...`        |
| Vault     | `field` or `sub/path#field` | `metadata.version`; `ref.version` pins one |

`resolve` returns one entry per ref, in order. A missing secret throws `SECRET_NOT_FOUND`; an
unreachable, refusing or unbound provider `SECRET_PROVIDER_UNAVAILABLE`. Messages never carry a
value, a credential or the provider's answer. `test()` checks the credentials without reading a
value (Infisical login, Doppler secret names, Vault `lookup-self`).

## Redactor (M5-D)

```ts
import { createRedactor, NO_REDACTION, type Redactor } from "@neotamia/ntacorn-secrets/redact";

const redactor: Redactor = createRedactor(values); // the deployment's resolved values
redactor.redact(line); // every value, its base64 (standard, unpadded, URL-safe) and URL-encoded forms -> "[redacted]"
redactor.size; // how many distinct values it masks
```

- Values shorter than `SECRET_REDACTION_MIN_LENGTH` (6) are left alone; `createRedactor` then
  returns `NO_REDACTION` when nothing is left.
- A multi-line value (a PEM key) also masks each of its lines of at least 6 characters.
- Pure and synchronous: call it on every line before writing or forwarding it.

Where the values come from, for a log writer:

- the Docker runtime already redacts the events of apply and verify and the lines of
  `RuntimeAdapter.logs` with the deployment's values (the ones it applied, else its tmpfs);
- on the control plane, `repositories.deploymentSecrets.read(deploymentId)` gives the frozen values of
  any deployment (`FrozenSecret.value`), for build logs and anything read later.

## Tmpfs (M5-A)

`createSecretFileStore({ root })` implements `DeploymentSecretFiles` of the contracts:
`<root>/<deploymentId>/<key>`, files 0400 in a 0700 directory, and a `.resource` marker so that
`retain(resourceId, deploymentId)` removes the replaced deployments and `removeResource` all of
them. `root` is `ACORN_SECRETS_DIR`, default `/run/acorn/secrets`; it must be a tmpfs seen at the
same path by the Docker daemon, since Compose bind-mounts the files. The Docker runtime writes it
only for deployments with a `file` secret.
