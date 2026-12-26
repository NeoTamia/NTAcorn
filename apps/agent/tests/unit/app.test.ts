import { describe, expect, test } from "bun:test";
import { AGENT_PATHS, AcornError } from "@neotamia/ntacorn-contracts";
import { createAgentApp } from "@/app";
import type { AgentService } from "@/service";

/** A service whose every call fails with an AcornError. */
const service = new Proxy({} as AgentService, {
  get: () => async () => {
    throw new AcornError("NOT_IMPLEMENTED", "Not implemented yet");
  },
});
const app = createAgentApp({ service });

describe("agent app", () => {
  test("answers a service AcornError as an RFC 9457 problem", async () => {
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

  test("the M5 routes answer 501 while the service lacks their optional methods", async () => {
    const bare = createAgentApp({ service: {} as AgentService });
    const id = "0194d2f0-0000-7000-8000-0000000000aa";
    const certificate = AGENT_PATHS.edgeCertificate.replace(":certificateId", id);
    const requests = [
      new Request(
        `http://agent${AGENT_PATHS.deploymentLogs.replace(":deploymentId", id)}?resourceId=${id}&stream=stdout`
      ),
      new Request(`http://agent${AGENT_PATHS.edgeStats}`),
      new Request(`http://agent${certificate}`, {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ certificatePem: "-----BEGIN", keyPem: "-----BEGIN", hosts: ["shop.example.com"] }),
      }),
      new Request(`http://agent${certificate}`, { method: "DELETE" }),
    ];
    for (const request of requests) {
      // oxlint-disable-next-line no-await-in-loop -- one route after the other keeps failures readable
      const response = await bare.handle(request);
      expect(response.status).toBe(501);
    }
  });
});
