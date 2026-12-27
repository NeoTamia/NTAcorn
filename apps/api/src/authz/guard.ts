import {
  AcornError,
  auditActor,
  type AuthzTarget,
  type Authenticator,
  type Principal,
} from "@neotamia/ntacorn-contracts";
import { decisionWithoutSubject } from "@neotamia/ntacorn-permissions";
import type { AuditService, ClientAddress } from "../audit/service";
import { requestMeta } from "../audit/service";
import { ruleFor, signedInChanges, type CapabilityRule, type RouteRule } from "./routes";
import type { AuthzService } from "./service";
import { targetOf } from "./subjects";

// The guard of every API v1 route (spec M4 4.3, NTA-31). It runs in Elysia's transform phase,
// before the parameters and the body are validated: an anonymous caller gets 401 and a caller
// without the capability 403 whatever it sent, and learns nothing about the schemas.
//
// - 401 UNAUTHENTICATED without a principal;
// - 403 FORBIDDEN without the route's capability on its subject, recorded as `authz.denied`;
// - a signed-in route that changes something needs a session or a token of scope `*` (L3);
// - a route without a rule in authz/routes.ts is refused (403): new routes are closed by default;
// - once the route answers, its audit action is recorded with the outcome.

type Params = Readonly<Record<string, string | undefined>>;

/** Authenticates a request once, however many hooks and plugins ask for its principal. */
export function authenticateOnce(authenticator: Authenticator): Authenticator {
  const seen = new WeakMap<Request, Promise<Principal | null>>();
  return {
    authenticate(request) {
      let pending = seen.get(request);
      if (!pending) {
        pending = authenticator.authenticate(request);
        seen.set(request, pending);
      }
      return pending;
    },
  };
}

interface GuardState {
  principal: Principal;
  /** The guard refused and recorded the refusal. */
  denied: boolean;
}

export interface GuardDependencies {
  /** The authenticator of the route modules too (authenticateOnce), so a request is checked once. */
  authenticator: Authenticator;
  authz: AuthzService;
  audit: Pick<AuditService, "record">;
}

/** `status(202, value)` answers: Elysia wraps the value with its status. */
function unwrapStatus(responseValue: unknown): { status?: number; value: unknown } {
  if (
    responseValue &&
    typeof responseValue === "object" &&
    "status" in responseValue &&
    "response" in responseValue &&
    typeof responseValue.status === "number"
  )
    return { status: responseValue.status, value: responseValue.response };
  return { value: responseValue };
}

/** The status of an answer. */
function statusOf(responseValue: unknown, status: unknown): number {
  if (responseValue instanceof Response) return responseValue.status;
  const wrapped = unwrapStatus(responseValue).status;
  if (wrapped !== undefined) return wrapped;
  return typeof status === "number" ? status : 200;
}

/** The id of what a route created or returned, when its answer is an object with one. */
function resultIdOf(responseValue: unknown): string | undefined {
  if (responseValue instanceof Response) return undefined;
  const { value } = unwrapStatus(responseValue);
  if (!value || typeof value !== "object" || !("id" in value)) return undefined;
  return typeof value.id === "string" ? value.id : undefined;
}

export function createAuthzGuard({ authenticator, authz, audit }: GuardDependencies) {
  const states = new WeakMap<Request, GuardState>();
  const { authorizer, subjects } = authz;

  async function decide(rule: CapabilityRule, principal: Principal, params: Params): Promise<[boolean, AuthzTarget]> {
    if (rule.list) return [authorizer.can(principal, rule.action, rule.subject), rule.subject];
    const quick = decisionWithoutSubject(authorizer.abilityFor(principal), rule.action, rule.subject);
    if (quick !== null) return [quick, rule.subject];
    const subject = await subjects.load(rule, params, principal);
    return [authorizer.can(principal, rule.action, subject), subject];
  }

  return {
    /** onTransform, after the public routes: 401, then the capability of the route (403). */
    async check({
      request,
      route,
      params,
      server,
    }: {
      request: Request;
      route?: string | undefined;
      params?: Params | undefined;
      server: ClientAddress | null;
    }): Promise<void> {
      const rule: RouteRule | undefined = ruleFor(request.method, route);
      // A route without parameters has none in this phase.
      const ids = params ?? {};
      if (rule?.kind === "public") return;
      const principal = await authenticator.authenticate(request);
      if (!principal) throw new AcornError("UNAUTHENTICATED", "Sign in, or send Authorization: Bearer <token>");
      const state: GuardState = { principal, denied: false };
      states.set(request, state);
      if (rule?.kind === "signed-in") {
        // A session and the administrator token carry `*`; an API token carries its own scopes.
        if (!signedInChanges(rule, request.method) || principal.scopes.includes("*")) return;
        state.denied = true;
        await audit.record({
          actor: auditActor(principal),
          action: "authz.denied",
          outcome: "denied",
          target: targetOf("Route", ids),
          ...requestMeta(request, server),
          data: { route: `${request.method} ${route ?? ""}`, scope: "*" },
        });
        throw new AcornError("FORBIDDEN", "This route needs a session or an API token of scope *");
      }

      const [allowed, subject] = rule ? await decide(rule, principal, ids) : [false, "unknown"];
      if (allowed) return;
      state.denied = true;
      const type = typeof subject === "string" ? subject : subject.type;
      await audit.record({
        actor: auditActor(principal),
        action: "authz.denied",
        outcome: "denied",
        target: targetOf(type, ids),
        ...requestMeta(request, server),
        data: {
          route: `${request.method} ${route ?? ""}`,
          ...(rule ? { capability: rule.action } : { unmapped: true }),
        },
      });
      throw new AcornError(
        "FORBIDDEN",
        rule ? `Not allowed to ${rule.action} ${type}` : "This route has no authorization rule"
      );
    },

    /**
     * onAfterHandle: a list route keeps the items the caller may act on. The list is changed in
     * place: a hook that returned a body would add its type to every route's response type.
     */
    filter({
      request,
      route,
      responseValue,
    }: {
      request: Request;
      route?: string | undefined;
      responseValue: unknown;
    }): void {
      const rule = ruleFor(request.method, route);
      const state = states.get(request);
      if (rule?.kind !== "capability" || !rule.list?.visible || !state) return;
      const { visible } = rule.list;
      const { value } = unwrapStatus(responseValue);
      if (!value || typeof value !== "object" || !("items" in value) || !Array.isArray(value.items)) return;
      const items: { id: string }[] = value.items;
      const kept = items.filter(item => authorizer.can(state.principal, rule.action, visible(item)));
      items.splice(0, items.length, ...kept);
    },

    /**
     * onAfterResponse, registered before every v1 route: the audit action of the route, with its
     * outcome, and the 403 a handler answered (a refusal the guard did not see).
     */
    async record({
      request,
      route,
      params,
      set,
      responseValue,
      server,
    }: {
      request: Request;
      route?: string | undefined;
      params?: Params | undefined;
      set: { status?: unknown };
      responseValue: unknown;
      server: ClientAddress | null;
    }): Promise<void> {
      const rule = ruleFor(request.method, route);
      const state = states.get(request);
      if (state?.denied) return;
      const status = statusOf(responseValue, set.status);
      const fallback = rule?.kind === "capability" ? rule.subject : "Route";
      const base = {
        actor: auditActor(state?.principal),
        target: targetOf(fallback, params ?? {}),
        ...requestMeta(request, server),
      };
      if (status === 403 && state) {
        await audit.record({
          ...base,
          action: "authz.denied",
          outcome: "denied",
          data: { route: `${request.method} ${route ?? ""}`, status },
        });
        return;
      }
      // An anonymous call to a guarded route never reached it.
      if (!rule?.audit || status === 401) return;
      const resultId = status < 400 ? resultIdOf(responseValue) : undefined;
      // A creation names no id in its path: its target is what it created.
      const target = !base.target.id && resultId ? { type: base.target.type, id: resultId } : base.target;
      await audit.record({
        ...base,
        target,
        action: rule.audit,
        outcome: status < 400 ? "success" : "failure",
        data: { route: `${request.method} ${route ?? ""}`, status, ...(resultId ? { resultId } : {}) },
      });
    },
  };
}

export type AuthzGuard = ReturnType<typeof createAuthzGuard>;
