// In-memory fakes of the operations services (lot X) for the browser tests: servers, the GitHub
// App and its manifest flow, repository links, triggers, previews, users, invitations, API tokens,
// instance settings, the audit log, deploy and restart, the terminal (the API's real terminal service
// over an echoing agent), and the backups of the database a test adds with the preview seed
// (NTA-104). State is reset by POST /__e2e/reset before each test.
import {
  AcornError,
  DEFAULT_INSTANCE_DEFAULTS,
  DEFAULT_ORGANIZATION_ID,
  LOCAL_SERVER_ID,
  type ApiToken,
  type AuditEvent,
  type BackupDestinationConfig,
  type BackupPolicy,
  type BackupRun,
  type CreateApiToken,
  type CreateDeployTrigger,
  type CreateInvitation,
  type CreateServer,
  type DeployTrigger,
  type Environment,
  type GitApp,
  type Invitation,
  type InstanceSettingsView,
  type Preview,
  type PreviewPolicy,
  type PrincipalProjectRole,
  type PutPreviewPolicy,
  type PutProjectRoles,
  type PutRepositoryLink,
  type PutSeedPolicy,
  type RepositoryLink,
  type Resource,
  type SeedPolicy,
  type Server,
  type TerminalChannel,
  type UpdateDeployTrigger,
  type UpdateInstanceSettings,
  type UpdateServer,
  type User,
} from "@neotamia/ntacorn-contracts";
import type { Lookups } from "../../../api/src/control-plane/types";
import { createTerminalService } from "../../../api/src/terminal";
import {
  environments as permanentEnvironments,
  gitApp as fixtureApp,
  ids,
  installations,
  previewEnvironment,
  previewPolicy as fixturePolicy,
  previews as fixturePreviews,
  project,
  repositoryLink as fixtureLink,
  resources,
  servers as fixtureServers,
  triggers as fixtureTriggers,
} from "../fixtures/api";

const at = (iso: string) => new Date(iso);
const clone = <T>(value: T): T => structuredClone(value);
const environments: Environment[] = [...permanentEnvironments, previewEnvironment];

export const opsIds = {
  owner: "0194f5a0-0000-7000-8000-000000000061",
  member: "0194f5a0-0000-7000-8000-000000000062",
  invitation: "0194f5a0-0000-7000-8000-000000000063",
  token: "0194f5a0-0000-7000-8000-000000000064",
} as const;

const fixtureUsers: User[] = [
  {
    id: opsIds.owner,
    email: "ada@example.com",
    name: "Ada Owner",
    emailVerified: true,
    twoFactorEnabled: true,
    role: "owner",
    projectRoles: [],
    createdAt: at("2026-12-20T09:00:00Z"),
    updatedAt: at("2026-12-20T09:00:00Z"),
  },
  {
    id: opsIds.member,
    email: "grace@example.com",
    name: "Grace Member",
    emailVerified: true,
    twoFactorEnabled: false,
    role: "member",
    projectRoles: [{ projectId: ids.project, role: "deployer", conditions: { environmentKinds: ["preview"] } }],
    createdAt: at("2026-12-22T09:00:00Z"),
    updatedAt: at("2026-12-22T09:00:00Z"),
  },
];

const fixtureInvitations: Invitation[] = [
  {
    id: opsIds.invitation,
    email: "linus@example.com",
    orgId: DEFAULT_ORGANIZATION_ID,
    role: "admin",
    projectRoles: [],
    invitedBy: opsIds.owner,
    expiresAt: at("2027-12-31T09:00:00Z"),
    createdAt: at("2026-12-24T09:00:00Z"),
  },
];

const fixtureTokens: ApiToken[] = [
  {
    id: opsIds.token,
    userId: opsIds.owner,
    name: "laptop",
    prefix: "acorn_pat_AbCd1234",
    scopes: ["*"],
    lastUsedAt: at("2026-12-25T09:00:00Z"),
    createdAt: at("2026-12-23T09:00:00Z"),
  },
];

const fixtureAudit: AuditEvent[] = Array.from({ length: 60 }, (_, index) => {
  const minute = String(59 - index).padStart(2, "0");
  const failed = index % 7 === 3;
  return {
    id: `0194f5a0-0000-7000-8000-${String(1000 + 60 - index).padStart(12, "0")}`,
    at: at(`2026-12-25T10:${minute}:00Z`),
    actor: { subject: "admin", kind: "admin" },
    action: failed ? "authz.denied" : index % 2 === 0 ? "deployment.created" : "server.updated",
    target: failed ? { type: "Server", id: ids.node2 } : { type: "Resource", id: ids.web },
    outcome: failed ? "denied" : "success",
    ip: "127.0.0.1",
    data: { revision: index },
  } satisfies AuditEvent;
});

const fixtureSettings: InstanceSettingsView = {
  instanceId: "0194f5a0-0000-7000-8000-000000000071",
  baseDomain: "example.com",
  previewDomain: "preview.example.com",
  defaults: DEFAULT_INSTANCE_DEFAULTS,
  auth: { registrationEnabled: false, requireTwoFactorForAdmins: false },
  updatedAt: at("2026-12-25T08:00:00Z"),
};

const fixtureDestination: BackupDestinationConfig = {
  id: ids.backupDestination,
  orgId: DEFAULT_ORGANIZATION_ID,
  kind: "s3",
  name: "offsite",
  location: "s3://acorn-backups/",
  createdAt: at("2026-12-26T09:00:00Z"),
  updatedAt: at("2026-12-26T09:00:00Z"),
};
const fixtureBackupPolicy: BackupPolicy = {
  id: ids.backupPolicy,
  resourceId: ids.database,
  source: { kind: "postgres" },
  destinationId: ids.backupDestination,
  schedule: "0 3 * * *",
  retention: { count: 7 },
  encrypt: false,
  preDeploy: false,
  enabled: true,
  createdAt: at("2026-12-26T09:00:00Z"),
  updatedAt: at("2026-12-26T09:00:00Z"),
};
const fixtureBackupRun: BackupRun = {
  id: ids.backupRun,
  policyId: ids.backupPolicy,
  resourceId: ids.database,
  status: "succeeded",
  trigger: "schedule",
  key: `${ids.database}/${ids.backupPolicy}/${ids.backupRun}.dump`,
  sizeBytes: 4_200_000,
  durationMs: 3100,
  encrypted: false,
  createdAt: at("2026-12-26T03:00:00Z"),
};

function initialState() {
  return {
    servers: clone(fixtureServers),
    app: clone(fixtureApp) as GitApp | null,
    states: new Set<string>(),
    links: new Map<string, RepositoryLink>([[fixtureLink.resourceId, clone(fixtureLink)]]),
    triggers: clone(fixtureTriggers),
    policy: clone(fixturePolicy),
    previews: clone(fixturePreviews),
    users: clone(fixtureUsers),
    invitations: clone(fixtureInvitations),
    tokens: clone(fixtureTokens),
    settings: clone(fixtureSettings),
    deployments: 0,
    restarts: [] as string[],
    seed: undefined as SeedPolicy | undefined,
  };
}
let state = initialState();
export function resetOps(): void {
  state = initialState();
}

const ACCEPTED = { status: "accepted" as const };
const fail = (code: "NOT_FOUND" | "SERVER_NOT_FOUND" | "RESOURCE_NOT_FOUND", message = "Not found") => {
  throw new AcornError(code, message);
};
const resourceById = (resourceId: string): Resource =>
  resources.find(item => item.id === resourceId) ?? fail("RESOURCE_NOT_FOUND");
const userById = (userId: string): User => state.users.find(item => item.id === userId) ?? fail("NOT_FOUND");
const appOrFail = (): GitApp =>
  state.app ??
  (() => {
    throw new AcornError("GIT_APP_NOT_CONFIGURED", "No GitHub App");
  })();

/** A 12 character join token is enough for the browser tests; never a real credential. */
const joinOf = (server: Server) => {
  const joinToken = `e2e-join-${server.slug}-${state.servers.length}-${"x".repeat(40)}`;
  return {
    joinToken,
    joinCommand: `ACORN_JOIN_TOKEN=${joinToken} ACORN_CONTROL_PLANE_URL=https://acorn.example.com docker compose -f deploy/agent/compose.yaml up -d`,
    expiresAt: new Date(Date.now() + 3_600_000),
  };
};

/** A shell that echoes what it is sent, prints a prompt, and exits on `exit`. */
async function openEchoTerminal(): Promise<TerminalChannel> {
  const encoder = new TextEncoder();
  const chunks: Uint8Array[] = [];
  let wake: (() => void) | undefined;
  let ended = false;
  let line = "";
  const { promise: exited, resolve } = Promise.withResolvers<{ exitCode?: number }>();
  const push = (text: string) => {
    chunks.push(encoder.encode(text));
    wake?.();
  };
  const end = (exitCode?: number) => {
    ended = true;
    wake?.();
    resolve(exitCode === undefined ? {} : { exitCode });
  };
  push("e2e shell\r\n$ ");
  return {
    output: {
      async *[Symbol.asyncIterator]() {
        for (;;) {
          const next = chunks.shift();
          if (next) yield next;
          else if (ended) return;
          // oxlint-disable-next-line no-await-in-loop -- waits for the next chunk
          else await new Promise<void>(done => (wake = done));
        }
      },
    },
    exited,
    async write(data) {
      for (const char of new TextDecoder().decode(data)) {
        if (char === "\r") {
          push("\r\n");
          if (line.trim() === "exit") return end(0);
          if (line.startsWith("echo ")) push(`${line.slice(5)}\r\n`);
          line = "";
          push("$ ");
        } else if (char >= " ") {
          // Control characters (Escape...) are not echoed, as a shell's line editor would not.
          line += char;
          push(char);
        }
      }
    },
    async resize() {},
    async close() {
      end();
    },
  };
}

const find = {
  resource: async (resourceId: string) => resourceById(resourceId),
  lineage: async (resource: Resource) => {
    const environment = environments.find(item => item.id === resource.environmentId) ?? fail("NOT_FOUND");
    return { resource, environment, project };
  },
  runtimeRef: async (resource: Resource) => ({
    instanceId: fixtureSettings.instanceId,
    projectId: project.id,
    environmentId: resource.environmentId,
    resourceId: resource.id,
  }),
} as unknown as Lookups;
const echoAgent = { openTerminal: async () => openEchoTerminal() };
const terminal = createTerminalService(
  {
    agents: { forServer: () => echoAgent as never, forEnvironment: async () => echoAgent as never },
    log: () => undefined,
  },
  find
);

/** The services of the operations views, merged over the read fakes of api.ts. */
export function opsControlPlane(apiOrigin: string) {
  return {
    backups: {
      destinations: async () => ({ items: [fixtureDestination] }),
      policies: async (resourceId: string) => ({
        items: resourceId === ids.database ? [fixtureBackupPolicy] : [],
      }),
      runs: async (policyId: string) => ({ items: policyId === ids.backupPolicy ? [fixtureBackupRun] : [] }),
      async seedPolicy(projectId: string) {
        if (projectId !== ids.project || !state.seed)
          throw new AcornError("NOT_FOUND", "The preview policy has no seed");
        return state.seed;
      },
      async putSeedPolicy(_principal: unknown, projectId: string, input: PutSeedPolicy) {
        const now = new Date();
        state.seed = {
          projectId,
          resourceSlug: input.resourceSlug,
          source: input.source,
          enabled: input.enabled ?? true,
          createdAt: state.seed?.createdAt ?? now,
          updatedAt: now,
        };
        return state.seed;
      },
      async removeSeedPolicy() {
        state.seed = undefined;
        return ACCEPTED;
      },
    },
    catalog: {
      instance: async () => state.settings,
      async updateInstance(input: UpdateInstanceSettings) {
        const { auth, ...rest } = input;
        state.settings = {
          ...state.settings,
          ...rest,
          ...(auth ? { auth: { ...state.settings.auth!, ...auth } } : {}),
          updatedAt: new Date(),
        };
        return state.settings;
      },
    },
    deployments: {
      async create(resourceId: string) {
        const resource = resourceById(resourceId);
        state.deployments += 1;
        const now = new Date();
        return {
          id: Bun.randomUUIDv7(),
          resourceId: resource.id,
          revision: 40 + state.deployments,
          status: "queued" as const,
          trigger: "manual" as const,
          triggeredBy: "admin",
          sourceRef: { kind: "image" as const, image: "traefik/whoami:v1.10" },
          queuedAt: now,
        };
      },
      async restart(resourceId: string) {
        resourceById(resourceId);
        state.restarts.push(resourceId);
        return ACCEPTED;
      },
    },
    servers: {
      list: async () => ({ items: state.servers }),
      get: async (serverId: string) => state.servers.find(item => item.id === serverId) ?? fail("SERVER_NOT_FOUND"),
      async create(input: CreateServer) {
        if (state.servers.some(server => server.slug === input.slug))
          throw new AcornError("SLUG_TAKEN", `The server slug "${input.slug}" is already used`);
        const now = new Date();
        const server: Server = {
          id: Bun.randomUUIDv7(),
          slug: input.slug,
          name: input.name,
          kind: "remote",
          status: "pending",
          ...(input.baseDomain ? { baseDomain: input.baseDomain } : {}),
          createdAt: now,
          updatedAt: now,
        };
        state.servers.push(server);
        // The agent "joins" a moment later, so the page shows the live status change.
        setTimeout(() => {
          Object.assign(server, {
            status: "online",
            endpoint: `https://${input.slug}.example.com:7443`,
            agentVersion: "0.4.0",
            dockerVersion: "29.1.0",
            lastSeenAt: new Date(),
          });
        }, 2500);
        return { server, ...joinOf(server) };
      },
      async update(serverId: string, input: UpdateServer) {
        const server = state.servers.find(item => item.id === serverId) ?? fail("SERVER_NOT_FOUND");
        if (input.name !== undefined) server.name = input.name;
        if (input.baseDomain === null) delete server.baseDomain;
        else if (input.baseDomain !== undefined) server.baseDomain = input.baseDomain;
        return server;
      },
      async remove(serverId: string) {
        if (environments.some(environment => environment.serverId === serverId))
          throw new AcornError("SERVER_IN_USE", "The server still hosts environments");
        state.servers = state.servers.filter(item => item.id !== serverId);
        return ACCEPTED;
      },
      async rotateJoinToken(serverId: string) {
        const server = state.servers.find(item => item.id === serverId) ?? fail("SERVER_NOT_FOUND");
        return joinOf(server);
      },
      environments: async (serverId: string) => ({
        items: environments.filter(environment => (environment.serverId ?? LOCAL_SERVER_ID) === serverId),
      }),
    },
    git: {
      app: async () => appOrFail(),
      async installations() {
        appOrFail();
        return { items: installations };
      },
      // Lot J7: no installation is allowed per project in these fakes.
      projectInstallations: async () => ({ items: [] }),
      async createAppManifest(input: { organization?: string; name?: string }) {
        const stateId = crypto.randomUUID();
        state.states.add(stateId);
        const name = input.name ?? "NTAcorn example.com";
        return {
          url: `${apiOrigin}/__e2e/github/settings/apps/new?state=${stateId}`,
          manifest: {
            name,
            url: "https://acorn.example.com",
            hook_attributes: { url: "https://acorn.example.com/api/v1/webhooks/github" },
            redirect_url: "https://acorn.example.com/api/v1/git/github/app/callback",
            public: false,
            default_permissions: { contents: "read" as const },
            default_events: ["push"],
          },
          state: stateId,
          expiresAt: new Date(Date.now() + 3_600_000),
        };
      },
      async completeAppManifest(query: { code: string; state: string }) {
        if (!state.states.delete(query.state))
          throw new AcornError("UNAUTHORIZED", "The manifest state is unknown, expired or already used");
        state.app = { ...clone(fixtureApp), slug: "ntacorn-e2e", htmlUrl: "https://github.com/apps/ntacorn-e2e" };
        return state.app;
      },
      async removeApp() {
        appOrFail();
        state.app = null;
        state.links.clear();
        return ACCEPTED;
      },
      async repositoryLink(resourceId: string) {
        resourceById(resourceId);
        return state.links.get(resourceId) ?? fail("NOT_FOUND", "The resource has no linked repository");
      },
      async linkRepository(resourceId: string, input: PutRepositoryLink) {
        resourceById(resourceId);
        const repository = installations
          .flatMap(installation => installation.repositories.map(item => ({ installation, item })))
          .find(({ item }) => item.owner === input.owner && item.repo === input.repo);
        if (!repository) throw new AcornError("REPOSITORY_NOT_ACCESSIBLE", "The App cannot reach this repository");
        const now = new Date();
        const link: RepositoryLink = {
          id: state.links.get(resourceId)?.id ?? Bun.randomUUIDv7(),
          resourceId,
          installationId: repository.installation.installationId,
          owner: input.owner,
          repo: input.repo,
          repoId: repository.item.repoId,
          defaultBranch: repository.item.defaultBranch ?? "main",
          ...(input.path ? { path: input.path } : {}),
          createdAt: now,
          updatedAt: now,
        };
        state.links.set(resourceId, link);
        return link;
      },
      async unlinkRepository(resourceId: string) {
        if (!state.links.delete(resourceId)) fail("NOT_FOUND", "The resource has no linked repository");
        return ACCEPTED;
      },
      async triggers(resourceId: string) {
        resourceById(resourceId);
        return { items: state.triggers.filter(item => item.resourceId === resourceId) };
      },
      async createTrigger(resourceId: string, input: CreateDeployTrigger) {
        const resource = resourceById(resourceId);
        if (input.pattern.includes(" ")) throw new AcornError("TRIGGER_PATTERN_INVALID", "A pattern has no space");
        const now = new Date();
        const trigger: DeployTrigger = {
          id: Bun.randomUUIDv7(),
          resourceId,
          kind: input.kind,
          pattern: input.pattern,
          environmentId: resource.environmentId,
          requireCiPass: input.requireCiPass ?? true,
          enabled: input.enabled ?? true,
          createdAt: now,
          updatedAt: now,
        };
        state.triggers.push(trigger);
        return trigger;
      },
      async updateTrigger(triggerId: string, input: UpdateDeployTrigger) {
        const trigger = state.triggers.find(item => item.id === triggerId) ?? fail("NOT_FOUND");
        Object.assign(trigger, input, { updatedAt: new Date() });
        return trigger;
      },
      async removeTrigger(triggerId: string) {
        const before = state.triggers.length;
        state.triggers = state.triggers.filter(item => item.id !== triggerId);
        if (state.triggers.length === before) fail("NOT_FOUND");
        return ACCEPTED;
      },
      async previewPolicy(projectId: string) {
        if (projectId !== project.id) throw new AcornError("PROJECT_NOT_FOUND", "Project not found");
        return state.policy;
      },
      async putPreviewPolicy(projectId: string, input: PutPreviewPolicy) {
        if (projectId !== project.id) throw new AcornError("PROJECT_NOT_FOUND", "Project not found");
        if (input.basicAuth && !input.basicAuth.password && input.basicAuth.user !== state.policy.basicAuth?.user)
          throw new AcornError("VALIDATION_ERROR", "A new basic auth user needs a password");
        const next: PreviewPolicy = {
          projectId,
          enabled: input.enabled,
          ...(input.templateEnvironmentId ? { templateEnvironmentId: input.templateEnvironmentId } : {}),
          ttl: input.ttl ?? "168h",
          ...(input.basicAuth ? { basicAuth: { user: input.basicAuth.user } } : {}),
          requireCiPass: input.requireCiPass ?? true,
          maxConcurrent: input.maxConcurrent ?? 10,
          updatedAt: new Date(),
        };
        state.policy = next;
        return next;
      },
      previews: async (projectId: string) => ({ items: state.previews.filter(item => item.projectId === projectId) }),
      async approvePreview(_projectId: string, pr: number, headSha: string) {
        const preview = state.previews.find(item => item.pullRequest === pr) ?? fail("NOT_FOUND");
        if (preview.headSha !== headSha) throw new AcornError("CONFIG_CONFLICT", "The pull request moved on");
        Object.assign(preview, { state: "waiting_ci" } satisfies Partial<Preview>);
        return preview;
      },
      async destroyPreview(_projectId: string, pr: number) {
        const preview = state.previews.find(item => item.pullRequest === pr) ?? fail("NOT_FOUND");
        Object.assign(preview, { state: "deleting" } satisfies Partial<Preview>);
        return ACCEPTED;
      },
    },
    auth: {
      me: async (principal: unknown) => ({
        principal,
        user: state.users[0],
        organization: {
          id: DEFAULT_ORGANIZATION_ID,
          slug: "default",
          name: "Default",
          createdAt: at("2026-12-20T09:00:00Z"),
          updatedAt: at("2026-12-20T09:00:00Z"),
        },
      }),
      config: async () => ({
        emailPassword: true,
        passkeys: true,
        registrationEnabled: state.settings.auth?.registrationEnabled ?? false,
        requireTwoFactorForAdmins: state.settings.auth?.requireTwoFactorForAdmins ?? false,
        bootstrapRequired: false,
        providers: [
          { id: "github", kind: "github" as const, name: "GitHub" },
          { id: "ntauth", kind: "oidc" as const, name: "NTAuth" },
        ],
      }),
      users: async () => ({ items: state.users }),
      user: async (_principal: unknown, userId: string) => userById(userId),
      async updateUser(_principal: unknown, userId: string, input: { role: User["role"] }) {
        const user = userById(userId);
        if (user.role === "owner" && input.role !== "owner" && state.users.filter(u => u.role === "owner").length === 1)
          throw new AcornError("CONFIG_CONFLICT", "The last owner cannot be demoted");
        user.role = input.role;
        return user;
      },
      async removeUser(_principal: unknown, userId: string) {
        userById(userId);
        state.users = state.users.filter(item => item.id !== userId);
        return ACCEPTED;
      },
      async projectRoles(_principal: unknown, userId: string) {
        const user = userById(userId);
        return {
          items: user.projectRoles.map((role: PrincipalProjectRole) => ({
            ...role,
            userId,
            createdAt: user.createdAt,
            updatedAt: user.updatedAt,
          })),
        };
      },
      async putProjectRoles(principal: unknown, userId: string, input: PutProjectRoles) {
        userById(userId).projectRoles = clone(input.items);
        return this.projectRoles(principal, userId);
      },
      invitations: async () => ({ items: state.invitations }),
      async invite(_principal: unknown, input: CreateInvitation) {
        const now = new Date();
        const invitation: Invitation = {
          id: Bun.randomUUIDv7(),
          email: input.email,
          orgId: DEFAULT_ORGANIZATION_ID,
          role: input.role,
          projectRoles: input.projectRoles ?? [],
          invitedBy: opsIds.owner,
          expiresAt: new Date(now.getTime() + 7 * 86_400_000),
          createdAt: now,
        };
        state.invitations = [...state.invitations.filter(item => item.email !== input.email), invitation];
        return { invitation, acceptUrl: `https://acorn.example.com/auth/invitation#token=${"i".repeat(43)}` };
      },
      async revokeInvitation(_principal: unknown, invitationId: string) {
        state.invitations = state.invitations.filter(item => item.id !== invitationId);
        return ACCEPTED;
      },
      tokens: async () => ({ items: state.tokens }),
      async createToken(_principal: unknown, input: CreateApiToken) {
        const secret = `acorn_pat_${"S".repeat(43)}`;
        const token: ApiToken = {
          id: Bun.randomUUIDv7(),
          userId: opsIds.owner,
          name: input.name,
          prefix: `acorn_pat_${"S".repeat(8)}`,
          scopes: input.scopes,
          ...(input.expiresAt ? { expiresAt: input.expiresAt } : {}),
          createdAt: new Date(),
        };
        state.tokens.push(token);
        return { token, secret };
      },
      async revokeToken(_principal: unknown, tokenId: string) {
        state.tokens = state.tokens.filter(item => item.id !== tokenId);
        return ACCEPTED;
      },
    },
    audit: {
      async list(_principal: unknown, query: { limit?: number; before?: string; action?: string; outcome?: string }) {
        const limit = query.limit ?? 100;
        const matching = fixtureAudit.filter(
          event =>
            (!query.action || event.action === query.action) && (!query.outcome || event.outcome === query.outcome)
        );
        const start = query.before ? matching.findIndex(event => event.id === query.before) + 1 : 0;
        const items = matching.slice(start, start + limit);
        const last = items.at(-1);
        return { items, ...(start + limit < matching.length && last ? { nextCursor: last.id } : {}) };
      },
    },
    terminal,
  };
}

/** Reads of the ops state the tests check (deploys and restarts the palette ran). */
export const opsState = () => ({ deployments: state.deployments, restarts: [...state.restarts] });
