import { describe, expect, test } from "bun:test";
import { integerOption, parseCommandArgs, splitCommand } from "@/args";
import { CliError } from "@/errors";

const known = new Set(["project create", "project list", "deploy", "status"]);
const isCommand = (words: string[]) => known.has(words.join(" "));

describe("splitCommand", () => {
  test("finds a two-word command and keeps its arguments", () => {
    expect(splitCommand(["project", "create", "shop", "--name", "Shop"], isCommand)).toEqual({
      words: ["project", "create"],
      rest: ["shop", "--name", "Shop"],
    });
  });

  test("skips global options, and their values, placed before the command", () => {
    expect(splitCommand(["--json", "-p", "shop", "deploy", "web", "--wait"], isCommand)).toEqual({
      words: ["deploy"],
      rest: ["--json", "-p", "shop", "web", "--wait"],
    });
  });

  test("prefers a one-word command when the second word is an argument", () => {
    expect(splitCommand(["status", "web"], isCommand)).toEqual({ words: ["status"], rest: ["web"] });
  });

  test("reports an unknown command", () => {
    expect(splitCommand(["project", "explode"], isCommand)).toMatchObject({ unknown: true });
  });
});

describe("parseCommandArgs", () => {
  test("merges the global and the command options", () => {
    const parsed = parseCommandArgs(["web", "--wait", "--env", "staging", "--json"], { wait: { type: "boolean" } });
    expect(parsed.positionals).toEqual(["web"]);
    expect(parsed.values).toMatchObject({ wait: true, env: "staging", json: true });
  });

  test("turns an unknown option into a usage error", () => {
    let caught: unknown;
    try {
      parseCommandArgs(["--force"], {});
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(CliError);
    expect((caught as CliError).exitCode).toBe(2);
  });

  test("checks integer options", () => {
    expect(integerOption({ port: "80" }, "port", 1, 65535)).toBe(80);
    expect(integerOption({}, "port", 1, 65535)).toBeUndefined();
    expect(() => integerOption({ port: "80a" }, "port", 1, 65535)).toThrow("--port must be an integer");
    expect(() => integerOption({ port: "70000" }, "port", 1, 65535)).toThrow(CliError);
  });
});
