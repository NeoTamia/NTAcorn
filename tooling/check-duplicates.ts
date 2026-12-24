// Fails when a catalog package is installed more than once. With the isolated linker, two copies of
// the same package (for example Elysia or Drizzle resolved against different peers) make their types
// incompatible and surface as unreadable type errors far from the cause.
import { readdirSync } from "node:fs";

interface Workspaces {
  catalog?: Record<string, string>;
  catalogs?: Record<string, Record<string, string>>;
}

const { workspaces } = (await Bun.file("package.json").json()) as { workspaces: Workspaces };

// An npm alias ("@typescript/native": "npm:typescript@7.1.2") is installed under the aliased package.
const resolve = (name: string, spec: string) =>
  spec.startsWith("npm:")
    ? { name: spec.slice(4, spec.lastIndexOf("@")), version: spec.slice(spec.lastIndexOf("@") + 1) }
    : { name, version: spec };

// Each distinct version declared across the catalogs may be installed once. A package pinned on
// purpose in a named catalog (such as TypeScript 6 for the Vue compiler, whose wrapper package pulls
// in typescript@6) is allowed one copy more under its own name as well.
const versions = new Map<string, Set<string>>();
const allow = (name: string, version: string) => versions.set(name, (versions.get(name) ?? new Set()).add(version));
for (const [alias, spec] of Object.entries(workspaces.catalog ?? {})) {
  const { name, version } = resolve(alias, spec);
  allow(name, version);
}
for (const [catalogName, catalog] of Object.entries(workspaces.catalogs ?? {})) {
  for (const [alias, spec] of Object.entries(catalog)) {
    const { name, version } = resolve(alias, spec);
    allow(name, version);
    if (name !== alias) allow(alias, `catalog:${catalogName}`);
  }
}
const installed = readdirSync("node_modules/.bun");

const duplicates = [...versions]
  .map(([name, declared]) => {
    const prefix = `${name.replace("/", "+")}@`;
    return { name, allowed: declared.size, copies: installed.filter(entry => entry.startsWith(prefix)) };
  })
  .filter(({ allowed, copies }) => copies.length > allowed);

for (const { name, allowed, copies } of duplicates) {
  console.error(`${name} is installed ${copies.length} times (expected ${allowed}): ${copies.join(", ")}`);
}
if (duplicates.length > 0) {
  console.error("Stale copies after a version change? Reinstall with: rm -rf node_modules && bun install");
  process.exit(1);
}
console.info(`${versions.size} catalog packages, one copy per declared version`);
