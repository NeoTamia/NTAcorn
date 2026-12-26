import { describe, expect, test } from "vitest";
import { toAuthFailure } from "~/lib/auth-client";
import { hostProblem, slugify, slugProblem } from "~/lib/forms";
import { activeSection, isPublicPath, safeNextPath } from "~/lib/navigation";
import { draftProblems, draftsChanged, emptyDraft, toDrafts, toVariableInputs } from "~/lib/variables";
import { base64UrlToBuffer, bufferToBase64Url } from "~/lib/webauthn";

const at = new Date("2026-12-24T12:00:00Z");

describe("variables", () => {
  const stored = [
    { key: "SECRET", isSecret: true, updatedAt: at },
    { key: "LEVEL", value: "info", isSecret: false, updatedAt: at },
  ];

  test("a stored secret goes back without its value, a replaced one with it", () => {
    const drafts = toDrafts(stored);
    expect(toVariableInputs(drafts)).toEqual([
      { key: "LEVEL", value: "info", isSecret: false },
      { key: "SECRET", isSecret: true },
    ]);
    const secret = drafts.find(draft => draft.key === "SECRET")!;
    secret.replace = true;
    secret.value = "new";
    expect(toVariableInputs(drafts)[1]).toEqual({ key: "SECRET", value: "new", isSecret: true });
    expect(draftsChanged(drafts, stored)).toBe(true);
  });

  test("a provider reference and a file path survive an edit (M5)", () => {
    const withRefs = [
      {
        key: "DB",
        isSecret: true,
        secretRef: { provider: "vault-id", key: "db" },
        mountPath: "/run/secrets/db",
        updatedAt: at,
      },
      { key: "TOKEN", isSecret: true, mountPath: "/etc/token", updatedAt: at },
    ];
    const drafts = toDrafts(withRefs);
    expect(toVariableInputs(drafts)).toEqual([
      { key: "DB", secretRef: { provider: "vault-id", key: "db" }, mountPath: "/run/secrets/db" },
      { key: "TOKEN", isSecret: true, mountPath: "/etc/token" },
    ]);
    expect(draftsChanged(drafts, withRefs)).toBe(false);
    drafts[1]!.mountPath = "relative";
    expect([...draftProblems(drafts).values()]).toEqual(["The file path must be absolute."]);
  });

  test("renaming a secret needs its value again", () => {
    const drafts = toDrafts(stored);
    drafts.find(draft => draft.key === "SECRET")!.key = "TOKEN";
    expect([...draftProblems(drafts).values()]).toEqual(["Enter the secret value."]);
  });

  test("names must be valid and unique", () => {
    const drafts = [
      { ...emptyDraft(), key: "1BAD" },
      { ...emptyDraft(), key: "A", value: "1" },
      { ...emptyDraft(), key: "A" },
    ];
    expect([...draftProblems(drafts).values()]).toEqual([
      "Use letters, digits and underscores, not starting with a digit.",
      "A is already in the list.",
    ]);
    expect(draftsChanged(toDrafts(stored), stored)).toBe(false);
  });
});

describe("forms", () => {
  test("slugs and hostnames", () => {
    expect(slugify("Orders API ✓")).toBe("orders-api");
    expect(slugProblem("Orders")).toBeDefined();
    expect(slugProblem("orders-api")).toBeUndefined();
    expect(hostProblem("localhost")).toBeDefined();
    expect(hostProblem("shop.example.com")).toBeUndefined();
  });
});

describe("navigation", () => {
  test("sections, public pages and safe destinations", () => {
    expect(activeSection("/")?.label).toBe("Projects");
    expect(activeSection("/resources/abc")?.label).toBe("Projects");
    expect(activeSection("/servers/abc")?.label).toBe("Servers");
    expect(activeSection("/nowhere")).toBeUndefined();
    expect(isPublicPath("/auth/bootstrap")).toBe(true);
    expect(isPublicPath("/auth/device")).toBe(false);
    expect(safeNextPath("//evil.example")).toBe("/");
    expect(safeNextPath("/auth/login?next=/")).toBe("/");
    expect(safeNextPath("/resources/abc?tab=logs")).toBe("/resources/abc?tab=logs");
  });
});

describe("auth client", () => {
  test("Better Auth errors and problem documents become failures", () => {
    expect(
      toAuthFailure(401, { code: "INVALID_EMAIL_OR_PASSWORD", message: "Invalid email or password" })
    ).toMatchObject({
      status: 401,
      code: "INVALID_EMAIL_OR_PASSWORD",
      title: "Invalid email or password",
    });
    expect(toAuthFailure(403, { code: "FORBIDDEN", title: "Forbidden", detail: "No", requestId: "r" })).toMatchObject({
      title: "Forbidden",
      detail: "No",
      requestId: "r",
    });
    expect(toAuthFailure(501, null).title).toBe("Sign-in is not available on this API yet");
  });

  test("base64url round trip of WebAuthn buffers", () => {
    const bytes = new Uint8Array([0, 251, 255, 62, 63, 1]);
    const encoded = bufferToBase64Url(bytes);
    expect(encoded).not.toMatch(/[+/=]/);
    expect([...new Uint8Array(base64UrlToBuffer(encoded))]).toEqual([...bytes]);
  });
});
