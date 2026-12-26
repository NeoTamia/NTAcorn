import { AcornError } from "@neotamia/ntacorn-contracts";

/** Every stub of this package fails the same way until lot AB implements it. */
export function notImplemented(what: string): never {
  throw new AcornError("NOT_IMPLEMENTED", `${what} is not implemented yet (lot AB)`);
}
