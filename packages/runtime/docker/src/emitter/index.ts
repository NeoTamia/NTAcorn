import type { ConfigEmitter } from "@neotamia/ntacorn-contracts";
import { emitCompose } from "./emit";
import type { ComposeFile } from "./types";

export type * from "./types";
export { edgeNetwork, emitCompose } from "./emit";
export { serializeCompose } from "./serialize";

// Lot A: DeploymentSpec to Compose (NTA-47).

export function createComposeEmitter(): ConfigEmitter<ComposeFile> {
  return { format: "compose", emit: emitCompose };
}
