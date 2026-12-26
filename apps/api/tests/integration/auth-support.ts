import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createApp } from "@/app";
import { createApiTokenAuthenticator, createSessionAuthenticator } from "@/auth/authenticators";
import { createBetterAuth } from "@/auth/better-auth";
import { firstOf } from "@/auth/compose";
import type { AuthSettings } from "@/auth/config";
import type { Mailer } from "@/auth/mailer";
import { createAuthService } from "@/auth/service";
import { createStaticTokenAuthenticator } from "@/auth/static-token";
import type { Logger } from "@/logger";
import { createHarness, TOKEN } from "./harness";

// The API with lot U's authentication on PostgreSQL and Redis: Better Auth on the auth_ tables,
// the composed authenticator and the auth service, next to the real control plane of the harness.
// Requests go through app.handle; `Browser` keeps the cookies like a browser of the web UI would.

/** The web UI's origin in these tests: trusted, and the passkey origin. */
export const WEB_ORIGIN = "http://localhost:3000";
export const API_ORIGIN = "http://localhost";
/** Test-only Better Auth secret, never used outside these tests. */
export const AUTH_SECRET = "lot-u-integration-secret-".padEnd(48, "s");
export const BOOTSTRAP_TOKEN = "lot-u-bootstrap-token-".padEnd(48, "b");

export interface LogLine {
  level: string;
  event: string;
  fields: Record<string, unknown>;
}

export interface AuthHarnessOptions {
  settings?: Partial<AuthSettings> | undefined;
  mailer?: Mailer | undefined;
  /** Better Auth's rate limit; off by default so that tests can sign in often. */
  rateLimit?: boolean | undefined;
  adminTokenDisabled?: boolean | undefined;
}

export async function createAuthHarness(options: AuthHarnessOptions = {}) {
  const lines: LogLine[] = [];
  const log: Logger = (level, event, fields = {}) => {
    lines.push({ level, event, fields: { ...fields } });
  };
  // The app's own lines (request.completed...) go to the console: kept too, for the secrets tests.
  const consoleLines: string[] = [];
  const original = { info: console.info, error: console.error, warn: console.warn };
  for (const level of ["info", "error", "warn"] as const)
    console[level] = (...args: unknown[]) => {
      consoleLines.push(args.map(String).join(" "));
    };
  const base = await createHarness({ log });
  const scratch = mkdtempSync(join(tmpdir(), "acorn-auth-"));
  const bootstrapTokenFile = join(scratch, "bootstrap-token");
  writeFileSync(bootstrapTokenFile, `${BOOTSTRAP_TOKEN}\n`, { mode: 0o600 });
  const settings: AuthSettings & { secret: string } = {
    secret: AUTH_SECRET,
    baseUrl: API_ORIGIN,
    webUrl: WEB_ORIGIN,
    trustedOrigins: [API_ORIGIN, WEB_ORIGIN],
    passkeys: { rpId: "localhost", rpName: "NTAcorn", origins: [WEB_ORIGIN] },
    bootstrapTokenFile,
    adminTokenDisabled: options.adminTokenDisabled ?? false,
    trustedProxies: [],
    ...options.settings,
  };
  const betterAuth = createBetterAuth({
    db: base.database.db,
    repositories: base.repositories,
    settings,
    log,
    rateLimit: options.rateLimit ?? false,
  });
  const auth = createAuthService({
    repositories: base.repositories,
    log,
    auth: { betterAuth, settings, mailer: options.mailer },
    audit: base.controlPlane.audit,
  });
  const authenticator = firstOf(
    createSessionAuthenticator({
      auth: betterAuth,
      repositories: base.repositories,
      trustedOrigins: settings.trustedOrigins,
    }),
    createApiTokenAuthenticator({ repositories: base.repositories, log }),
    ...(settings.adminTokenDisabled ? [] : [createStaticTokenAuthenticator(TOKEN)])
  );
  const app = createApp({
    corsOrigins: [WEB_ORIGIN],
    isDatabaseReady: async () => true,
    authenticator,
    controlPlane: { ...base.controlPlane, auth },
  });

  /** One request through the app; the body is parsed when it is JSON. */
  async function send(
    method: string,
    path: string,
    init: { body?: unknown; headers?: Record<string, string> } = {}
  ): Promise<{ status: number; body: ReturnType<typeof JSON.parse>; headers: Headers; text: string }> {
    const url = path.startsWith("http") ? path : `${API_ORIGIN}${path}`;
    const response = await app.handle(
      new Request(url, {
        method,
        headers: {
          ...(init.body === undefined ? {} : { "content-type": "application/json" }),
          ...init.headers,
        },
        ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
        redirect: "manual",
      })
    );
    const text = await response.text();
    let body: unknown;
    try {
      body = text ? JSON.parse(text) : undefined;
    } catch {
      body = undefined;
    }
    return { status: response.status, body, headers: response.headers, text };
  }

  /** A browser of the web UI: keeps the cookies the API sets and sends the UI's Origin. */
  function browser(address = `198.51.100.${Math.floor(Math.random() * 250) + 1}`) {
    const cookies = new Map<string, string>();
    const remember = (headers: Headers) => {
      for (const cookie of headers.getSetCookie()) {
        const [pair] = cookie.split(";");
        const index = pair?.indexOf("=") ?? -1;
        if (!pair || index < 0) continue;
        const name = pair.slice(0, index).trim();
        const value = pair.slice(index + 1).trim();
        if (/Max-Age=0/i.test(cookie) || value === "") cookies.delete(name);
        else cookies.set(name, value);
      }
    };
    const cookieHeader = () => [...cookies].map(([name, value]) => `${name}=${value}`).join("; ");
    return {
      cookies,
      async request(method: string, path: string, init: { body?: unknown; headers?: Record<string, string> } = {}) {
        // An empty value drops a default header (no Origin on a top-level navigation).
        const headers = Object.fromEntries(
          Object.entries({
            origin: WEB_ORIGIN,
            "x-forwarded-for": address,
            ...(cookies.size ? { cookie: cookieHeader() } : {}),
            ...init.headers,
          }).filter(([, value]) => value !== "")
        );
        const response = await send(method, path, { ...init, headers });
        remember(response.headers);
        return response;
      },
    };
  }

  return {
    ...base,
    app,
    auth,
    betterAuth,
    settings,
    lines,
    send,
    browser,
    /** Every line logged, serialized, the console's included: what the secrets tests search. */
    logText: () => JSON.stringify(lines) + consoleLines.join("\n"),
    consoleLines,
    async close() {
      Object.assign(console, original);
      await base.close();
    },
  };
}

export type AuthHarness = Awaited<ReturnType<typeof createAuthHarness>>;
export type Browser = ReturnType<AuthHarness["browser"]>;

/** Bootstraps the owner through POST /bootstrap and signs it in. */
export async function bootstrapOwner(h: AuthHarness, email = "owner@example.com", password = "owner-password-123") {
  const created = await h.send("POST", "/api/v1/bootstrap", {
    body: { token: BOOTSTRAP_TOKEN, email, name: "Owner", password },
  });
  if (created.status !== 201) throw new Error(`Bootstrap failed: ${created.text}`);
  const owner = h.browser();
  const signedIn = await owner.request("POST", "/api/v1/auth/sign-in/email", { body: { email, password } });
  if (signedIn.status !== 200) throw new Error(`Sign-in failed: ${signedIn.text}`);
  return { owner, user: created.body, password };
}
