import {
  AcornError,
  type CreateServer,
  type CreateServerResult,
  type JoinRequest,
  type JoinResponse,
  type RotateJoinTokenResult,
  type Server,
  type ServerList,
  type UpdateServer,
} from "@neotamia/ntacorn-contracts";
import type { ControlPlaneDependencies } from "./types";

const notImplemented = (): never => {
  throw new AcornError("NOT_IMPLEMENTED", "Remote servers are not implemented yet");
};

/**
 * Servers and the agent join (spec M2 2, 4.3). Skeleton of the M2 foundation: every operation
 * answers 501 until lot M implements it on the server and join token repositories.
 */
export function createServerService(_dependencies: ControlPlaneDependencies) {
  return {
    list: async (): Promise<ServerList> => notImplemented(),
    create: async (_input: CreateServer): Promise<CreateServerResult> => notImplemented(),
    get: async (_serverId: string): Promise<Server> => notImplemented(),
    update: async (_serverId: string, _input: UpdateServer): Promise<Server> => notImplemented(),
    /** Refused with SERVER_IN_USE while environments use it; the local server cannot go. */
    remove: async (_serverId: string): Promise<{ status: "accepted" }> => notImplemented(),
    rotateJoinToken: async (_serverId: string): Promise<RotateJoinTokenResult> => notImplemented(),
    /** Authenticated by the join token (I22), not by the admin token. */
    join: async (_request: JoinRequest): Promise<JoinResponse> => notImplemented(),
  };
}
