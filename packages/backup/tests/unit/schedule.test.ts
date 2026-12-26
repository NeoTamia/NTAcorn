import { describe, expect, test } from "bun:test";
import { nextCronOccurrence } from "@/schedule";

const at = (iso: string) => new Date(iso);
const next = (expression: string, after: string) => nextCronOccurrence(expression, at(after)).toISOString();

describe("cron schedules of the backup policies (M5-I, UTC)", () => {
  test("the next minute strictly after, seconds dropped", () => {
    expect(next("* * * * *", "2026-12-26T10:15:30Z")).toBe("2026-12-26T10:16:00.000Z");
    expect(next("*/15 * * * *", "2026-12-26T10:15:00Z")).toBe("2026-12-26T10:30:00.000Z");
    expect(next("5/20 * * * *", "2026-12-26T10:26:00Z")).toBe("2026-12-26T10:45:00.000Z");
  });

  test("hours, days, months and lists", () => {
    expect(next("30 2 * * *", "2026-12-26T03:00:00Z")).toBe("2026-12-27T02:30:00.000Z");
    expect(next("0 0 1 * *", "2026-12-26T00:00:00Z")).toBe("2027-01-01T00:00:00.000Z");
    expect(next("0 12 * 6,7 *", "2026-12-26T00:00:00Z")).toBe("2027-06-01T12:00:00.000Z");
    expect(next("0 0 29 2 *", "2026-12-26T00:00:00Z")).toBe("2028-02-29T00:00:00.000Z");
  });

  test("days of week, 7 is Sunday, and either day field when both are restricted", () => {
    // 2026-12-26 is a Saturday.
    expect(next("0 9 * * 1-5", "2026-12-26T10:00:00Z")).toBe("2026-12-28T09:00:00.000Z");
    expect(next("0 9 * * 7", "2026-12-26T10:00:00Z")).toBe("2026-12-27T09:00:00.000Z");
    expect(next("0 0 1 * 1", "2026-12-26T10:00:00Z")).toBe("2026-12-28T00:00:00.000Z");
  });

  test("macros", () => {
    expect(next("@hourly", "2026-12-26T10:00:00Z")).toBe("2026-12-26T11:00:00.000Z");
    expect(next("@daily", "2026-12-26T10:00:00Z")).toBe("2026-12-27T00:00:00.000Z");
    expect(next("@weekly", "2026-12-26T10:00:00Z")).toBe("2026-12-27T00:00:00.000Z");
    expect(next("@yearly", "2026-12-26T10:00:00Z")).toBe("2027-01-01T00:00:00.000Z");
  });

  test("an invalid or impossible expression is refused", () => {
    expect(() => nextCronOccurrence("61 * * * *", new Date())).toThrow();
    expect(() => nextCronOccurrence("0 0 31 2 *", new Date())).toThrow("never runs");
  });
});
