import type { AuditEventList, AuditQuery, Principal } from "@neotamia/ntacorn-contracts";
import type { ControlPlaneDependencies } from "../control-plane/types";

/**
 * The audit log read side (spec M4 4.3, lot V). Lot V records events through the AuditLog port
 * (`repositories.auditEvents`) and guards this route; the repository answers NOT_IMPLEMENTED
 * until then.
 */
export function createAuditService(dependencies: Pick<ControlPlaneDependencies, "repositories">) {
  const { repositories } = dependencies;
  return {
    list: (_principal: Principal, query: AuditQuery): Promise<AuditEventList> => repositories.auditEvents.list(query),
  };
}

export type AuditService = ReturnType<typeof createAuditService>;
