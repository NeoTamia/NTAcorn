import { join } from "node:path";
import {
  DEFAULT_AGENT_REATTACH_TIMEOUT_MS,
  DEFAULT_HEARTBEAT_MS,
  NOTIFICATION_DEDUP_WINDOW_MS,
  isHostname,
} from "@neotamia/ntacorn-contracts";
import { parseBackupKey, sameKey } from "@neotamia/ntacorn-backup/encryption";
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
  /** ACORN_LOCAL_AGENT (M2-E): false for a control plane that runs no workload. Default true. */
  localAgent: boolean;
  /** ACORN_CA_DIR: the instance certificate authority. Default `<ACORN_STATE_DIR>/ca`. */
  caDir: string;
  /** ACORN_PUBLIC_URL: the URL agents join through, written in the join command. */
  publicUrl: string | undefined;
  /** ACORN_AGENT_HEARTBEAT_MS: period of the server heartbeat. */
  heartbeatMs: number;
  /** ACORN_AGENT_REATTACH_TIMEOUT (ms, M2-H): how long an operation tries to reattach to an unreachable agent. */
  reattachTimeoutMs: number;
  /**
   * ACORN_EDGE_HTTPS_PORT (NTA-101): the public HTTPS port of the edges, kept in the URLs sent out
   * (GitHub deployment statuses, notifications) when it is not 443. Default 443.
   */
  edgeHttpsPort: number;
  /** ACORN_EDGE_PROBE_ADDRESS (`host:port`): the local edge's HTTPS listener for certificate probes. */
  edgeProbeAddress: { host: string; port: number } | undefined;
  /** ACORN_GITHUB_API_URL: GitHub's REST API. Default https://api.github.com. */
  githubApiUrl: string | undefined;
  /** ACORN_GITHUB_WEB_URL: where the App is created from its manifest. Default https://github.com. */
  githubWebUrl: string | undefined;
  /** ACORN_PREVIEW_SWEEP_MS: period of the preview TTL sweeper. */
  previewSweepMs: number;
  /**
   * M5-I: ACORN_BACKUP_KEY_FILE, the client-side key of encrypted backups, distinct from the
   * instance key. Absent: policies that encrypt are refused.
   */
  backupKey: Uint8Array | undefined;
  /** ACORN_BACKUP_SCHEDULER_MS: how often the backup scheduler looks for due policies. */
  backupSchedulerMs: number;
  /** ACORN_SECRETS_DIR (M5-A): tmpfs of the local server's secret files. Default /run/acorn/secrets. */
  secretsDir: string | undefined;
  /** NOTIFICATION_DEDUP_WINDOW_MS (M5-H): an identical notification at most once per channel in it; 0 is off. */
  notificationDedupWindowMs: number;
  /** NOTIFICATION_RETRY_BASE_MS: delay of a failed notification's first retry, four times longer each time. */
  notificationRetryBaseMs: number;
}

/** `host:port`, `[ipv6]:port` included. */
function hostPort(name: string): { host: string; port: number } | undefined {
  const raw = process.env[name];
  if (!raw) return undefined;
  const match = /^(\[[0-9a-fA-F:.]+\]|[^:\s]+):(\d{1,5})$/.exec(raw);
  const port = Number(match?.[2]);
  if (!match?.[1] || !Number.isInteger(port) || port < 1 || port > 65_535) throw new Error(`${name} must be host:port`);
  return { host: match[1].replace(/^\[(.*)\]$/, "$1"), port };
}

/** An integer of milliseconds within bounds, or the default when unset. */
function milliseconds(name: string, fallback: number, min: number, max: number): number {
  const raw = process.env[name];
  if (!raw) return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < min || value > max)
    throw new Error(`${name} must be an integer of milliseconds between ${min} and ${max}`);
  return value;
}

/** An absolute URL of the given protocols, without query nor trailing slash, or undefined when unset. */
function baseUrl(name: string, protocols: string[]): string | undefined {
  const raw = process.env[name];
  if (!raw) return undefined;
  const url = URL.parse(raw);
  if (!url || !protocols.includes(url.protocol) || url.search || url.hash || url.username || url.password)
    throw new Error(`${name} must be a ${protocols.join(" or ")} URL without credentials nor query`);
  return raw.replace(/\/+$/, "");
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
  // A file only: the backup key must never sit in the environment next to the backups' credentials.
  const backupKeyFile = process.env.ACORN_BACKUP_KEY_FILE;
  let backupKey: Uint8Array | undefined;
  if (backupKeyFile) {
    try {
      backupKey = parseBackupKey(await Bun.file(backupKeyFile).text());
    } catch {
      throw new Error("ACORN_BACKUP_KEY_FILE must hold 32 bytes, as 64 hex characters or base64");
    }
    if (secretKey && sameKey(backupKey, secretKey))
      throw new Error("ACORN_BACKUP_KEY_FILE must differ from the instance key (ACORN_SECRET_KEY)");
  }
  const allowFileGitUrls = process.env.ACORN_GIT_ALLOW_FILE_URLS === "true";
  const localAgentText = process.env.ACORN_LOCAL_AGENT || "true";
  if (localAgentText !== "true" && localAgentText !== "false")
    throw new Error("ACORN_LOCAL_AGENT must be true or false");
  const publicUrl = process.env.ACORN_PUBLIC_URL || undefined;
  const parsedPublicUrl = publicUrl ? URL.parse(publicUrl) : undefined;
  if (
    publicUrl &&
    (!parsedPublicUrl || !["http:", "https:"].includes(parsedPublicUrl.protocol) || parsedPublicUrl.search)
  )
    throw new Error("ACORN_PUBLIC_URL must be an HTTP(S) URL without a query");
  const stateDir = process.env.ACORN_STATE_DIR || ".acorn-state";
  const edgeHttpsPort = Number(process.env.ACORN_EDGE_HTTPS_PORT || "443");
  if (!Number.isInteger(edgeHttpsPort) || edgeHttpsPort < 1 || edgeHttpsPort > 65_535)
    throw new Error("ACORN_EDGE_HTTPS_PORT must be a port");
  return {
    host: nook.HOST ?? process.env.API_HOST ?? "0.0.0.0",
    port,
    corsOrigins,
    databaseUrl,
    redisUrl,
    adminToken,
    stateDir,
    deployConcurrency,
    baseDomain,
    secretKey,
    allowFileGitUrls,
    edgeContainer: process.env.ACORN_EDGE_CONTAINER || undefined,
    localAgent: localAgentText === "true",
    caDir: process.env.ACORN_CA_DIR || join(stateDir, "ca"),
    publicUrl: publicUrl?.replace(/\/$/, ""),
    heartbeatMs: milliseconds("ACORN_AGENT_HEARTBEAT_MS", DEFAULT_HEARTBEAT_MS, 1_000, 3_600_000),
    edgeHttpsPort,
    edgeProbeAddress: hostPort("ACORN_EDGE_PROBE_ADDRESS"),
    githubApiUrl: baseUrl("ACORN_GITHUB_API_URL", ["https:", "http:"]),
    githubWebUrl: baseUrl("ACORN_GITHUB_WEB_URL", ["https:", "http:"]),
    previewSweepMs: milliseconds("ACORN_PREVIEW_SWEEP_MS", 60_000, 1_000, 3_600_000),
    backupKey,
    backupSchedulerMs: milliseconds("ACORN_BACKUP_SCHEDULER_MS", 30_000, 1_000, 3_600_000),
    secretsDir: process.env.ACORN_SECRETS_DIR || undefined,
    notificationDedupWindowMs: milliseconds(
      "NOTIFICATION_DEDUP_WINDOW_MS",
      NOTIFICATION_DEDUP_WINDOW_MS,
      0,
      86_400_000
    ),
    notificationRetryBaseMs: milliseconds("NOTIFICATION_RETRY_BASE_MS", 2_000, 10, 600_000),
    reattachTimeoutMs: milliseconds(
      "ACORN_AGENT_REATTACH_TIMEOUT",
      DEFAULT_AGENT_REATTACH_TIMEOUT_MS,
      1_000,
      3_600_000
    ),
  };
}
