/** An API failure narrowed to what the UI shows. Safe to render: problem documents carry no secrets. */
export interface ApiFailure {
  /** HTTP status, or 0 when the API could not be reached. */
  status: number;
  code?: string | undefined;
  title: string;
  detail?: string | undefined;
  requestId?: string | undefined;
  /** Where a 422 validation failed (`/name`), when the API says. */
  property?: string | undefined;
}

const record = (value: unknown): Record<string, unknown> | undefined =>
  value !== null && typeof value === "object" ? (value as Record<string, unknown>) : undefined;

const text = (value: unknown): string | undefined => (typeof value === "string" && value ? value : undefined);

const FALLBACK_TITLES: Record<number, string> = {
  401: "Sign in again",
  403: "You are not allowed to do this",
  404: "Not found",
  501: "Not available yet",
};

/**
 * Turns whatever an Eden call threw (EdenFetchError with a problem document, a network error, or
 * anything else) into an ApiFailure. Eden reports a failed fetch as status 503 with the TypeError
 * as its value, which is told apart from a real 503 by the missing problem document.
 */
export function toApiFailure(error: unknown): ApiFailure {
  const source = record(error);
  const status = typeof source?.status === "number" ? source.status : undefined;
  const problem = record(source?.value);

  if (status !== undefined && problem && text(problem.code)) {
    return {
      status,
      code: text(problem.code),
      title: text(problem.title) ?? FALLBACK_TITLES[status] ?? `Request failed (${status})`,
      detail: text(problem.detail),
      requestId: text(problem.requestId),
      property: text(problem.property),
    };
  }
  if (status !== undefined && status !== 503 && status >= 400) {
    return { status, title: FALLBACK_TITLES[status] ?? `Request failed (${status})` };
  }
  return {
    status: 0,
    title: "The API cannot be reached",
    detail: "Check that the API is running and that this page's origin is allowed by its CORS settings.",
  };
}
