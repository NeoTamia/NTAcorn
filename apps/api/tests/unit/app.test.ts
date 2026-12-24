import { describe, expect, mock, test } from "bun:test";
import type { TodoRepository } from "@neotamia/monorepo-template-database";
import { createApp } from "@/app";

const createdAt = new Date("2026-08-23T10:00:00.000Z");
const todo = {
  id: "89a26784-421d-4ad2-8072-3a926109de8e",
  title: "Ship the template",
  completed: false,
  createdAt,
  updatedAt: createdAt,
};

function repository(): TodoRepository {
  return {
    create: mock(async () => todo),
    findById: mock(async () => todo),
    list: mock(async () => [todo]),
    update: mock(async () => todo),
    remove: mock(async () => true),
  };
}

describe("API", () => {
  test("reports liveness", async () => {
    const app = createApp({
      corsOrigins: [],
      isDatabaseReady: async () => true,
      todos: repository(),
    });
    const response = await app.handle(new Request("http://localhost/health"));
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ status: "ok" });
  });

  test("returns a validated todo list", async () => {
    const app = createApp({
      corsOrigins: [],
      isDatabaseReady: async () => true,
      todos: repository(),
    });
    const response = await app.handle(new Request("http://localhost/api/v1/todos/"));
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual([
      { ...todo, createdAt: createdAt.toISOString(), updatedAt: createdAt.toISOString() },
    ]);
  });

  describe("errors are RFC 9457 problems", () => {
    const missingId = "00000000-0000-4000-8000-000000000000";

    async function problemFor(request: Request, todos: Partial<TodoRepository> = {}) {
      const app = createApp({
        corsOrigins: [],
        isDatabaseReady: async () => false,
        todos: { ...repository(), ...todos },
      });
      const response = await app.handle(request);
      expect(response.headers.get("content-type")).toStartWith("application/problem+json");
      const body = (await response.json()) as Record<string, unknown>;
      expect(body.requestId).toBe(response.headers.get("x-request-id") ?? "missing");
      return { status: response.status, body };
    }

    test("for a missing todo", async () => {
      const { status, body } = await problemFor(new Request(`http://localhost/api/v1/todos/${missingId}`), {
        findById: mock(async () => null),
      });
      expect(status).toBe(404);
      expect(body).toMatchObject({
        type: "todo-not-found",
        code: "TODO_NOT_FOUND",
        title: "Todo not found",
        status: 404,
      });
    });

    test("for an invalid body, with where it failed", async () => {
      const { status, body } = await problemFor(
        new Request("http://localhost/api/v1/todos/", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ title: "" }),
        })
      );
      expect(status).toBe(422);
      expect(body).toMatchObject({ code: "VALIDATION_ERROR", status: 422, on: "body", property: "/title" });
      expect(body).not.toHaveProperty("found");
    });

    test("for an unparsable body and an unknown route", async () => {
      const parse = await problemFor(
        new Request("http://localhost/api/v1/todos/", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: "{",
        })
      );
      expect(parse).toMatchObject({ status: 400, body: { code: "PARSE_ERROR", type: "parse-error" } });
      const route = await problemFor(new Request("http://localhost/nope"));
      expect(route).toMatchObject({ status: 404, body: { code: "NOT_FOUND", type: "not-found" } });
    });

    test("for an unavailable database", async () => {
      const ready = await problemFor(new Request("http://localhost/ready"));
      expect(ready).toMatchObject({ status: 503, body: { code: "NOT_READY" } });
    });

    test("without leaking unexpected errors", async () => {
      const { status, body } = await problemFor(new Request("http://localhost/api/v1/todos/"), {
        list: mock(async () => {
          throw new Error("connection string leaked");
        }),
      });
      expect(status).toBe(500);
      expect(body).toMatchObject({ code: "INTERNAL_ERROR", title: "Internal server error" });
      expect(JSON.stringify(body)).not.toContain("leaked");
    });
  });
});
