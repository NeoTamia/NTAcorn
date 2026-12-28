# Coding standards

## TypeScript and package boundaries

- Keep TypeScript strict. Narrow `unknown` at external boundaries and use `import type` for type-only imports.
- Give non-trivial exported functions explicit return types where this does not erase framework inference.
- Explain necessary type assertions and lint suppressions at their use site. Fix types instead of hiding errors.
- Applications consume packages; packages do not import applications (`api-client` imports only the API's generated declarations). Browser code must not import database or server-only code.
- Keep shared runtime contracts independent of HTTP frameworks and persistence. Expose package APIs through package exports.
- Keep environment access in startup/configuration code. Validate required configuration before opening a listener.

## Runtime

- Use the API's structured logger with named events and explicit scalar fields. Keep credentials, request bodies, headers, raw URLs and arbitrary error messages out of logs.
- Return errors as RFC 9457 problem documents (`application/problem+json`) built with Elysia's `problem()`: a stable
  `SCREAMING_SNAKE_CASE` `code` that clients dispatch on, its kebab-case slug as `type`, a `title` per code, `status`,
  `detail` only for facts about this occurrence, and the `requestId` extension. Keep unexpected error details
  server-side. Generate request IDs on the server.
- Give every route its `params`, `query`, `body` and `response` schemas: they drive request validation, the OpenAPI
  document served at `/openapi` and the Eden client types.
- Call the API from frontends through `packages/api-client`. Its Eden client takes `App` from the declarations the API build
  writes (`apps/api/dist/index.d.ts`), never from the API sources. Keep Eden out of `apps/web`'s own dependencies:
  next to its TypeScript 6 alias, Bun would install a second Elysia whose types no longer match the API's.
  `bun run dev` rewrites those declarations on every API change (`dev:types`), so the web types follow live.
- Declare timestamps with the contracts' `DateTimeSchema` and name them `...At` (`createdAt`, `publishedAt`): an ISO
  8601 string on the wire, a `Date` in code on both sides. The api-client revives only keys ending in `At`, so free
  text that looks like a date stays a string, and a timestamp under another name would arrive as one.
- Run migrations before serving traffic through the shared migration function, which holds a PostgreSQL session advisory lock on a dedicated connection. Keep schema changes compatible with the previous application release.
- Keep committed migrations immutable after release. Generate the next migration from the schema and review its SQL.

## Dependencies and tooling

- Declare every external version once, exactly pinned, in the root `workspaces.catalog`; workspaces reference it with
  `catalog:`. Use `workspace:*` for internal packages. Update the Bun lockfile with manifest changes.
- Installs use Bun's isolated linker (`bunfig.toml`): a workspace only resolves what its own `package.json` declares.
  `bun run deps:check` fails when a catalog package is installed twice.
- `bun fmt`, `bun lint` and `bun check` are authoritative; Oxlint lints only Vue SFCs, which `bun lint` cannot parse yet. Keep one shared configuration in `bunfig.toml`
  and justify local exceptions.
- Type checking uses TypeScript 7. `apps/web` checks Vue SFCs through `@vue/content-mapper`, and maps
  its `typescript` dependency to `@typescript/typescript6` only because Vue's SFC compiler still needs
  the TypeScript 6 JavaScript API to resolve imported prop types; TypeScript 7 is `@typescript/native`.
- Keep Docker builds reproducible with the frozen lockfile and pinned base images. Copy every workspace manifest before installing dependencies.

## Writing

Write repository documentation and code comments in English, with LF line endings. Describe the reason for a non-obvious constraint instead of repeating the code.
