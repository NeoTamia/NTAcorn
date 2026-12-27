import { Type, type Static, type StaticDecode } from "typebox";
import { DateTimeSchema, HostnameSchema, IdSchema, SlugSchema } from "./common";

// Servers of M2 (spec M2 2.1, 2.2): the Docker nodes an instance deploys to. The `local` server is
// created by the migration and served by the in-process LocalAgent; `remote` servers run acorn-agent
// and join with a one-time token (I22).

const strict = { additionalProperties: false } as const;
const Name = Type.String({ minLength: 1, maxLength: 100 });

/**
 * Fixed id of the `local` server, inserted by the migration that adds servers. Every environment
 * created before M2 belongs to it, and objects without a server label are its own (spec M2 3.5).
 */
export const LOCAL_SERVER_ID = "01a2ae56-71d6-7262-ac36-64251b819ed8";
export const LOCAL_SERVER_SLUG = "local";

export const ServerKindSchema = Type.Enum(["local", "remote"]);
export type ServerKind = Static<typeof ServerKindSchema>;

export const SERVER_STATUSES = ["pending", "online", "offline", "removing"] as const;
export const ServerStatusSchema = Type.Enum(SERVER_STATUSES);
export type ServerStatus = Static<typeof ServerStatusSchema>;

/**
 * Lifecycle of a server (spec M2 2.2). `pending` until the agent joins and answers a first health
 * check; `online` and `offline` follow the heartbeat; `removing` ends with the row being deleted
 * once no environment uses the server. The local server never leaves `online`.
 */
export const SERVER_TRANSITIONS: Readonly<Record<ServerStatus, readonly ServerStatus[]>> = {
  pending: ["online", "removing"],
  online: ["offline", "removing"],
  offline: ["online", "removing"],
  removing: [],
};

export function canTransitionServer(from: ServerStatus, to: ServerStatus): boolean {
  return SERVER_TRANSITIONS[from].includes(to);
}

/** Public URL of an agent, `https://host:port`, declared when it joins. */
export const ServerEndpointSchema = Type.String({ pattern: "^https://[^/?#\\s]+(:[0-9]{1,5})?/?$", maxLength: 2048 });
/**
 * Host (DNS name or IP address, IPv6 with or without brackets, no port) the agent of a server must declare in
 * its endpoint when it joins (security review L5): the join token alone no longer chooses where the
 * heartbeat connects. Compared case-insensitively.
 */
export const EndpointHostSchema = Type.String({ pattern: "^(\\[[0-9A-Fa-f:.]+\\]|[A-Za-z0-9.:-]+)$", maxLength: 253 });
/** SHA-256 of the DER certificate, lowercase hex without separators. */
export const CertificateFingerprintSchema = Type.String({ pattern: "^[0-9a-f]{64}$" });
/** Join token in clear, returned once at creation or rotation; only its SHA-256 is stored (I22). */
export const JoinTokenSchema = Type.String({ minLength: 32, maxLength: 256 });

// Defaults of spec M2 2.2, 4.3 and M2-C, shared by the API, the agent and the transport.
/** Heartbeat period of the control plane (ACORN_AGENT_HEARTBEAT_MS). */
export const DEFAULT_HEARTBEAT_MS = 15_000;
/** Consecutive missed heartbeats that turn a server offline. */
export const MISSED_HEARTBEATS_OFFLINE = 3;
/** Lifetime of a join token. */
export const JOIN_TOKEN_TTL_MS = 3_600_000;
/** How long the worker tries to reattach to an unreachable agent (ACORN_AGENT_REATTACH_TIMEOUT). */
export const DEFAULT_AGENT_REATTACH_TIMEOUT_MS = 120_000;
export const CA_CERTIFICATE_DAYS = 3_650;
export const LEAF_CERTIFICATE_DAYS = 90;
/** Agent certificates are renewed once they expire within this many days. */
export const CERTIFICATE_RENEW_BEFORE_DAYS = 30;

/** Subject (CN) of the control plane client certificate, the only client an agent accepts (I23). */
export const controlPlaneSubject = (instanceId: string): string => `control-plane:${instanceId}`;
/** Subject (CN) of an agent server certificate. */
export const agentSubject = (serverSlug: string): string => `agent:${serverSlug}`;

/** A server as the API returns it. Timestamps are listed in API_TIMESTAMP_KEYS. */
export const ServerSchema = Type.Object(
  {
    id: IdSchema,
    slug: SlugSchema,
    name: Name,
    kind: ServerKindSchema,
    status: ServerStatusSchema,
    endpoint: Type.Optional(ServerEndpointSchema),
    /** The host the agent's endpoint must have at the join (L5). Absent: any host is accepted. */
    expectedEndpointHost: Type.Optional(EndpointHostSchema),
    /** Overrides the instance base domain for the platform hostnames of this server (M2-F). */
    baseDomain: Type.Optional(HostnameSchema),
    certificateFingerprint: Type.Optional(CertificateFingerprintSchema),
    certificateExpiresAt: Type.Optional(DateTimeSchema),
    agentVersion: Type.Optional(Type.String({ maxLength: 100 })),
    dockerVersion: Type.Optional(Type.String({ maxLength: 100 })),
    lastSeenAt: Type.Optional(DateTimeSchema),
    createdAt: DateTimeSchema,
    updatedAt: DateTimeSchema,
  },
  strict
);
export type Server = StaticDecode<typeof ServerSchema>;

export const ServerListSchema = Type.Object({ items: Type.Array(ServerSchema) }, strict);
export type ServerList = StaticDecode<typeof ServerListSchema>;

export const ServerParamsSchema = Type.Object({ serverId: IdSchema }, strict);

/**
 * POST /servers: creates a `pending` remote server and its first join token. `expectedEndpointHost`
 * (optional, L5) is the host the agent's endpoint must have when it joins.
 */
export const CreateServerSchema = Type.Object(
  {
    slug: SlugSchema,
    name: Name,
    baseDomain: Type.Optional(HostnameSchema),
    expectedEndpointHost: Type.Optional(EndpointHostSchema),
  },
  strict
);
export type CreateServer = Static<typeof CreateServerSchema>;

/**
 * PATCH /servers/:serverId. A null baseDomain falls back to the instance base domain; a null
 * expectedEndpointHost accepts any host at the next join.
 */
export const UpdateServerSchema = Type.Object(
  {
    name: Type.Optional(Name),
    baseDomain: Type.Optional(Type.Union([HostnameSchema, Type.Null()])),
    expectedEndpointHost: Type.Optional(Type.Union([EndpointHostSchema, Type.Null()])),
  },
  { ...strict, minProperties: 1 }
);
export type UpdateServer = Static<typeof UpdateServerSchema>;

/** POST /servers/:serverId/join-token: a fresh token, the previous unused ones being revoked. */
export const RotateJoinTokenResultSchema = Type.Object(
  {
    joinToken: JoinTokenSchema,
    /** Ready-to-copy environment of deploy/agent/compose.yaml (ACORN_JOIN_TOKEN, URLs). */
    joinCommand: Type.String(),
    expiresAt: DateTimeSchema,
  },
  strict
);
export type RotateJoinTokenResult = StaticDecode<typeof RotateJoinTokenResultSchema>;

/** The join token and command are only ever returned here and by a rotation. */
export const CreateServerResultSchema = Type.Object(
  { server: ServerSchema, ...RotateJoinTokenResultSchema.properties },
  strict
);
export type CreateServerResult = StaticDecode<typeof CreateServerResultSchema>;

/** A stored join token (never sent over the API: only its hash is kept). */
export interface ServerJoinToken {
  id: string;
  serverId: string;
  /** SHA-256 of the token, hex. */
  tokenHash: string;
  expiresAt: Date;
  usedAt?: Date | undefined;
}
