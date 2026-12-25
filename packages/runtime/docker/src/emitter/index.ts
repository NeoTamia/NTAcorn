import type { ConfigEmitter } from "@neotamia/ntacorn-contracts";
import type { ComposeFile } from "./types";

export type * from "./types";

// Lot A: DeploymentSpec to Compose (NTA-47).

export function createComposeEmitter(): ConfigEmitter<ComposeFile> {
  return {
    format: "compose",
    emit() {
      throw new Error("ComposeEmitter is not implemented yet (lot A)");
    },
  };
}

/** YAML with sorted keys (Bun.YAML.stringify), deterministic for the same file. */
export function serializeCompose(file: ComposeFile): string {
  void file;
  throw new Error("serializeCompose is not implemented yet (lot A)");
}
