import { AcornError } from "@neotamia/ntacorn-contracts";

export interface NotifierOptions {
  /** Default the global fetch; the fakes of test-utils/services in tests. */
  fetch?: typeof fetch | undefined;
  /** Per request. Default 10 s. */
  timeoutMs?: number | undefined;
}

const DEFAULT_TIMEOUT_MS = 10_000;

/**
 * NOTIFICATION_FAILED with a message safe to show and log: the channel kind and an HTTP status at
 * most, never a URL (Apprise URLs carry credentials), a token or the target's answer. `retryable`
 * tells the queue whether another attempt may succeed (timeouts, network errors, 408, 424, 429, 5xx).
 */
export function notificationFailed(message: string, retryable: boolean, status?: number): AcornError {
  return new AcornError("NOTIFICATION_FAILED", message, {
    retryable,
    ...(status === undefined ? {} : { status }),
  });
}

/** True for a failure another attempt may fix; any error that is not ours counts as one. */
export function isRetryableNotificationError(error: unknown): boolean {
  if (!(error instanceof AcornError)) return true;
  if (error.code !== "NOTIFICATION_FAILED") return false;
  return error.details?.retryable === true;
}

/** apprise-api answers 424 when a target refused or could not be reached: worth another attempt. */
const retryableStatus = (status: number) => status === 408 || status === 424 || status === 429 || status >= 500;

/**
 * POSTs `body` and returns the response once it is 2xx. Every failure becomes NOTIFICATION_FAILED
 * labelled with `what` (the channel kind), the response body never read into the message.
 */
export async function post(
  what: string,
  url: string,
  init: { headers: Record<string, string>; body: string },
  options: NotifierOptions
): Promise<Response> {
  const fetcher = options.fetch ?? fetch;
  let response: Response;
  try {
    response = await fetcher(url, {
      method: "POST",
      headers: init.headers,
      body: init.body,
      redirect: "error",
      signal: AbortSignal.timeout(options.timeoutMs ?? DEFAULT_TIMEOUT_MS),
    });
  } catch (error) {
    const timedOut = error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError");
    throw notificationFailed(`${what} did not answer${timedOut ? " in time" : ""}`, true);
  }
  if (!response.ok) {
    await response.body?.cancel();
    throw notificationFailed(
      `${what} refused the notification (HTTP ${response.status})`,
      retryableStatus(response.status),
      response.status
    );
  }
  return response;
}

/** `https://host/path` without a trailing slash, for joining API paths. */
export const trimSlash = (url: string): string => url.replace(/\/+$/, "");
