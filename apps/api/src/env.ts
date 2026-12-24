export interface ApiEnv {
  host: string;
  port: number;
  corsOrigins: (string | RegExp)[];
  databaseUrl: string;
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
  return {
    host: nook.HOST ?? process.env.API_HOST ?? "0.0.0.0",
    port,
    corsOrigins,
    databaseUrl,
  };
}
