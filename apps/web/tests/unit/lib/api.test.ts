import { describe, expect, test } from "vitest";
import { toApiFailure } from "~/lib/api-error";
import { toLogEntries } from "~/lib/logs";

describe("API failures", () => {
  test("keep the problem document's code, title and request id", () => {
    const failure = toApiFailure({
      status: 404,
      value: {
        type: "project-not-found",
        code: "PROJECT_NOT_FOUND",
        title: "Project not found",
        status: 404,
        requestId: "r1",
      },
    });
    expect(failure).toEqual({
      status: 404,
      code: "PROJECT_NOT_FOUND",
      title: "Project not found",
      detail: undefined,
      requestId: "r1",
    });
  });

  test("tell an unreachable API apart from an HTTP error", () => {
    expect(toApiFailure({ status: 503, value: new TypeError("Failed to fetch") }).status).toBe(0);
    expect(toApiFailure(new Error("boom")).status).toBe(0);
    expect(toApiFailure({ status: 502, value: "Bad gateway" })).toEqual({ status: 502, title: "Request failed (502)" });
    expect(toApiFailure({ status: 401, value: "" }).title).toBe("The API rejected the token");
  });
});

describe("log events", () => {
  test("accept LogLine objects, JSON strings and plain text", () => {
    expect(
      toLogEntries({ data: { at: "2026-12-24T16:38:02Z", stream: "stderr", service: "web", line: "boom" } })
    ).toEqual([{ at: new Date("2026-12-24T16:38:02Z"), stream: "stderr", service: "web", line: "boom" }]);
    expect(toLogEntries('{"line":"ready","stream":"build"}')).toEqual([
      { line: "ready", stream: "build", at: undefined, service: undefined },
    ]);
    expect(toLogEntries("one\ntwo")).toEqual([{ line: "one" }, { line: "two" }]);
    expect(toLogEntries({ data: null })).toEqual([]);
  });

  test("ignore unknown streams and invalid dates", () => {
    expect(toLogEntries({ line: "x", stream: "other", at: "not a date" })).toEqual([
      { line: "x", stream: undefined, at: undefined, service: undefined },
    ]);
  });
});
