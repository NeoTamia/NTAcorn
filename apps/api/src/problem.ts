import { ERROR_DETAILS, type ErrorCode } from "@neotamia/ntacorn-contracts";
import { problem } from "elysia";

export interface RequestContext {
  requestId: string;
  startedAt: number;
}

/** Request bookkeeping shared by the hooks and the routes, keyed by the Request object. */
export function createRequestTracker() {
  const requests = new WeakMap<Request, RequestContext>();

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

  /** Problem for a stable contract error code, with its title and HTTP status. */
  const problemFor = <const Code extends ErrorCode>(request: Request, code: Code, extension?: object) =>
    problemOf(request, ERROR_DETAILS[code].status, { code, title: ERROR_DETAILS[code].title }, extension);

  return { requests, problemOf, problemFor };
}

export type ProblemOf = ReturnType<typeof createRequestTracker>["problemOf"];
