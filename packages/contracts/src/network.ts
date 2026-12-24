import { Type, type Static } from "typebox";
import { NetworkScopeSchema } from "./common";

export { NetworkScopeSchema, type NetworkScope } from "./common";

/**
 * Network isolation defaults (NTA-80). Resolution is project then instance only: an environment never
 * picks its scope. `environment` gives one Docker network per environment, `project` one shared by
 * every environment of the project.
 */
export const NetworkDefaultsSchema = Type.Object({ scope: NetworkScopeSchema }, { additionalProperties: false });
export type NetworkDefaults = Static<typeof NetworkDefaultsSchema>;

export const DEFAULT_NETWORK_SCOPE = "environment" as const;
