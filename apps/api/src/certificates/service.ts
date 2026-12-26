import {
  AcornError,
  resolveTlsStrategy,
  type AgentClient,
  type CertificateExpiryCheck,
  type Domain,
  type ErrorCode,
  type ManualCertificate,
  type Principal,
  type UploadManualCertificate,
} from "@neotamia/ntacorn-contracts";
import { validateManualCertificate } from "@neotamia/ntacorn-edge-caddy/certificates";
import type { ControlPlaneDependencies } from "../control-plane/types";
import { createCertificateExpiryJob } from "./expiry";

// Manual certificates of a domain (lot AE, spec M5 3.2, M5-L): validation at upload, delivery to the
// agent of the domain's server, then storage through `repositories.manualCertificates` (the key
// encrypted). The files reach the edge before the domain can reference them: a `tls` label naming
// files acorn-caddy cannot read would make it refuse every later configuration.

export interface CertificateService {
  get(principal: Principal, domainId: string): Promise<ManualCertificate>;
  /** CERTIFICATE_INVALID when the PEMs do not parse, the key does not match or the host is not covered. */
  upload(principal: Principal, domainId: string, input: UploadManualCertificate): Promise<ManualCertificate>;
  /** CONFIG_CONFLICT while the domain's strategy is `manual` or a route still serves the certificate. */
  remove(principal: Principal, domainId: string): Promise<{ status: "accepted" }>;
  /** NTA-105: a pass of the daily expiry job, now; the alerts it sent. NOT_IMPLEMENTED without a bus. */
  checkExpiry(principal: Principal): Promise<CertificateExpiryCheck>;
}

/** Codes of the agent's answer the user can act on; the others stay AGENT_REJECTED. */
const AGENT_CODES: readonly ErrorCode[] = [
  "CERTIFICATE_INVALID",
  "CONFIG_CONFLICT",
  "EDGE_UNAVAILABLE",
  "NOT_IMPLEMENTED",
];

/** A remote agent's refusal keeps the agent's own code, so the API answers what the edge said. */
function agentFailure(error: unknown): never {
  if (error instanceof AcornError && error.code === "AGENT_REJECTED") {
    const code = AGENT_CODES.find(candidate => candidate === error.details?.["agentCode"]);
    if (code) throw new AcornError(code, error.message);
  }
  throw error;
}

export function createCertificateService(dependencies: ControlPlaneDependencies): CertificateService {
  const { repositories, agents, log } = dependencies;
  // The job index.ts runs daily, else one of its own: its claims keep two passes from alerting twice.
  const expiry =
    dependencies.certificateExpiry ??
    (dependencies.bus ? createCertificateExpiryJob({ repositories, bus: dependencies.bus, log }) : undefined);

  async function domainOf(domainId: string): Promise<Domain> {
    const domain = await repositories.domains.findById(domainId);
    if (!domain) throw new AcornError("DOMAIN_NOT_FOUND", `Domain ${domainId} not found`);
    return domain;
  }

  /** The agent of the domain's server, and the effective TLS strategy of the domain. */
  async function placement(domain: Domain): Promise<{ agent: AgentClient; manual: boolean }> {
    const resource = await repositories.resources.findById(domain.resourceId);
    const environment = resource && (await repositories.environments.findById(resource.environmentId));
    const project = environment && (await repositories.projects.findById(environment.projectId));
    if (!environment || !project)
      throw new AcornError("INTERNAL_ERROR", `The parents of domain ${domain.id} are missing`);
    const instance = await repositories.instance.get();
    const strategy = resolveTlsStrategy(domain, environment.defaults.tls, project.defaults.tls, instance?.defaults.tls);
    return { agent: await agents.forEnvironment(environment.id), manual: strategy === "manual" };
  }

  return {
    async get(_principal, domainId) {
      await domainOf(domainId);
      const certificate = await repositories.manualCertificates.findByDomain(domainId);
      if (!certificate) throw new AcornError("NOT_FOUND", "This domain has no manual certificate");
      return certificate;
    },

    async upload(_principal, domainId, input) {
      const domain = await domainOf(domainId);
      const checked = validateManualCertificate(input, { host: domain.host });
      if (!checked.ok) throw new AcornError("CERTIFICATE_INVALID", checked.error);
      const { agent } = await placement(domain);
      if (!agent.installManualCertificate)
        throw new AcornError("UNSUPPORTED", "The agent of this server does not install manual certificates");
      // A replacement keeps its id, hence its files and the labels already deployed.
      const existing = await repositories.manualCertificates.findByDomain(domainId);
      const id = existing?.id ?? Bun.randomUUIDv7();
      const certificate = checked.value;
      await agent
        .installManualCertificate(id, {
          certificatePem: certificate.certificatePem,
          keyPem: certificate.keyPem,
          hosts: [domain.host],
        })
        .catch(agentFailure);
      const saved = await repositories.manualCertificates.save(domainId, { id, ...certificate });
      log("info", "certificate.uploaded", {
        domainId,
        certificateId: saved.id,
        outcome: existing ? "replaced" : "created",
      });
      return saved;
    },

    async remove(_principal, domainId) {
      const domain = await domainOf(domainId);
      const certificate = await repositories.manualCertificates.findByDomain(domainId);
      if (!certificate) throw new AcornError("NOT_FOUND", "This domain has no manual certificate");
      const { agent, manual } = await placement(domain);
      if (manual)
        throw new AcornError(
          "CONFIG_CONFLICT",
          "The domain uses the manual TLS strategy: change its strategy and redeploy before removing its certificate"
        );
      if (!agent.removeManualCertificate)
        throw new AcornError("UNSUPPORTED", "The agent of this server does not remove manual certificates");
      await agent.removeManualCertificate(certificate.id).catch(agentFailure);
      await repositories.manualCertificates.remove(domainId);
      log("info", "certificate.removed", { domainId, certificateId: certificate.id });
      return { status: "accepted" };
    },

    async checkExpiry() {
      if (!expiry) throw new AcornError("NOT_IMPLEMENTED", "Expiry alerts need the event bus of the notifications");
      const sent = await expiry.run();
      return {
        items: sent.map(alert => ({
          domainId: alert.domainId,
          host: alert.payload.host,
          strategy: alert.payload.strategy,
          thresholdDays: alert.thresholdDays,
          daysLeft: alert.payload.daysLeft,
          notAfter: new Date(alert.payload.notAfter),
        })),
      };
    },
  };
}
