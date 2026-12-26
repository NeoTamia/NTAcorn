import { AcornError, type Issue, type Result } from "@neotamia/ntacorn-contracts";

/** Every stub of this package fails the same way until lot AA implements it. */
export function notImplemented(what: string): never {
  throw new AcornError("NOT_IMPLEMENTED", `${what} is not implemented yet (lot AA)`);
}

/** `SecretProvider.test` of a stub. */
export const untested = (kind: string): Result<void, Issue[]> => ({
  ok: false,
  error: [{ path: "", code: "NOT_IMPLEMENTED", message: `The ${kind} provider is not implemented yet` }],
});

/** What every provider reads: the scope of the environment's binding, resolved by the API. */
export interface ProviderOptions<Settings, Scope> {
  settings: Settings;
  /** The binding of an environment (its own, else its project's); null when there is none. */
  scopeFor(environmentId: string): Promise<Scope | null>;
  /** Default the global fetch; the fakes of test-utils/services in tests. */
  fetch?: typeof fetch | undefined;
  /** Per request. Default 10 s. */
  timeoutMs?: number | undefined;
}
