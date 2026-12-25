import { describe, expect, test } from "bun:test";
import { AGENT_PATHS, AcornError } from "@neotamia/ntacorn-contracts";
import { createAgentApp } from "@/app";
import type { AgentService } from "@/service";

/** A service whose every call fails like an unimplemented one. */
const service = new Proxy({} as AgentService, {
  get: () => async () => {
    throw new AcornError("NOT_IMPLEMENTED", "Not implemented yet");
  },
});
const app = createAgentApp({ service });

describe("agent app skeleton", () => {
  test("answers its routes with problems until lot K implements them", async () => {
    const response = await app.handle(new Request(`http://agent${AGENT_PATHS.health}`));
    expect(response.status).toBe(501);
    expect(await response.json()).toMatchObject({ code: "NOT_IMPLEMENTED", type: "not-implemented" });
  });

  test("validates the operation body before the service sees it", async () => {
    const response = await app.handle(
      new Request(`http://agent${AGENT_PATHS.operations}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ kind: "ssh", idempotencyKey: "k" }),
      })
    );
    expect(response.status).toBe(422);
    expect(await response.json()).toMatchObject({ code: "VALIDATION_ERROR" });
  });
});
