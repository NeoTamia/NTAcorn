// Identity of the agent (NTA-18, spec M2 4.3): the join on first start, the files of the state
// directory and the renewal driven by the control plane. Certificate probes of the edge (NTA-84,
// M2-G) live in @neotamia/ntacorn-edge-caddy (createCertificateProber).
export { createIdentityStore, type AgentIdentity, type AgentState, type IdentityStore } from "./identity";
export { endpointHost, ensureIdentity, type JoinOptions } from "./join";
export { createCertificateRenewal, recoverRenewal, type CertificateRenewal } from "./renewal";
