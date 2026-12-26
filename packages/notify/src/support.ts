import { AcornError } from "@neotamia/ntacorn-contracts";

/** Every stub of this package fails the same way until lot AC implements it. */
export function notImplemented(what: string): never {
  throw new AcornError("NOT_IMPLEMENTED", `${what} is not implemented yet (lot AC)`);
}

export interface NotifierOptions {
  /** Default the global fetch; the fakes of test-utils/services in tests. */
  fetch?: typeof fetch | undefined;
  /** Per request. Default 10 s. */
  timeoutMs?: number | undefined;
}
