// Fails when a catalog package is installed more than once. With the isolated linker, two copies of
// the same package (for example Elysia or Drizzle resolved against different peers) make their types
// incompatible and surface as unreadable type errors far from the cause.
import { readdirSync, readlinkSync } from "node:fs";
import { basename, dirname } from "node:path";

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
const store = "node_modules/.bun";
const installed = readdirSync(store);

// Bun keeps one copy per resolution of a package's peers. A copy whose only difference is the
// TypeScript it resolved (TypeScript 7, or the TypeScript 6 alias of the Vue compiler) holds the
// same code: an optional `vue` peer resolved from a TypeScript 7 workspace, as Better Auth's in the
// API, must not count as a second Vue. Such copies share one signature below.
const TYPESCRIPT_ENTRY = /^(typescript|@typescript\+typescript6)@/;
const signatures = new Map<string, string>();
function signature(entry: string, visiting = new Set<string>()): string {
  const known = signatures.get(entry);
  if (known) return known;
  // A peer cycle: the entry name alone identifies it within the cycle.
  if (visiting.has(entry)) return entry.replace(/\+[0-9a-f]+$/, "");
  visiting.add(entry);
  const links: string[] = [];
  const modules = `${store}/${entry}/node_modules`;
  for (const child of readdirSync(modules, { withFileTypes: true })) {
    const paths = child.name.startsWith("@")
      ? readdirSync(`${modules}/${child.name}`).map(name => `${child.name}/${name}`)
      : [child.name];
    for (const path of paths) {
      let target: string;
      try {
        target = readlinkSync(`${modules}/${path}`);
      } catch {
        continue; // the package itself, not a link
      }
      // ../../<entry>/node_modules/<name>: the entry is the directory above node_modules.
      const parts = target.split("/");
      const linked = parts[parts.indexOf("node_modules") - 1] ?? basename(dirname(target));
      links.push(`${path}=${TYPESCRIPT_ENTRY.test(linked) ? "typescript" : signature(linked, visiting)}`);
    }
  }
  visiting.delete(entry);
  const value = `${entry.replace(/\+[0-9a-f]+$/, "")}{${links.toSorted().join(",")}}`;
  signatures.set(entry, value);
  return value;
}

const duplicates = [...versions]
  .map(([name, declared]) => {
    const prefix = `${name.replace("/", "+")}@`;
    const copies = installed.filter(entry => entry.startsWith(prefix));
    const distinct = new Set(copies.map(entry => signature(entry))).size;
    return { name, allowed: declared.size, copies, distinct };
  })
  .filter(({ allowed, distinct }) => distinct > allowed);

for (const { name, allowed, copies, distinct } of duplicates) {
  console.error(`${name} is installed ${distinct} times (expected ${allowed}): ${copies.join(", ")}`);
}
if (duplicates.length > 0) {
  console.error("Stale copies after a version change? Reinstall with: rm -rf node_modules && bun install");
  process.exit(1);
}
console.info(`${versions.size} catalog packages, one copy per declared version`);
