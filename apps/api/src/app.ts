import { cors } from "@elysia/cors";
import { openapi } from "@elysia/openapi";
import {
  ApiProblemSchema,
  CreateTodoSchema,
  TodoIdParamsSchema,
  TodoListSchema,
  TodoSchema,
  UpdateTodoSchema,
} from "@neotamia/monorepo-template-contracts";
import type { TodoRepository } from "@neotamia/monorepo-template-database";
import { Type } from "typebox";
import { Elysia, NotFound, ParseError, ValidationError, problem, setupTypebox } from "elysia";
import { version } from "../package.json";
import { log } from "./logger";

// Routes use the shared TypeBox contracts instead of Elysia's `t`, so a bundled build would drop
// Elysia's implicit TypeBox registration and fail to compile validated routes.
setupTypebox();

export interface AppDependencies {
  corsOrigins: (string | RegExp)[];
  isDatabaseReady: () => Promise<boolean>;
  todos: TodoRepository;
}

const todoNotFound = { code: "TODO_NOT_FOUND", title: "Todo not found" } as const;

// Scalar reference at /openapi and the OpenAPI 3.1 document at /openapi/json, built from the route schemas.
const docs = openapi({ documentation: { info: { title: "Monorepo template API", version } } });

export function createApp(dependencies: AppDependencies) {
  const requests = new WeakMap<Request, { requestId: string; startedAt: number }>();
  // RFC 9457 problem document (application/problem+json). `type` is the kebab-case slug of `code`.
  const problemOf = <const Status extends number, const Code extends string, const Extension extends object = {}>(
    request: Request,
    status: Status,
    { code, title }: { code: Code; title: string },
    extension?: Extension
  ) =>
    problem(status, {
      ...extension,
      type: code.toLowerCase().replaceAll("_", "-"),
      code,
      title,
      requestId: requests.get(request)?.requestId,
    });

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
    .group("/api/v1/todos", app =>
      app
        .get("/", { response: TodoListSchema }, () => dependencies.todos.list())
        .get(
          "/:id",
          { params: TodoIdParamsSchema, response: { 200: TodoSchema, 404: ApiProblemSchema } },
          async ({ params, request }) =>
            (await dependencies.todos.findById(params.id)) ?? problemOf(request, 404, todoNotFound)
        )
        .post("/", { body: CreateTodoSchema, response: { 201: TodoSchema } }, async ({ body, status }) =>
          status(201, await dependencies.todos.create({ title: body.title.trim() }))
        )
        .patch(
          "/:id",
          {
            body: UpdateTodoSchema,
            params: TodoIdParamsSchema,
            response: { 200: TodoSchema, 404: ApiProblemSchema },
          },
          async ({ body, params, request }) => {
            const todo = await dependencies.todos.update(params.id, {
              ...body,
              ...(body.title === undefined ? {} : { title: body.title.trim() }),
            });
            return todo ?? problemOf(request, 404, todoNotFound);
          }
        )
        .delete(
          "/:id",
          { params: TodoIdParamsSchema, response: { 204: Type.Void(), 404: ApiProblemSchema } },
          async ({ params, request, status }) =>
            (await dependencies.todos.remove(params.id))
              ? status(204, undefined)
              : problemOf(request, 404, todoNotFound)
        )
    );
}

// The web app and other clients import this type through the declarations `bun run build` writes.
export type App = ReturnType<typeof createApp>;
