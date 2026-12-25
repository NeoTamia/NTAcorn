import type { AgentClient, RuntimeAdapter } from "@neotamia/ntacorn-contracts";

/**
 * In-process agent of M1 (Q3): the control plane drives the local Docker engine through the
 * RuntimeAdapter. M2 replaces it with a RemoteAgent speaking the same AgentClient protocol over mTLS.
 */
export function createLocalAgent(runtime: RuntimeAdapter): AgentClient {
  return {
    async deploy(spec, ctx) {
      const applied = await runtime.apply(spec, ctx);
      ctx.emit({ type: "step", message: "Verifying health", data: { step: "verify" } });
      const verified = await runtime.verify(spec, ctx);
      return { ...applied, ...verified };
    },
    restart: ref => runtime.restart(ref),
    stop: ref => runtime.stop(ref),
    remove: (ref, options) => runtime.remove(ref, options),
    logs: (ref, options) => runtime.logs(ref, options),
    reconcile: (desired, ctx) => runtime.reconcile(desired, ctx),
    async health() {
      return { ok: true, runtime: runtime.kind };
    },
  };
}
