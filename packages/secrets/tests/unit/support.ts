import { AcornError } from "@neotamia/ntacorn-contracts";

/** The AcornError a promise rejects with, to assert its code and that its message leaks nothing. */
export async function rejection(promise: Promise<unknown>): Promise<AcornError> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof AcornError) return error;
    throw error;
  }
  throw new Error("The promise resolved");
}
