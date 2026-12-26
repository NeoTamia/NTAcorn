# @neotamia/ntacorn-contracts

Shared NTAcorn contracts: TypeBox schemas, port interfaces and pure helpers. The only runtime
dependency is `typebox`; nothing here imports Bun, Docker, Elysia or Drizzle.

## Domain hierarchy (NTA-79)

```text
Instance (singleton: instanceId, baseDomain, defaults)
├── Server                  local (created by the migration) or remote (acorn-agent, M2)
└── Project                 slug unique on the instance
    └── Environment         permanent or preview; `production` is created with the project; on one server
        ├── Variable        environment level
        └── Resource        application | database | cache | worker | cron | container
            ├── Variable    resource level, overrides the environment
            ├── DomainAttachment   only when exposure.http is set
            └── Deployment  revision n, frozen effective configuration
                └── DeploymentEvent
```

- A **Resource** holds the desired configuration (`ResourceSpec`). A **Deployment** holds the
  effective configuration frozen at deploy time (`EffectiveConfig`, `DeploymentSpec`, `specHash`,
  `Artifact`) and never changes afterwards.
- An image is an `Artifact` of a deployment (or a resource `source`), never a grouping level. A
  template creates resources and is not part of `ResourceSpec`.
- Defaults resolve from the most specific level: resource, environment, project, instance. Network
  scope skips the environment; TLS starts at the domain. Every effective field records its
  `FieldSource` (`file`, `ui`, `inherited`, `default`).

## Files

| File                 | Content                                                                                                                                                                                                |
| -------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `common.ts`          | Primitives (`IdSchema`, `SlugSchema`, `HostnameSchema`...), `Issue`, `Result`, `parseWith`, `ApiProblemSchema`, `DateTimeSchema`                                                                       |
| `formats.ts`         | String formats, registered once                                                                                                                                                                        |
| `naming.ts`          | Docker names, labels (server label of M2 included), platform hostname                                                                                                                                  |
| `domain.ts`          | Instance, project, environment defaults and specs, statuses, `DEPLOYMENT_TRANSITIONS`, `canTransition`                                                                                                 |
| `resources.ts`       | `ResourceSpec` union                                                                                                                                                                                   |
| `deployment-spec.ts` | `DeploymentSpec` and its parts, `validateDeploymentSpec`                                                                                                                                               |
| `edge.ts`            | TLS strategies, domains, edge routes, `validateEdgeRoute`                                                                                                                                              |
| `network.ts`         | Network scope defaults                                                                                                                                                                                 |
| `paas.ts`            | `paas.yaml` v1 schema and rules                                                                                                                                                                        |
| `config.ts`          | `EffectiveConfig`, `FieldSource`, `ConfigConflict`, precedences, `ResolvedBinding`, `DeploymentContext` and `LinkedResource`                                                                           |
| `ports.ts`           | `RuntimeAdapter`, `ConfigEmitter`, `EdgeProvider`, `Builder`, `SourceFetcher`, `AgentClient`, `AgentRegistry`, `CertificateAuthority`, `Authenticator`, `Authorizer`, `AuditLog`, `Principal`          |
| `events.ts`          | Bus event names and payloads                                                                                                                                                                           |
| `errors.ts`          | Stable error codes, titles and HTTP statuses, `AcornError`                                                                                                                                             |
| `api.ts`             | API v1 bodies                                                                                                                                                                                          |
| `servers.ts`         | M2 servers: `ServerSchema`, `SERVER_TRANSITIONS`, `LOCAL_SERVER_ID`, server API bodies, transport defaults                                                                                             |
| `agent.ts`           | M2 control plane to agent protocol: join, operations and their SSE journal, resource commands, certificate probes and renewal                                                                          |
| `git.ts`             | M3 Git integration: App, installations, repository links, triggers and their globs, previews, normalized webhook events, `GitProvider`, M3 API bodies                                                  |
| `auth.ts`            | M4 users, organizations, roles, capabilities and subjects, invitations, API tokens and the device flow, audit events, M4 API bodies                                                                    |
| `terminal.ts`        | M4-E browser terminal: sessions and frames                                                                                                                                                             |
| `secrets.ts`         | M5 secret providers, their settings and bindings, `SecretProvider`, `DeploymentSecretStore`, `DeploymentSecretFiles`, frozen secret versions, `secretRefsOf`, `deliveredSecrets`, M5 secret API bodies |
| `observability.ts`   | M5 file logs (`LogStore`, retention), forwarders (`LogForwarder`), edge statistics per minute and per hour                                                                                             |
| `notifications.ts`   | M5 notification channels, rules and filters, `Notification`, `Notifier`, the NTA-71 events                                                                                                             |
| `backups.ts`         | M5 backup sources, destinations, policies, runs, seeds, `BackupSource`, `BackupDestination`, `PreviewSeeder`, `validateCronExpression`                                                                 |
| `certificates.ts`    | M5 manual certificates, their upload and agent bodies, expiry alert days, edge paths                                                                                                                   |

## Rules

- Validate external input with `parseWith(schema, validateXxx, input)`: defaults, then the schema,
  then the cross-field rules. No implicit type conversion.
- Objects stored as JSONB carry no `Date`; API bodies use `DateTimeSchema`.
- The contracts are frozen during the parallel lots: only additive changes (optional field, new
  union member), in a dedicated `contracts:` pull request.
