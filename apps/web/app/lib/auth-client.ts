import type { ApiFailure } from "~/lib/api-error";
import { credentialToJSON, toCreationOptions, toRequestOptions, type JsonRecord } from "~/lib/webauthn";

// Better Auth's own routes, mounted by lot U under /api/v1/auth (spec M4 4.3). They are untyped in
// the Eden client (`/auth/*` is one catch-all route), and better-auth/client is not a dependency of
// the web, so they are called with fetch. The session is an HttpOnly cookie of the API origin: every
// call sends `credentials: "include"`.

export type AuthResult<T> = { ok: true; data: T } | { ok: false; failure: ApiFailure };

const record = (value: unknown): Record<string, unknown> | undefined =>
  value !== null && typeof value === "object" ? (value as Record<string, unknown>) : undefined;

/**
 * Better Auth errors are `{ code, message }`; the NTAcorn API answers problem documents
 * (`{ code, title, detail }`). Both become an ApiFailure, whose text is safe to show.
 */
export function toAuthFailure(status: number, body: unknown): ApiFailure {
  const value = record(body);
  const code = typeof value?.code === "string" ? value.code : undefined;
  const message = typeof value?.message === "string" ? value.message : undefined;
  const title = typeof value?.title === "string" ? value.title : undefined;
  const detail = typeof value?.detail === "string" ? value.detail : undefined;
  if (status === 501)
    return { status, code: code ?? "NOT_IMPLEMENTED", title: "Sign-in is not available on this API yet" };
  return {
    status,
    code,
    title: title ?? message ?? (status === 401 ? "Wrong credentials" : `Request failed (${status})`),
    detail: title ? detail : undefined,
    requestId: typeof value?.requestId === "string" ? value.requestId : undefined,
  };
}

function apiBase(): string {
  return useRuntimeConfig().public.apiBaseUrl.replace(/\/$/, "");
}

async function call<T>(
  path: string,
  init: { method?: "GET" | "POST"; body?: unknown; headers?: Record<string, string> } = {}
): Promise<AuthResult<T>> {
  let response: Response;
  try {
    response = await globalThis.fetch(`${apiBase()}/api/v1/auth${path}`, {
      method: init.method ?? (init.body === undefined ? "GET" : "POST"),
      credentials: "include",
      headers: { ...(init.body === undefined ? {} : { "content-type": "application/json" }), ...init.headers },
      body: init.body === undefined ? undefined : JSON.stringify(init.body),
    });
  } catch {
    return {
      ok: false,
      failure: {
        status: 0,
        title: "The API cannot be reached",
        detail: "Check that the API is running and that this page's origin is allowed by its CORS settings.",
      },
    };
  }
  const text = await response.text();
  let body: unknown = null;
  try {
    body = text ? JSON.parse(text) : null;
  } catch {
    body = null;
  }
  return response.ok ? { ok: true, data: body as T } : { ok: false, failure: toAuthFailure(response.status, body) };
}

/** What POST /sign-in/email answers: a session, or a second factor to give (twoFactor plugin). */
export type SignInResult = { twoFactorRedirect: true; twoFactorMethods?: string[] } | { twoFactorRedirect?: false };

export const signInWithEmail = (input: { email: string; password: string; rememberMe: boolean }) =>
  call<SignInResult>("/sign-in/email", { body: input });

/** Header of a sign-up from an invitation (lot U): the API then accepts the invitation itself. */
export const INVITATION_HEADER = "x-acorn-invitation";

export const signUpWithEmail = (input: { name: string; email: string; password: string }, invitationToken?: string) =>
  call<unknown>("/sign-up/email", {
    body: input,
    ...(invitationToken ? { headers: { [INVITATION_HEADER]: invitationToken } } : {}),
  });

/**
 * OAuth (GitHub, Google, Microsoft) and the generic OIDC provider (NTAuth) share /sign-in/social in
 * Better Auth 1.7: it answers the provider URL, where the browser goes. Better Auth sends the
 * browser back to `callbackURL` with the session cookie set, or to `errorCallbackURL?error=`.
 */
export const startSocialSignIn = (input: { provider: string; callbackURL: string; errorCallbackURL: string }) =>
  call<{ url?: string; redirect?: boolean }>("/sign-in/social", { body: { ...input, disableRedirect: true } });

export const verifyTotp = (input: { code: string; trustDevice: boolean }) =>
  call<unknown>("/two-factor/verify-totp", { body: input });

export const verifyBackupCode = (input: { code: string; trustDevice: boolean }) =>
  call<unknown>("/two-factor/verify-backup-code", { body: input });

export const signOut = () => call<unknown>("/sign-out", { body: {} });

export const enableTwoFactor = (password: string) =>
  call<{ totpURI: string; backupCodes: string[] }>("/two-factor/enable", { body: { password } });

export const disableTwoFactor = (password: string) => call<unknown>("/two-factor/disable", { body: { password } });

export const regenerateBackupCodes = (password: string) =>
  call<{ backupCodes: string[] }>("/two-factor/generate-backup-codes", { body: { password } });

export interface Passkey {
  id: string;
  name?: string | null;
  createdAt?: string;
  deviceType?: string;
}

export const listPasskeys = () => call<Passkey[]>("/passkey/list-user-passkeys");

export const deletePasskey = (id: string) => call<unknown>("/passkey/delete-passkey", { body: { id } });

/** True when this browser can use passkeys at all. */
export function passkeysSupported(): boolean {
  return import.meta.client && typeof window.PublicKeyCredential === "function" && "credentials" in navigator;
}

const cancelled: ApiFailure = { status: 0, code: "AUTH_CANCELLED", title: "The passkey prompt was closed" };

/** Signs in with a passkey: the API's challenge, the browser's assertion, then its verification. */
export async function signInWithPasskey(): Promise<AuthResult<unknown>> {
  const options = await call<JsonRecord>("/passkey/generate-authenticate-options");
  if (!options.ok) return options;
  let credential: Credential | null;
  try {
    credential = await navigator.credentials.get({ publicKey: toRequestOptions(options.data) });
  } catch {
    return { ok: false, failure: cancelled };
  }
  if (!credential) return { ok: false, failure: cancelled };
  return call("/passkey/verify-authentication", { body: { response: credentialToJSON(credential) } });
}

/** Registers a passkey for the signed-in user. */
export async function registerPasskey(name: string): Promise<AuthResult<unknown>> {
  const options = await call<JsonRecord>("/passkey/generate-register-options");
  if (!options.ok) return options;
  let credential: Credential | null;
  try {
    credential = await navigator.credentials.create({ publicKey: toCreationOptions(options.data) });
  } catch {
    return { ok: false, failure: cancelled };
  }
  if (!credential) return { ok: false, failure: cancelled };
  return call("/passkey/verify-registration", { body: { response: credentialToJSON(credential), name } });
}
