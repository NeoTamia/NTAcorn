import { describe, expect, test } from "bun:test";
import { Value } from "typebox/value";
import { ERROR_DETAILS } from "@/errors";
import {
  AgentTerminalEventSchema,
  AgentTerminalInputBodySchema,
  AgentTerminalOpenBodySchema,
  CreateTerminalSessionSchema,
  TERMINAL_CLOSE_CODES,
  TERMINAL_CLOSE_REASONS,
  TerminalClientMessageSchema,
  TerminalServerMessageSchema,
  TerminalSessionSchema,
} from "@/terminal";

const id = () => Bun.randomUUIDv7();
const token = `${"a".repeat(32)}.${"b".repeat(43)}`;

describe("terminal contracts", () => {
  test("a session request takes an optional size and service", () => {
    expect(Value.Check(CreateTerminalSessionSchema, {})).toBe(true);
    expect(Value.Check(CreateTerminalSessionSchema, { cols: 120, rows: 40, service: "web" })).toBe(true);
    expect(Value.Check(CreateTerminalSessionSchema, { cols: 0 })).toBe(false);
    expect(Value.Check(CreateTerminalSessionSchema, { service: "../etc" })).toBe(false);
    expect(Value.Check(CreateTerminalSessionSchema, { command: ["sh"] })).toBe(false);
  });

  test("a session carries a signed token", () => {
    const session = { sessionId: id(), token, expiresAt: new Date().toISOString(), path: "/api/v1/terminal" };
    expect(Value.Check(TerminalSessionSchema, { ...session, idleTimeoutMs: 900_000 })).toBe(true);
    expect(Value.Check(TerminalSessionSchema, { ...session, token: "nope", idleTimeoutMs: 1 })).toBe(false);
  });

  test("client frames: open first, then input and resize", () => {
    expect(Value.Check(TerminalClientMessageSchema, { type: "open", token, cols: 80, rows: 24 })).toBe(true);
    expect(Value.Check(TerminalClientMessageSchema, { type: "input", data: "ls\r" })).toBe(true);
    expect(Value.Check(TerminalClientMessageSchema, { type: "resize", cols: 100, rows: 30 })).toBe(true);
    expect(Value.Check(TerminalClientMessageSchema, { type: "resize", cols: 100 })).toBe(false);
    expect(Value.Check(TerminalClientMessageSchema, { type: "exec", data: "ls" })).toBe(false);
  });

  test("server frames and close codes", () => {
    expect(Value.Check(TerminalServerMessageSchema, { type: "ready", sessionId: id(), idleTimeoutMs: 10 })).toBe(true);
    expect(Value.Check(TerminalServerMessageSchema, { type: "closed", reason: "exited", exitCode: 0 })).toBe(true);
    expect(Value.Check(TerminalServerMessageSchema, { type: "closed", reason: "bye" })).toBe(false);
    for (const reason of TERMINAL_CLOSE_REASONS) {
      const code = TERMINAL_CLOSE_CODES[reason];
      expect(code === 1000 || (code >= 4000 && code <= 4999)).toBe(true);
    }
  });

  test("agent bodies", () => {
    const ref = { instanceId: id(), projectId: id(), environmentId: id(), resourceId: id() };
    expect(Value.Check(AgentTerminalOpenBodySchema, { ...ref, cols: 80, rows: 24 })).toBe(true);
    expect(Value.Check(AgentTerminalOpenBodySchema, { ...ref, serverId: id(), cols: 80, rows: 24 })).toBe(true);
    expect(Value.Check(AgentTerminalOpenBodySchema, ref)).toBe(false);
    expect(Value.Check(AgentTerminalInputBodySchema, { data: btoa("ls\r") })).toBe(true);
    expect(Value.Check(AgentTerminalInputBodySchema, { data: "not base64!" })).toBe(false);
    expect(Value.Check(AgentTerminalEventSchema, { type: "output", data: btoa("hi") })).toBe(true);
    expect(Value.Check(AgentTerminalEventSchema, { type: "exit" })).toBe(true);
  });

  test("RESOURCE_NOT_RUNNING is a conflict", () => {
    expect(ERROR_DETAILS.RESOURCE_NOT_RUNNING.status).toBe(409);
  });
});
