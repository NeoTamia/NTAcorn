import { isHostname } from "@neotamia/ntacorn-contracts";
import { parseSecretKey } from "@neotamia/ntacorn-database";

export interface ApiEnv {
  host: string;
  port: number;
  corsOrigins: (string | RegExp)[];
  databaseUrl: string;
  /** Deployment queue and cache (lot F). */
  redisUrl: string | undefined;
  /** Single administrator token (M1). Absent: every /api/v1 request is refused. */
  adminToken: string | undefined;
  /** Worker state: clones and build logs. */
  stateDir: string;
  deployConcurrency: number;
  /** Base domain of the platform hostnames, stored in the instance settings on first start. */
  baseDomain: string;
  /** AES-256-GCM key of secret variables (Q8). Absent: secret variables are refused. */
  secretKey: Uint8Array | undefined;
  /** Test only (ACORN_GIT_ALLOW_FILE_URLS=true): lets the git fetcher clone file:// repositories. */
  allowFileGitUrls: boolean;
  /** Edge container the runtime attaches to managed networks. Default acorn-caddy. */
  edgeContainer: string | undefined;
}

// A leading `*.` allows any subdomain depth, for example worktree-isolated
// Nook routes such as https://web.<worktree>.<project>.localhost.
function parseCorsOrigin(entry: string): string | RegExp | undefined {
  const wildcard = /^(https?:\/\/)\*\.(.+)$/.exec(entry);
  const origin = wildcard ? `${wildcard[1]}${wildcard[2]}` : entry;
  const url = URL.parse(origin);
  if (!url || !["http:", "https:"].includes(url.protocol) || url.origin !== origin) return undefined;
  if (!wildcard) return origin;
  const host = url.host.replaceAll(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`^${url.protocol}//(?:[a-z0-9-]+\\.)+${host}$`);
}

async function readSecret(name: string): Promise<string | undefined> {
  const direct = process.env[name];
  if (direct) return direct;
  const file = process.env[`${name}_FILE`];
  if (!file) return undefined;
  return (await Bun.file(file).text()).trim();
}

export async function loadApiEnv(): Promise<ApiEnv> {
  const databaseUrl = await readSecret("DATABASE_URL");
  if (!databaseUrl) throw new Error("DATABASE_URL or DATABASE_URL_FILE is required");
  // Under Nook (NOOK_URL is set), HOST and PORT are the allocated route and win over .env.
  const nook = process.env.NOOK_URL ? process.env : {};
  const port = Number(nook.PORT ?? process.env.API_PORT ?? "8080");
  if (!Number.isInteger(port) || port < 1 || port > 65_535) throw new Error("API_PORT is invalid");
  const parsedDatabaseUrl = URL.parse(databaseUrl);
  if (
    !parsedDatabaseUrl ||
    !["postgres:", "postgresql:"].includes(parsedDatabaseUrl.protocol) ||
    !parsedDatabaseUrl.hostname ||
    parsedDatabaseUrl.pathname.length < 2
  ) {
    throw new Error("DATABASE_URL must be a PostgreSQL URL with a database name");
  }
  const corsEntries = (process.env.CORS_ORIGINS ?? "http://localhost:3000")
    .split(",")
    .map(origin => origin.trim())
    .filter(Boolean);
  const corsOrigins = corsEntries.flatMap(entry => parseCorsOrigin(entry) ?? []);
  if (!corsEntries.length || corsOrigins.length !== corsEntries.length)
    throw new Error("CORS_ORIGINS must contain HTTP origins without paths");
  const redisUrl = await readSecret("REDIS_URL");
  if (redisUrl && !["redis:", "rediss:"].includes(URL.parse(redisUrl)?.protocol ?? ""))
    throw new Error("REDIS_URL must be a redis:// or rediss:// URL");
  const adminToken = await readSecret("ACORN_ADMIN_TOKEN");
  if (adminToken !== undefined && adminToken.length < 32)
    throw new Error("ACORN_ADMIN_TOKEN must hold at least 32 characters");
  const deployConcurrency = Number(process.env.ACORN_DEPLOY_CONCURRENCY || "2");
  if (!Number.isInteger(deployConcurrency) || deployConcurrency < 1 || deployConcurrency > 32)
    throw new Error("ACORN_DEPLOY_CONCURRENCY must be an integer between 1 and 32");
  const baseDomain = process.env.ACORN_BASE_DOMAIN || "ntacorn.localhost";
  if (!isHostname(baseDomain)) throw new Error("ACORN_BASE_DOMAIN must be a lowercase hostname");
  const secretKeyText = await readSecret("ACORN_SECRET_KEY");
  let secretKey: Uint8Array | undefined;
  try {
    secretKey = secretKeyText ? parseSecretKey(secretKeyText) : undefined;
  } catch {
    throw new Error("ACORN_SECRET_KEY must hold 32 bytes, as 64 hex characters or base64");
  }
  const allowFileGitUrls = process.env.ACORN_GIT_ALLOW_FILE_URLS === "true";
  return {
    host: nook.HOST ?? process.env.API_HOST ?? "0.0.0.0",
    port,
    corsOrigins,
    databaseUrl,
    redisUrl,
    adminToken,
    stateDir: process.env.ACORN_STATE_DIR || ".acorn-state",
    deployConcurrency,
    baseDomain,
    secretKey,
    allowFileGitUrls,
    edgeContainer: process.env.ACORN_EDGE_CONTAINER || undefined,
  };
}
