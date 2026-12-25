import { AcornError, type ErrorCode } from "@neotamia/ntacorn-contracts";
import { EngineError } from "./client";

/**
 * Runs an Engine call and turns an Engine refusal into an AcornError with a safe message and its
 * context in details. Docker errors are never swallowed: callers only catch what they expect.
 */
export async function engineStep<T>(
  code: ErrorCode,
  message: string,
  context: Record<string, string>,
  run: () => Promise<T>
): Promise<T> {
  try {
    return await run();
  } catch (error) {
    if (error instanceof EngineError)
      throw new AcornError(code, message, {
        ...context,
        operation: error.operation,
        status: error.status,
        reason: error.reason,
      });
    throw error;
  }
}
