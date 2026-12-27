import {
  AcornError,
  CERTIFICATE_RENEW_BEFORE_DAYS,
  LEAF_CERTIFICATE_DAYS,
  agentSubject,
  certificateStatusOf,
  resolveTlsStrategy,
  type CertificateAuthority,
  type CertificateProbeResult,
  type Domain,
  type Server,
  type TlsDefaults,
  type TlsStrategy,
} from "@neotamia/ntacorn-contracts";
import type { EventBus } from "@neotamia/ntacorn-core";
import type { ProbeTarget, Repositories } from "@neotamia/ntacorn-database";
import { endpointSan } from "@neotamia/ntacorn-transport-mtls";
import { errorFields, log as defaultLog, type Logger } from "../logger";
import type { ServerAgents } from "./registry";

// Certificates (NTA-84, M2-G, spec M2 4.3). The poller asks each online server's agent to probe the
// TLS certificate its edge serves for each routed host, stores the result in domain_attachments and
// publishes `certificate.status_changed` when the stored status changes. The renewal job signs a new
// server certificate for the agents whose certificate expires within 30 days, and pins it.
//
// The probes that follow an activation live in timers: when the poller starts (after a restart of
// the API), it plans again those still due for the resources activated within the window of
// `activationDelaysMs` whose hosts are still `pending` (NTA-106), from where they would have been.

/** CertificateProbeRequest accepts at most 200 hosts. */
const PROBE_BATCH = 200;
const DAY_MS = 86_400_000;

export interface CertificatePollerOptions {
  repositories: Pick<Repositories, "domains" | "servers" | "environments" | "projects" | "instance" | "deployments">;
  agents: Pick<ServerAgents, "agentOf">;
  bus?: EventBus | undefined;
  /** Default 5 min. */
  intervalMs?: number | undefined;
  /**
   * Probes of a resource after its activation, while one of its hosts stays pending: Caddy issues
   * the certificate on the first TLS handshakes. Default 5 s, 30 s and 2 min.
   */
  activationDelaysMs?: number[] | undefined;
  now?: (() => Date) | undefined;
  log?: Logger | undefined;
}

export interface CertificatePoller {
  /** Polls every interval, probes after each activation, and resumes the probes a restart dropped. */
  start(): void;
  stop(): Promise<void>;
  /** Probes every online server. */
  pollAll(): Promise<void>;
  /** Probes the routed hosts of one server (or of one resource on it). Returns how many stayed pending. */
  pollServer(server: Server, options?: { resourceId?: string | undefined }): Promise<number>;
  /**
   * Plans again the activation probes still due for the resources whose hosts are pending and whose
   * active deployment was activated within the activation window (NTA-106). `start` runs it; it
   * plans nothing on a stopped poller. Returns the ids of the resources it planned probes for.
   */
  resumeActivations(): Promise<string[]>;
}

export function createCertificatePoller(options: CertificatePollerOptions): CertificatePoller {
  const { repositories, agents, bus } = options;
  const log = options.log ?? defaultLog;
  const intervalMs = options.intervalMs ?? 5 * 60_000;
  const activationDelaysMs = options.activationDelaysMs ?? [5_000, 30_000, 120_000];
  const now = options.now ?? (() => new Date());
  const timers = new Set<ReturnType<typeof setTimeout>>();
  const tasks = new Set<Promise<unknown>>();
  let interval: ReturnType<typeof setInterval> | undefined;
  let unsubscribe: (() => void) | undefined;
  let stopped = true;

  const track = <T>(task: Promise<T>): Promise<T> => {
    tasks.add(task);
    void task.finally(() => tasks.delete(task)).catch(() => undefined);
    return task;
  };

  type Strategies = (target: ProbeTarget) => Promise<TlsStrategy>;

  /** Effective TLS strategy of the domains of one poll; the inherited defaults are read once per environment. */
  function strategies(): Strategies {
    const defaults = new Map<string, Promise<[TlsDefaults | undefined, TlsDefaults | undefined]>>();
    const instance = repositories.instance.get();
    return async target => {
      let levels = defaults.get(target.environmentId);
      if (!levels) {
        levels = Promise.all([
          repositories.environments.findById(target.environmentId).then(found => found?.defaults.tls),
          repositories.projects.findById(target.projectId).then(found => found?.defaults.tls),
        ]);
        defaults.set(target.environmentId, levels);
      }
      const [environment, project] = await levels;
      return resolveTlsStrategy(target.domain, environment, project, (await instance)?.defaults.tls);
    };
  }

  async function store(target: ProbeTarget, probe: CertificateProbeResult, strategyOf: Strategies): Promise<boolean> {
    const status = certificateStatusOf(probe);
    const before: Domain["certificate"] = target.domain.certificate;
    const updated = await repositories.domains.updateCertificate(target.domain.host, {
      status,
      issuer: probe.issuer,
      notAfter: probe.notAfter ? new Date(probe.notAfter) : undefined,
      // The agent's message is safe by contract; only a failure keeps it.
      error: probe.state === "failed" ? probe.message : undefined,
    });
    if (!updated || before.status === status) return false;
    await bus?.emit("certificate.status_changed", {
      projectId: target.projectId,
      environmentId: target.environmentId,
      resourceId: target.domain.resourceId,
      host: target.domain.host,
      origin: target.domain.origin,
      status,
      strategy: await strategyOf(target),
    });
    return true;
  }

  async function pollServer(server: Server, { resourceId }: { resourceId?: string | undefined } = {}): Promise<number> {
    if (server.status !== "online") return 0;
    const agent = agents.agentOf(server);
    if (!agent) return 0;
    const candidates = await repositories.domains.listProbeTargets(server.id, { resourceId });
    const strategyOf = strategies();
    const targets: ProbeTarget[] = [];
    // An inherited `off` serves no certificate: nothing to probe.
    for (const target of candidates) if ((await strategyOf(target)) !== "off") targets.push(target);
    if (targets.length === 0) return 0;
    const byHost = new Map(targets.map(target => [target.domain.host, target]));
    let changed = 0;
    let pending = 0;
    for (let start = 0; start < targets.length; start += PROBE_BATCH) {
      const hosts = targets.slice(start, start + PROBE_BATCH).map(target => target.domain.host);
      const results = await agent.probeCertificates(hosts);
      for (const result of results) {
        const target = byHost.get(result.host);
        if (!target) continue;
        if (result.state === "pending") pending += 1;
        if (await store(target, result, strategyOf)) changed += 1;
      }
    }
    log("info", "certificates.probed", { serverId: server.id, hosts: targets.length, changed, pending });
    return pending;
  }

  async function pollAll(): Promise<void> {
    const servers = await repositories.servers.list();
    await Promise.all(
      servers.map(server =>
        pollServer(server).catch(error =>
          log("warn", "certificates.probe_failed", { serverId: server.id, ...errorFields(error) })
        )
      )
    );
  }

  /** After an activation: probes the resource again while a host stays pending, at most once per delay. */
  function afterActivation(
    environmentId: string,
    resourceId: string,
    attempt = 0,
    delay: number | undefined = activationDelaysMs[attempt]
  ): void {
    if (stopped || delay === undefined) return;
    const timer = setTimeout(() => {
      timers.delete(timer);
      void track(
        (async () => {
          const environment = await repositories.environments.findById(environmentId);
          const server = environment?.serverId ? await repositories.servers.get(environment.serverId) : null;
          if (!server) return;
          const pending = await pollServer(server, { resourceId });
          if (pending > 0) afterActivation(environmentId, resourceId, attempt + 1);
        })().catch(error => log("warn", "certificates.probe_failed", { resourceId, ...errorFields(error) }))
      );
    }, delay);
    timers.add(timer);
  }

  /**
   * The attempt still due `elapsed` ms after an activation and the delay until it, or undefined once
   * the window is over (the periodic poll then takes over).
   */
  function dueAttempt(elapsed: number): { attempt: number; delay: number } | undefined {
    let at = 0;
    for (const [attempt, delay] of activationDelaysMs.entries()) {
      at += delay;
      if (at > elapsed) return { attempt, delay: at - elapsed };
    }
    return undefined;
  }

  async function resumeActivations(): Promise<string[]> {
    const resumed: string[] = [];
    // Timers are only planned between start and stop.
    if (stopped || activationDelaysMs.length === 0) return resumed;
    const at = now().getTime();
    for (const server of await repositories.servers.list()) {
      if (server.status !== "online" || !agents.agentOf(server)) continue;
      // The resources of the server with a pending host, and their environment.
      const pending = new Map<string, string>();
      // oxlint-disable-next-line no-await-in-loop -- one server after the other, at start only
      for (const target of await repositories.domains.listProbeTargets(server.id))
        if (target.domain.certificate.status === "pending") pending.set(target.domain.resourceId, target.environmentId);
      for (const [resourceId, environmentId] of pending) {
        // oxlint-disable-next-line no-await-in-loop -- see above
        const activatedAt = (await repositories.deployments.findActive(resourceId))?.activatedAt;
        const due = activatedAt ? dueAttempt(at - activatedAt.getTime()) : undefined;
        if (!due) continue;
        afterActivation(environmentId, resourceId, due.attempt, due.delay);
        resumed.push(resourceId);
      }
    }
    if (resumed.length > 0) log("info", "certificates.probes_resumed", { count: resumed.length });
    return resumed;
  }

  return {
    start() {
      if (!stopped) return;
      stopped = false;
      unsubscribe = bus?.on("deployment.succeeded", payload =>
        afterActivation(payload.environmentId, payload.resourceId)
      );
      void track(resumeActivations().catch(error => log("warn", "certificates.probe_failed", errorFields(error))));
      interval = setInterval(() => {
        void track(pollAll().catch(error => log("warn", "certificates.probe_failed", errorFields(error))));
      }, intervalMs);
    },
    async stop() {
      stopped = true;
      unsubscribe?.();
      clearInterval(interval);
      for (const timer of timers) clearTimeout(timer);
      timers.clear();
      await Promise.allSettled(tasks);
    },
    pollAll,
    pollServer,
    resumeActivations,
  };
}

export interface CertificateRenewalOptions {
  repositories: Pick<Repositories, "servers">;
  agents: Pick<ServerAgents, "remoteOf" | "remember">;
  ca: CertificateAuthority;
  /** Default daily. */
  intervalMs?: number | undefined;
  /** Renews certificates expiring within this many days. Default CERTIFICATE_RENEW_BEFORE_DAYS. */
  renewBeforeDays?: number | undefined;
  now?: () => Date;
  log?: Logger | undefined;
}

export interface CertificateRenewal {
  start(): void;
  stop(): Promise<void>;
  /** Renews every online remote server whose certificate is due. Returns the renewed servers. */
  renewDue(): Promise<Server[]>;
  /** CSR, signature, installation, then the new fingerprint is pinned. */
  renew(server: Server): Promise<Server>;
}

export function createCertificateRenewal(options: CertificateRenewalOptions): CertificateRenewal {
  const { repositories, agents, ca } = options;
  const log = options.log ?? defaultLog;
  const now = options.now ?? (() => new Date());
  const renewBeforeMs = (options.renewBeforeDays ?? CERTIFICATE_RENEW_BEFORE_DAYS) * DAY_MS;
  let interval: ReturnType<typeof setInterval> | undefined;
  let running: Promise<unknown> | undefined;

  async function renew(server: Server): Promise<Server> {
    const remote = agents.remoteOf(server);
    if (!remote || !server.endpoint)
      throw new AcornError("AGENT_UNREACHABLE", `Server ${server.slug} has not joined yet`);
    const { csrPem } = await remote.createCertificateCsr();
    const certificatePem = await ca.signCsr(csrPem, {
      subject: agentSubject(server.slug),
      sans: [endpointSan(server.endpoint)],
      days: LEAF_CERTIFICATE_DAYS,
    });
    const installed = await remote.installCertificate(certificatePem);
    // The pin is the certificate the CA just signed, never what the agent reports (security
    // review L4): an agent that says it installed something else keeps its old pin, so it is cut
    // off rather than trusted with a certificate the control plane did not issue.
    const signed = ca.fingerprint(certificatePem);
    if (installed.fingerprint !== signed) {
      log("warn", "server.certificate_unexpected", { serverId: server.id });
      throw new AcornError("AGENT_REJECTED", `Server ${server.slug} reported another certificate than the one signed`);
    }
    const pinned = await repositories.servers.setIdentity(server.id, {
      certificateFingerprint: signed,
      // The expiry of the certificate signed and pinned, not the one the agent reports (L6).
      certificateExpiresAt: ca.notAfter(certificatePem),
    });
    if (!pinned) throw new AcornError("SERVER_NOT_FOUND", `Server ${server.id} not found`);
    // The registry closes the connection pinned to the old certificate and builds a new one.
    agents.remember(pinned);
    log("info", "server.certificate_renewed", { serverId: server.id });
    return pinned;
  }

  function run(): void {
    running = renewDue().catch(error => log("error", "server.certificate_renewal_failed", errorFields(error)));
  }

  async function renewDue(): Promise<Server[]> {
    const limit = now().getTime() + renewBeforeMs;
    // No certificate of this CA lives longer than LEAF_CERTIFICATE_DAYS: a later expiry was reported
    // by the agent before lot J8 (L6), and the certificate is renewed so that the CA sets it.
    const latest = now().getTime() + LEAF_CERTIFICATE_DAYS * DAY_MS + DAY_MS;
    const due = (await repositories.servers.list()).filter(
      server =>
        server.kind === "remote" &&
        server.status === "online" &&
        server.certificateExpiresAt !== undefined &&
        (server.certificateExpiresAt.getTime() <= limit || server.certificateExpiresAt.getTime() > latest)
    );
    const renewed: Server[] = [];
    for (const server of due) {
      try {
        renewed.push(await renew(server));
      } catch (error) {
        log("warn", "server.certificate_renewal_failed", { serverId: server.id, ...errorFields(error) });
      }
    }
    return renewed;
  }

  return {
    start() {
      if (interval) return;
      interval = setInterval(run, options.intervalMs ?? DAY_MS);
      run();
    },
    async stop() {
      clearInterval(interval);
      interval = undefined;
      await running;
    },
    renewDue,
    renew,
  };
}
