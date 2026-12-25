import { cors } from "@elysia/cors";
import { openapi } from "@elysia/openapi";
import type { Authenticator } from "@neotamia/ntacorn-contracts";
import { Elysia, NotFound, ParseError, ValidationError, setupTypebox } from "elysia";
import { version } from "../package.json";
import { log } from "./logger";
import { createRequestTracker } from "./problem";
import { v1Routes } from "./routes/v1";

// Routes use the shared TypeBox contracts instead of Elysia's `t`, so a bundled build would drop
// Elysia's implicit TypeBox registration and fail to compile validated routes.
setupTypebox();

export interface AppDependencies {
  corsOrigins: (string | RegExp)[];
  isDatabaseReady: () => Promise<boolean>;
  /** Guards /api/v1. M1: StaticTokenAuthenticator. */
  authenticator: Authenticator;
}

// Scalar reference at /openapi and the OpenAPI 3.1 document at /openapi/json, built from the route schemas.
const docs = openapi({ documentation: { info: { title: "NTAcorn API", version } } });

export function createApp(dependencies: AppDependencies) {
  const { requests, problemOf } = createRequestTracker();

  return new Elysia()
    .onRequest(({ request, set }) => {
      const requestId = crypto.randomUUID();
      requests.set(request, { requestId, startedAt: performance.now() });
      set.headers["x-request-id"] = requestId;
    })
    .onError(({ error, request }) => {
      // Response validation failures (status 500) are server bugs and fall through to the generic error.
      if (error instanceof ValidationError && error.status === 422) {
        // Keep where validation failed; Elysia's other diagnostics echo the request and stay out.
        const { payload } = error;
        const location = "property" in payload ? { on: payload.on, property: payload.property } : {};
        return problemOf(request, 422, { code: "VALIDATION_ERROR", title: "Invalid request" }, location);
      }
      if (error instanceof ParseError)
        return problemOf(request, 400, { code: "PARSE_ERROR", title: "Invalid request body" });
      if (error instanceof NotFound) return problemOf(request, 404, { code: "NOT_FOUND", title: "Route not found" });
      log("error", "request.failed", {
        requestId: requests.get(request)?.requestId,
        errorType: error instanceof Error ? error.name : "UnknownError",
      });
      return problemOf(request, 500, { code: "INTERNAL_ERROR", title: "Internal server error" });
    })
    .onAfterResponse(({ request, responseValue, route, set }) => {
      const context = requests.get(request);
      log("info", "request.completed", {
        requestId: context?.requestId,
        method: request.method,
        route: route ?? "unmatched",
        status:
          responseValue instanceof Response ? responseValue.status : typeof set.status === "number" ? set.status : 200,
        durationMs: Math.round(performance.now() - (context?.startedAt ?? performance.now())),
      });
    })
    .use(
      cors({
        origin: dependencies.corsOrigins,
        exposeHeaders: ["x-request-id"],
        // @elysia/cors 2 no longer allows credentials by default; keep the 1.x response headers.
        credentials: true,
      })
    )
    .use(docs)
    .get("/health", () => ({ status: "ok" as const }))
    .get("/ready", async ({ request }) => {
      const ready = await dependencies.isDatabaseReady();
      return ready
        ? { status: "ready" as const }
        : problemOf(request, 503, { code: "NOT_READY", title: "Database unavailable" });
    })
    .use(v1Routes({ authenticator: dependencies.authenticator, problemOf }));
}

// The web app and other clients import this type through the declarations `bun run build` writes.
export type App = ReturnType<typeof createApp>;
