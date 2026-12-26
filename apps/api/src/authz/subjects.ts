import type { AuditTarget, AuthzSubject, DeploymentStore, Environment, Principal } from "@neotamia/ntacorn-contracts";
import type { Repositories } from "@neotamia/ntacorn-database";
import type { CapabilityRule } from "./routes";

// Loads what the ABAC conditions read (spec M4 2): the project and the environment (kind, server)
// a route acts on, from its most specific id parameter. The guard runs before Elysia validates the
// parameters, so an id that is not a UUID is never sent to PostgreSQL: the subject then carries no
// project, which no project role matches, and the validation answers 422 to whoever may go on.

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const isId = (value: string | undefined): value is string => value !== undefined && UUID.test(value);

/** Route parameters naming what a route acts on, most specific first, with the type they name. */
const ID_PARAMS = [
  // M5 (lot AC): a notification rule acts on its project, or on the organization without one.
  ["ruleId", "NotificationRule"],
  ["channelId", "NotificationChannel"],
  ["deploymentId", "Deployment"],
  ["domainId", "Domain"],
  ["triggerId", "Trigger"],
  ["resourceId", "Resource"],
  ["environmentId", "Environment"],
  ["projectId", "Project"],
  ["serverId", "Server"],
  ["userId", "User"],
  ["invitationId", "Invitation"],
  ["tokenId", "ApiToken"],
] as const;

type Params = Readonly<Record<string, string | undefined>>;

/**
 * What a route acts on, for the audit log: the entity of its most specific id parameter
 * (`POST /deployments/:deploymentId/rollback` targets the deployment), else the rule's subject type.
 */
export function targetOf(fallbackType: string, params: Params): AuditTarget {
  for (const [name, type] of ID_PARAMS) {
    const value = params[name];
    if (isId(value)) return { type, id: value };
  }
  return { type: fallbackType };
}

export interface SubjectLoaderDependencies {
  repositories: Pick<Repositories, "environments" | "resources" | "domains" | "deployTriggers"> &
    Partial<Pick<Repositories, "notificationRules" | "backupPolicies" | "backupRuns">>;
  store: Pick<DeploymentStore, "get">;
}

const ofEnvironment = (environment: Environment): Pick<AuthzSubject, "project" | "environment"> => ({
  project: { id: environment.projectId },
  environment: {
    id: environment.id,
    kind: environment.kind,
    ...(environment.serverId ? { serverId: environment.serverId } : {}),
  },
});

export function createSubjectLoader({ repositories, store }: SubjectLoaderDependencies) {
  const environmentAttributes = async (environmentId: string) => {
    const environment = await repositories.environments.findById(environmentId);
    return environment ? ofEnvironment(environment) : {};
  };
  const resourceAttributes = async (resourceId: string) => {
    const resource = await repositories.resources.findById(resourceId);
    return resource ? environmentAttributes(resource.environmentId) : {};
  };

  /** The project and environment behind the most specific id of the route. */
  async function attributes(params: Params): Promise<Pick<AuthzSubject, "project" | "environment">> {
    if (isId(params.ruleId)) {
      const rule = await repositories.notificationRules?.findById(params.ruleId);
      return rule?.projectId ? { project: { id: rule.projectId } } : {};
    }
    if (isId(params.deploymentId)) {
      const deployment = await store.get(params.deploymentId);
      return deployment ? resourceAttributes(deployment.resourceId) : {};
    }
    if (isId(params.domainId)) {
      const domain = await repositories.domains.findById(params.domainId);
      return domain ? resourceAttributes(domain.resourceId) : {};
    }
    if (isId(params.triggerId)) {
      const trigger = await repositories.deployTriggers.findById(params.triggerId);
      return trigger ? resourceAttributes(trigger.resourceId) : {};
    }
    // A backup policy and its runs act on the policy's resource (NTA-118).
    if (isId(params.runId)) {
      const run = await repositories.backupRuns?.findById(params.runId);
      return run ? resourceAttributes(run.resourceId) : {};
    }
    if (isId(params.policyId)) {
      const policy = await repositories.backupPolicies?.findById(params.policyId);
      return policy ? resourceAttributes(policy.resourceId) : {};
    }
    if (isId(params.resourceId)) return resourceAttributes(params.resourceId);
    if (isId(params.environmentId)) return environmentAttributes(params.environmentId);
    // The project needs no lookup: its id is the condition, and an unknown one answers 404 later.
    if (isId(params.projectId)) return { project: { id: params.projectId } };
    return {};
  }

  return {
    /**
     * The subject of a capability rule. A missing entity gives a subject without attributes:
     * organization roles still pass and get the route's 404, project roles are refused.
     */
    async load(rule: CapabilityRule, params: Params, principal: Principal): Promise<AuthzSubject> {
      const target = targetOf(rule.subject, params);
      const id = target.type === rule.subject ? target.id : undefined;
      const found = await attributes(params);
      const environment =
        found.environment ?? (rule.environmentKind && found.project ? { kind: rule.environmentKind } : undefined);
      return {
        type: rule.subject,
        ...(id ? { id } : {}),
        ...(found.project ? { project: found.project } : {}),
        ...(environment ? { environment } : {}),
        ...(rule.own && principal.userId ? { ownerId: principal.userId } : {}),
      };
    },
  };
}

export type SubjectLoader = ReturnType<typeof createSubjectLoader>;
