# Working in this repository

Before changing code or configuration, read [CODING_STANDARDS.md](CODING_STANDARDS.md).
For development setup and branch/release conventions, read [CONTRIBUTING.md](CONTRIBUTING.md).
For container or deployment changes, read [Docker deployment](deploy/README.md).
For NTAcorn's foundation, the lot that owns each file and how lots collaborate, read [docs/README.md](docs/README.md).

- Use Bun from the repository root; the root `package.json` defines the runtime version and commands.
- Keep changes scoped to the requested behavior. Extend the existing packages before adding infrastructure or dependencies.
- After code changes, run `bun run format:check`, `bun run lint`, `bun run typecheck` and `bun run build`. Report any checks that could not complete.
- Formatting, linting and type checking use Bun's built-in `bun fmt`, `bun lint` and `bun check`, configured in `bunfig.toml` and the workspace `tsconfig.json` files. At the root, `bun check` runs the full `check` script; Vue SFCs are type checked only with `--runExternalCode` (see `apps/web`'s `typecheck` script). `bun lint` cannot parse Vue SFCs, so Oxlint lints them (`bun run lint:vue`).
- Tests are examples for derived projects. Add or extend tests only when requested; do not introduce mandatory coverage gates for the template.
- Declare external versions only in the root `workspaces.catalog` and reference them with `catalog:`; run `bun run deps:check` after dependency changes.
- Nook runs in runner mode: the root `dev` script is `nook-run --runner -- <turbo command>` and each HTTP app's `dev` script is `nook-run -- <raw server command>`. `nook.toml` files declare apps, names and environment only, never a `command`.
- When adding a workspace, update the manifest copies in `docker/Dockerfile` and `docker/Dockerfile.dev` before their frozen installs, and its `node_modules` volume in `compose.yaml`. If it is an app or a shipped package, add it to `release-please-config.json` and `.release-please-manifest.json`; an app with an image also needs its tag pattern in `.github/workflows/oci.yaml`.
- When changing shared tooling, update `.github/template-sync.yml` if the new file should reach derived projects. Workflows remain outside automatic sync.
