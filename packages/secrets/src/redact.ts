import { AcornError } from "@neotamia/ntacorn-contracts";

// Redaction of the resolved secrets in every log line, build and runtime (M5-D), shared by the API
// (build logs, the LocalAgent) and the agent (file logs and forwarding): each value of at least
// SECRET_REDACTION_MIN_LENGTH characters, and its base64 and URL-encoded forms, becomes
// SECRET_REDACTION_MASK. Pure and synchronous, so a log sink can call it on each line.

export interface Redactor {
  redact(line: string): string;
  /** How many values it masks (their variants excluded), for tests and logs. */
  readonly size: number;
}

/** Stub until lot AA: refuses to build, so that nothing logs through a redactor that masks nothing. */
export function createRedactor(_values: readonly string[]): Redactor {
  throw new AcornError("NOT_IMPLEMENTED", "The log redactor is not implemented yet (lot AA)");
}
