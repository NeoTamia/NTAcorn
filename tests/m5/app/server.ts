// The application the M5 acceptance deploys (tests/m5/run.ts). Each criterion turns on what it needs
// with plain variables:
//
// - M5_SECRET_FILES (paths) and M5_SECRET_ENV (names): GET /secrets answers the SHA-256 of each
//   secret file and variable, never a value, so the run compares them with what it rotated. At start
//   the app prints every secret in clear on stdout: NTAcorn must mask those lines (M5-D);
// - M5_TICK_MS: a log line every so often, for the file logs and the forwarders;
// - M5_CRASH=1: exits at once, so that the deployment fails (criterion 4);
// - M5_VOLUME (a directory): GET /volume answers the SHA-256 of its files; with M5_VOLUME_SEED=1
//   the app first fills an empty one with random files (criterion 5);
// - DATABASE_URL with M5_DATABASE_TABLE: the rows of that table counted before the HTTP listener
//   opens, so that GET /database tells what the database held when the app started (criterion 6).
import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const env = process.env;
const deployment = env.ACORN_DEPLOYMENT_ID ?? "unknown";
const startedAt = new Date().toISOString();
const sha256 = (value: string | Uint8Array) => createHash("sha256").update(value).digest("hex");
const list = (value: string | undefined) => (value ?? "").split(",").filter(Boolean);

if (env.M5_CRASH === "1") {
  console.error(`m5-app: deployment ${deployment} exits on purpose (M5_CRASH=1)`);
  process.exit(1);
}

const secretFiles = list(env.M5_SECRET_FILES);
const secretEnv = list(env.M5_SECRET_ENV);
const readSecret = (path: string) => (existsSync(path) ? readFileSync(path, "utf8") : undefined);

for (const path of secretFiles) console.info(`m5-app: secret file ${path} holds ${readSecret(path) ?? "<missing>"}`);
for (const name of secretEnv) console.info(`m5-app: secret variable ${name} is ${env[name] ?? "<missing>"}`);

function secrets() {
  return {
    deployment,
    startedAt,
    files: Object.fromEntries(
      secretFiles.map(path => {
        const value = readSecret(path);
        if (value === undefined) return [path, null];
        const stat = statSync(path);
        return [path, { sha256: sha256(value), mode: (stat.mode & 0o777).toString(8), uid: stat.uid }];
      })
    ),
    env: Object.fromEntries(secretEnv.map(name => [name, env[name] === undefined ? null : sha256(env[name])])),
  };
}

/** SHA-256 of every file below `root`, by relative path, then of the sorted list. */
function volumeDigest(root: string) {
  const files: Record<string, string> = {};
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) walk(path);
      else if (entry.isFile()) files[path.slice(root.length + 1)] = sha256(readFileSync(path));
    }
  };
  if (existsSync(root)) walk(root);
  const sorted = Object.keys(files).toSorted();
  return { files, digest: sha256(sorted.map(path => `${files[path]}  ${path}\n`).join("")) };
}

const volume = env.M5_VOLUME ?? "/data";
if (env.M5_VOLUME_SEED === "1" && existsSync(volume) && readdirSync(volume).length === 0) {
  mkdirSync(join(volume, "nested"));
  writeFileSync(join(volume, "a.bin"), randomBytes(64 * 1024));
  writeFileSync(join(volume, "nested", "b.txt"), `seeded by deployment ${deployment}\n`);
  writeFileSync(join(volume, "nested", "c.bin"), randomBytes(1024));
  console.info(`m5-app: seeded ${volume}`);
}

/** The database's host (never its credentials) tells which database the app was given. */
let databaseAtStart: { rows: number; at: string; host: string } | { error: string } | undefined;
if (env.DATABASE_URL && env.M5_DATABASE_TABLE) {
  const table = env.M5_DATABASE_TABLE;
  if (!/^[a-z_][a-z0-9_]*$/.test(table)) throw new Error("M5_DATABASE_TABLE must be a plain table name");
  const sql = new Bun.SQL(env.DATABASE_URL);
  try {
    const [row] = (await sql.unsafe(`SELECT count(*)::int AS rows FROM ${table}`)) as { rows: number }[];
    databaseAtStart = { rows: row?.rows ?? 0, at: new Date().toISOString(), host: new URL(env.DATABASE_URL).hostname };
  } catch (error) {
    databaseAtStart = { error: error instanceof Error ? error.message : String(error) };
  } finally {
    await sql.close();
  }
  console.info(`m5-app: database at start ${JSON.stringify(databaseAtStart)}`);
}

const tickMs = Number(env.M5_TICK_MS ?? "0");
if (tickMs > 0) {
  let tick = 0;
  setInterval(() => console.info(`m5-app: tick ${(tick += 1)} of deployment ${deployment}`), tickMs);
}

const port = Number(env.PORT ?? 3000);
Bun.serve({
  port,
  fetch(request) {
    const { pathname } = new URL(request.url);
    if (pathname === "/health") return new Response("ok\n");
    console.info(`m5-app: ${request.method} ${pathname}`);
    if (pathname === "/secrets") return Response.json(secrets());
    if (pathname === "/volume") return Response.json(volumeDigest(volume));
    if (pathname === "/database") return Response.json(databaseAtStart ?? { error: "no database configured" });
    return Response.json({ app: "m5-app", deployment, startedAt });
  },
});

console.info(`m5-app: deployment ${deployment} listening on ${port}`);
