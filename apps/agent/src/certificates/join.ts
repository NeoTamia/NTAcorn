import {
  AGENT_CA_PATH,
  AGENT_JOIN_PATH,
  AcornError,
  AgentCaSchema,
  JoinResponseSchema,
  agentSubject,
  controlPlaneSubject,
  parseWith,
  type JoinRequest,
  type JoinResponse,
} from "@neotamia/ntacorn-contracts";
import {
  certificateFingerprint,
  certificateMatchesKey,
  createCsr,
  endpointSan,
  inspectCertificate,
  isIssuedBy,
} from "@neotamia/ntacorn-transport-mtls";
import { errorFields, silentLog, type Logger } from "../logger";
import type { AgentIdentity, IdentityStore } from "./identity";

// Join of a node (spec M2 4.3). On the first start the agent makes its key and CSR, then calls
// AGENT_JOIN_PATH on the control plane with the one-time join token (I22). The answer (certificate,
// instance CA, expected control plane subject) is saved in the state directory; later starts reuse
// it and need no token. The token, the key and the response body never reach a log line.

export interface JoinOptions {
  store: IdentityStore;
  /** ACORN_CONTROL_PLANE_URL. */
  controlPlaneUrl: string | undefined;
  /** ACORN_ALLOW_HTTP_CONTROL_PLANE=true: development only, joins over plain HTTP outside loopback. */
  allowHttpControlPlane?: boolean | undefined;
  /**
   * ACORN_CA_FINGERPRINT (NTA-112), lowercase hex: the CA the control plane must have. Checked on
   * AGENT_CA_PATH before the token and the CSR leave, and again on the join answer.
   */
  caFingerprint?: string | undefined;
  /** ACORN_JOIN_TOKEN_FILE or ACORN_JOIN_TOKEN. */
  joinToken: string | undefined;
  /** ACORN_AGENT_ENDPOINT. */
  endpoint: string;
  agentVersion: string;
  fetch?: typeof fetch | undefined;
  /** Attempts on a network failure or a 5xx answer. Default 10. */
  attempts?: number | undefined;
  /** First delay between attempts, doubled each time up to 30 s. Default 1 s. */
  retryDelayMs?: number | undefined;
  log?: Logger | undefined;
}

const JOIN_TIMEOUT_MS = 30_000;
const MAX_RETRY_DELAY_MS = 30_000;
/** Longest CN of the transport (X.520 limit, checked by createCsr). */
const MAX_SUBJECT_LENGTH = 64;

/** A failed attempt; `retry` when the control plane may answer later. */
class JoinFailure extends Error {
  constructor(
    readonly error: Error,
    readonly retry: boolean
  ) {
    super(error.message);
  }
}

/** `localhost`, 127.0.0.0/8 and ::1: plain HTTP never leaves the host there. */
function isLoopback(hostname: string): boolean {
  const host = hostname.replace(/^\[|\]$/g, "").toLowerCase();
  return host === "localhost" || host === "::1" || /^127(?:\.\d{1,3}){3}$/.test(host);
}

/**
 * The join answer brings the CA the agent trusts from then on, and the token travels in it: over
 * plain HTTP, whoever answers first becomes the control plane, or takes the node's place with the
 * sniffed token. Only loopback, or the explicit development flag, may join that way.
 */
function ensureSecureJoin(controlPlaneUrl: string, allowHttp: boolean): void {
  const url = new URL(controlPlaneUrl);
  if (url.protocol === "https:" || allowHttp || isLoopback(url.hostname)) return;
  throw new AcornError(
    "VALIDATION_ERROR",
    "ACORN_CONTROL_PLANE_URL must be an https URL for the first join (plain HTTP only on localhost, " +
      "or with ACORN_ALLOW_HTTP_CONTROL_PLANE=true in development)"
  );
}

/** The CA of the control plane does not have the fingerprint of the join command. */
const otherCa = () =>
  new JoinFailure(
    new AcornError(
      "AGENT_REJECTED",
      "The control plane's CA does not match ACORN_CA_FINGERPRINT: check the URL and the join command"
    ),
    false
  );

/** True when the PEM is a certificate with this SHA-256. */
function hasFingerprint(caPem: string, fingerprint: string): boolean {
  try {
    return certificateFingerprint(caPem) === fingerprint;
  } catch {
    return false;
  }
}

/**
 * NTA-112: the instance CA is read first, without any secret, and compared with the fingerprint of
 * the join command; a control plane that answers with another CA, or none, never sees the token.
 */
async function checkControlPlaneCa(fetcher: typeof fetch, url: string, fingerprint: string): Promise<void> {
  let response: Response;
  try {
    response = await fetcher(url, {
      headers: { accept: "application/json" },
      redirect: "error",
      signal: AbortSignal.timeout(JOIN_TIMEOUT_MS),
    });
  } catch {
    throw new JoinFailure(new AcornError("AGENT_UNREACHABLE", "The control plane could not be reached"), true);
  }
  if (response.status >= 500)
    throw new JoinFailure(
      new AcornError("AGENT_REJECTED", `The control plane refused the CA request (HTTP ${response.status})`),
      true
    );
  const parsed = response.ok ? parseWith(AgentCaSchema, undefined, await response.json().catch(() => null)) : undefined;
  if (!parsed?.ok || !hasFingerprint(parsed.value.caCertificatePem, fingerprint)) throw otherCa();
}

async function attemptJoin(
  fetcher: typeof fetch,
  urls: { join: string; ca: string },
  request: JoinRequest,
  caFingerprint: string | undefined
): Promise<JoinResponse> {
  if (caFingerprint !== undefined) await checkControlPlaneCa(fetcher, urls.ca, caFingerprint);
  const url = urls.join;
  let response: Response;
  try {
    response = await fetcher(url, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json" },
      body: JSON.stringify(request),
      // A redirect would carry the token elsewhere, to plain HTTP too.
      redirect: "error",
      signal: AbortSignal.timeout(JOIN_TIMEOUT_MS),
    });
  } catch {
    throw new JoinFailure(new AcornError("AGENT_UNREACHABLE", "The control plane could not be reached"), true);
  }
  if (response.status === 401)
    throw new JoinFailure(
      new AcornError("JOIN_TOKEN_INVALID", "The control plane refused the join token: it is unknown, used or expired"),
      false
    );
  if (!response.ok)
    throw new JoinFailure(
      new AcornError("AGENT_REJECTED", `The control plane refused the join (HTTP ${response.status})`, {
        status: response.status,
      }),
      response.status >= 500
    );
  const parsed = parseWith(JoinResponseSchema, undefined, await response.json().catch(() => null));
  if (!parsed.ok) throw new JoinFailure(new AcornError("AGENT_REJECTED", "The join answer is not valid"), false);
  // The answer brings the CA the agent trusts from then on: the same one as checked above.
  if (caFingerprint !== undefined && !hasFingerprint(parsed.value.caCertificatePem, caFingerprint)) throw otherCa();
  return parsed.value;
}

/** Checks what the control plane sent before the agent trusts it. */
function checkJoinResponse(response: JoinResponse, keyPem: string): void {
  if (!certificateMatchesKey(response.certificatePem, keyPem))
    throw new AcornError("AGENT_REJECTED", "The join certificate does not match the agent key");
  if (!isIssuedBy(response.certificatePem, response.caCertificatePem))
    throw new AcornError("AGENT_REJECTED", "The join certificate was not issued by the instance CA");
  if (response.controlPlaneSubject !== controlPlaneSubject(response.instanceId))
    throw new AcornError("AGENT_REJECTED", "The join answer names an unexpected control plane subject");
}

/** The saved identity, or a new one from a join with the token. */
export async function ensureIdentity(options: JoinOptions): Promise<AgentIdentity> {
  const log = options.log ?? silentLog;
  const saved = await options.store.load();
  if (saved) {
    if (saved.state.endpoint !== options.endpoint)
      log("warn", "agent.endpoint_changed", { reason: "the saved certificate keeps the endpoint of the join" });
    log("info", "agent.identity_loaded", { serverId: saved.state.serverId, instanceId: saved.state.instanceId });
    return saved;
  }
  if (!options.joinToken)
    throw new Error("ACORN_JOIN_TOKEN_FILE or ACORN_JOIN_TOKEN is required on the first start of the agent");
  if (!options.controlPlaneUrl) throw new Error("ACORN_CONTROL_PLANE_URL is required on the first start of the agent");
  ensureSecureJoin(options.controlPlaneUrl, options.allowHttpControlPlane ?? false);
  if (options.caFingerprint === undefined)
    log("warn", "agent.ca_not_pinned", { reason: "ACORN_CA_FINGERPRINT is unset: the join trusts the CA it receives" });

  const host = endpointSan(options.endpoint);
  // The agent does not know its server slug before the join: the CA sets the CN `agent:<slug>`
  // when it signs (CertificateAuthority.signCsr), this CN only names the request.
  const named = agentSubject(host);
  const subject = named.length <= MAX_SUBJECT_LENGTH && !named.endsWith(":") ? named : agentSubject("joining");
  const { csrPem, keyPem } = await createCsr({ subject, sans: [host] });
  const urls = {
    join: new URL(AGENT_JOIN_PATH, options.controlPlaneUrl).href,
    ca: new URL(AGENT_CA_PATH, options.controlPlaneUrl).href,
  };
  const request: JoinRequest = {
    token: options.joinToken,
    csrPem,
    endpoint: options.endpoint,
    agentVersion: options.agentVersion,
  };
  const attempts = Math.max(1, options.attempts ?? 10);
  let delay = options.retryDelayMs ?? 1000;
  let response: JoinResponse | undefined;
  for (let attempt = 1; response === undefined; attempt++) {
    try {
      // oxlint-disable-next-line no-await-in-loop -- attempts are sequential, with a backoff
      response = await attemptJoin(options.fetch ?? fetch, urls, request, options.caFingerprint);
    } catch (error) {
      const failure = error instanceof JoinFailure ? error : new JoinFailure(error as Error, false);
      log(failure.retry && attempt < attempts ? "warn" : "error", "agent.join_failed", {
        count: attempt,
        ...errorFields(failure.error),
      });
      if (!failure.retry || attempt >= attempts) throw failure.error;
      // oxlint-disable-next-line no-await-in-loop -- backoff between two attempts
      await Bun.sleep(delay);
      delay = Math.min(delay * 2, MAX_RETRY_DELAY_MS);
    }
  }
  checkJoinResponse(response, keyPem);

  const identity: AgentIdentity = {
    state: {
      serverId: response.serverId,
      instanceId: response.instanceId,
      controlPlaneSubject: response.controlPlaneSubject,
      endpoint: options.endpoint,
      joinedAt: new Date().toISOString(),
    },
    keyPem,
    certificatePem: response.certificatePem,
    caPem: response.caCertificatePem,
  };
  await options.store.save(identity);
  const info = inspectCertificate(response.certificatePem);
  log("info", "agent.joined", {
    serverId: response.serverId,
    instanceId: response.instanceId,
    fingerprint: info.fingerprint,
    notAfter: info.notAfter.toISOString(),
  });
  return identity;
}
