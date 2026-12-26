import { ERROR_DETAILS, type ErrorCode } from "@neotamia/ntacorn-contracts";
import { problem } from "elysia";

/** Every HTTP status of ERROR_DETAILS. */
export const ERROR_STATUSES = [401, 403, 404, 409, 410, 412, 422, 429, 500, 501, 502, 503] as const;
export type ErrorStatus = (typeof ERROR_STATUSES)[number];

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

  /**
   * Problem for a stable contract error code, with its title and HTTP status. `code` is typed as a
   * string: every v1 route already declares ApiProblemSchema, whose `code` is a string, and the
   * union of every ErrorCode literal, repeated in the error type of each route, made the App
   * declarations exceed what TypeScript serializes (TS7056).
   */
  const problemFor = (request: Request, code: ErrorCode, extension?: object) =>
    problemOf(
      request,
      // ERROR_DETAILS types its statuses as `number`; a plain number would let Eden read every
      // problem as a possible 2xx body. These are the statuses it holds (checked by a unit test).
      ERROR_DETAILS[code].status as ErrorStatus,
      { code: code as string, title: ERROR_DETAILS[code].title },
      extension
    );

  return { requests, problemOf, problemFor };
}

export type ProblemOf = ReturnType<typeof createRequestTracker>["problemOf"];
