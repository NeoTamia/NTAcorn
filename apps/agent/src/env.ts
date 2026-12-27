import { isIP } from "node:net";
import { DEFAULT_EDGE_CONTAINER, ServerEndpointSchema } from "@neotamia/ntacorn-contracts";
import { Value } from "typebox/value";

// Configuration of the agent (spec M2 4.4), read once at start and validated before listening.

export interface HostPort {
  hostname: string;
  port: number;
}

export interface AgentEnv {
  /**
   * ACORN_CONTROL_PLANE_URL: the API the agent joins. Needed on the first start only, in https
   * unless it is on loopback or `allowHttpControlPlane` is set.
   */
  controlPlaneUrl: string | undefined;
  /** Development only (ACORN_ALLOW_HTTP_CONTROL_PLANE=true): lets the first join use plain HTTP. */
  allowHttpControlPlane: boolean;
  /**
   * ACORN_CA_FINGERPRINT (NTA-112): SHA-256 of the instance CA, from the join command, lowercase hex
   * without colons. The first join refuses a control plane whose CA has another one.
   */
  caFingerprint: string | undefined;
  /**
   * ACORN_JOIN_TOKEN_FILE, else ACORN_JOIN_TOKEN: first start only; the saved state makes it
   * unnecessary afterwards.
   */
  joinToken: string | undefined;
  /** ACORN_AGENT_ENDPOINT: public https URL of this agent, declared at join. */
  endpoint: string;
  /** ACORN_AGENT_LISTEN: `host:port`, default 0.0.0.0:7443. */
  listen: HostPort;
  /** ACORN_AGENT_STATE_DIR: key, certificates and runtime state, default /var/lib/acorn. */
  stateDir: string;
  /** ACORN_DOCKER_SOCKET. Default /var/run/docker.sock. */
  dockerSocket: string | undefined;
  /** ACORN_EDGE_CONTAINER, default acorn-caddy. */
  edgeContainer: string;
  /** ACORN_EDGE_PROBE_ADDRESS: HTTPS listener of the edge the certificate probes reach. Default `<edge>:443`. */
  edgeProbe: HostPort;
  /** Test only (ACORN_GIT_ALLOW_FILE_URLS=true): lets the git fetcher clone file:// repositories. */
  allowFileGitUrls: boolean;
  /** ACORN_SECRETS_DIR (M5-A): tmpfs of the deployments' secret files. Default /run/acorn/secrets. */
  secretsDir: string | undefined;
}

export type EnvSource = Record<string, string | undefined>;

const DEFAULT_LISTEN = "0.0.0.0:7443";
const DEFAULT_STATE_DIR = "/var/lib/acorn";
const HTTPS_PORT = 443;

/** `host:port`, `[ipv6]:port`, or a bare host when `defaultPort` is given. Port 0 only with `anyPort`. */
export function parseHostPort(value: string, name: string, defaultPort?: number, anyPort = false): HostPort {
  const match = /^(?:\[([0-9a-fA-F:.]+)\]|([^:[\]\s]+))(?::(\d{1,5}))?$/.exec(value);
  const hostname = match?.[1] ?? match?.[2];
  const port = match?.[3] === undefined ? defaultPort : Number(match[3]);
  if (!hostname || port === undefined || !Number.isInteger(port) || port < (anyPort ? 0 : 1) || port > 65_535)
    throw new Error(`${name} must be host:port`);
  if (match?.[1] !== undefined && isIP(hostname) !== 6) throw new Error(`${name} has an invalid IPv6 address`);
  return { hostname, port };
}

/**
 * A secret from `<name>_FILE`, which wins over `<name>`. The file is read once, here, and trimmed;
 * an empty file gives no value. Errors name the variable, never the value.
 */
async function readSecret(source: EnvSource, name: string): Promise<string | undefined> {
  const file = source[`${name}_FILE`];
  if (!file) return source[name] || undefined;
  let text: string;
  try {
    text = await Bun.file(file).text();
  } catch {
    throw new Error(`${name}_FILE cannot be read`);
  }
  return text.trim() || undefined;
}

/** Reads and validates the agent configuration. Error messages never repeat a secret value. */
export async function loadAgentEnv(source: EnvSource = process.env): Promise<AgentEnv> {
  const endpoint = source.ACORN_AGENT_ENDPOINT;
  if (!endpoint || !Value.Check(ServerEndpointSchema, endpoint))
    throw new Error("ACORN_AGENT_ENDPOINT must be the agent's public https://host:port URL");

  const controlPlaneUrl = source.ACORN_CONTROL_PLANE_URL || undefined;
  if (controlPlaneUrl !== undefined) {
    const url = URL.parse(controlPlaneUrl);
    if (!url || !["http:", "https:"].includes(url.protocol) || url.search || url.hash)
      throw new Error("ACORN_CONTROL_PLANE_URL must be an http(s) URL without query");
  }

  const joinToken = await readSecret(source, "ACORN_JOIN_TOKEN");
  if (joinToken !== undefined && (joinToken.length < 32 || joinToken.length > 256))
    throw new Error("The join token (ACORN_JOIN_TOKEN or ACORN_JOIN_TOKEN_FILE) must hold 32 to 256 characters");

  const caFingerprint = source.ACORN_CA_FINGERPRINT?.replaceAll(":", "").toLowerCase() || undefined;
  if (caFingerprint !== undefined && !/^[0-9a-f]{64}$/.test(caFingerprint))
    throw new Error("ACORN_CA_FINGERPRINT must be the SHA-256 of the instance CA, 64 hex characters");

  const edgeContainer = source.ACORN_EDGE_CONTAINER || DEFAULT_EDGE_CONTAINER;
  // Port 0 picks a free port (tests).
  const listen = parseHostPort(source.ACORN_AGENT_LISTEN || DEFAULT_LISTEN, "ACORN_AGENT_LISTEN", undefined, true);
  const edgeProbe = parseHostPort(
    source.ACORN_EDGE_PROBE_ADDRESS || `${edgeContainer}:${HTTPS_PORT}`,
    "ACORN_EDGE_PROBE_ADDRESS",
    HTTPS_PORT
  );

  return {
    controlPlaneUrl,
    allowHttpControlPlane: source.ACORN_ALLOW_HTTP_CONTROL_PLANE === "true",
    caFingerprint,
    joinToken,
    endpoint,
    listen,
    stateDir: source.ACORN_AGENT_STATE_DIR || DEFAULT_STATE_DIR,
    dockerSocket: source.ACORN_DOCKER_SOCKET || undefined,
    edgeContainer,
    edgeProbe,
    allowFileGitUrls: source.ACORN_GIT_ALLOW_FILE_URLS === "true",
    secretsDir: source.ACORN_SECRETS_DIR || undefined,
  };
}
