// Public API of @neotamia/ntacorn-build-image (lot D, NTA-16): resolves and pulls an image
// reference, returns its digest. Throws AcornError IMAGE_PULL_FAILED on a missing image.
import type { Builder } from "@neotamia/ntacorn-contracts";

export function createImageBuilder(): Builder {
  return {
    kind: "image",
    build() {
      throw new Error("The image builder is not implemented yet (lot D)");
    },
  };
}
