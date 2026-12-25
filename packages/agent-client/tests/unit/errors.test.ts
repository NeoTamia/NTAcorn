import { describe, expect, test } from "bun:test";
import { AcornError } from "@neotamia/ntacorn-contracts";
import { operationError, problemError, transportError } from "@/errors";
import { createRemoteAgent } from "@/index";

const ref = {
  instanceId: "0194f5a0-0000-7000-8000-000000000001",
  projectId: "0194f5a0-0000-7000-8000-000000000002",
  environmentId: "0194f5a0-0000-7000-8000-000000000003",
  resourceId: "0194f5a0-0000-7000-8000-000000000004",
};

describe("agent error mapping", () => {
  test("turns a problem document into AGENT_REJECTED with the agent's code in details", () => {
    const error = problemError(404, {
      type: "resource-not-found",
      code: "RESOURCE_NOT_FOUND",
      title: "x",
      status: 404,
      detail: "No container for\nthis resource",
    });
    expect(error).toBeInstanceOf(AcornError);
    expect(error).toMatchObject({
      code: "AGENT_REJECTED",
      message: "Agent rejected the request: Resource not found (No container for this resource)",
      details: { status: 404, agentCode: "RESOURCE_NOT_FOUND" },
    });
  });

  test("keeps OPERATION_NOT_FOUND and does not trust unknown codes or long details", () => {
    expect(problemError(404, { code: "OPERATION_NOT_FOUND" }).code).toBe("OPERATION_NOT_FOUND");
    const error = problemError(500, { code: "ROOTKIT", detail: "x".repeat(1000) });
    expect(error.code).toBe("AGENT_REJECTED");
    expect(error.details).toEqual({ status: 500 });
    expect(error.message.length).toBeLessThan(400);
    expect(problemError(502, "<html>bad gateway</html>").message).toBe("Agent rejected the request: HTTP 502");
  });

  test("keeps the code of an operation's error entry, INTERNAL_ERROR for an unknown one", () => {
    expect(operationError({ code: "HEALTHCHECK_FAILED", message: "web unhealthy" })).toMatchObject({
      code: "HEALTHCHECK_FAILED",
      message: "web unhealthy",
    });
    expect(operationError({ code: "NOPE", message: "" })).toMatchObject({
      code: "INTERNAL_ERROR",
      message: "Internal server error",
    });
  });

  test("turns a missing answer into AGENT_UNREACHABLE without the raw message", () => {
    const refused = transportError(
      Object.assign(new Error("connect ECONNREFUSED 10.0.0.2:7443"), { code: "ECONNREFUSED" })
    );
    expect(refused).toMatchObject({
      code: "AGENT_UNREACHABLE",
      message: "The agent could not be reached",
      details: { networkCode: "ECONNREFUSED" },
    });
    expect(transportError(new DOMException("timeout", "TimeoutError")).message).toBe(
      "The agent did not answer in time"
    );
    const rejected = new AcornError("AGENT_REJECTED", "pin");
    expect(transportError(rejected)).toBe(rejected);
  });
});

function agentAnswering(respond: (request: Request) => Response | Promise<Response>) {
  const calls: Request[] = [];
  const fetcher = (async (input: string | URL | Request, init?: RequestInit) => {
    const request = new Request(input, init);
    calls.push(request.clone());
    return respond(request);
  }) as typeof fetch;
  return {
    calls,
    agent: createRemoteAgent({ endpoint: "https://node-2.test:7443/", fetch: fetcher, serverId: ref.instanceId }),
  };
}

describe("remote agent short calls", () => {
  test("sends the ref with the server id and maps a problem to AGENT_REJECTED", async () => {
    const { agent, calls } = agentAnswering(() =>
      Response.json(
        { type: "runtime-unavailable", code: "RUNTIME_UNAVAILABLE", title: "x", status: 503 },
        { status: 503, headers: { "content-type": "application/problem+json" } }
      )
    );
    await expect(agent.restart(ref)).rejects.toMatchObject({
      code: "AGENT_REJECTED",
      details: { agentCode: "RUNTIME_UNAVAILABLE" },
    });
    expect(calls[0]?.url).toBe("https://node-2.test:7443/v1/resources/restart");
    expect(await calls[0]?.json()).toEqual({ ...ref, serverId: ref.instanceId });
  });

  test("maps a fetch failure to AGENT_UNREACHABLE and an invalid body to AGENT_REJECTED", async () => {
    const down = agentAnswering(() => {
      throw Object.assign(new Error("refused"), { code: "ECONNREFUSED" });
    });
    await expect(down.agent.health()).rejects.toMatchObject({ code: "AGENT_UNREACHABLE" });
    const odd = agentAnswering(() => Response.json({ ok: "yes" }));
    await expect(odd.agent.health()).rejects.toMatchObject({
      code: "AGENT_REJECTED",
      message: "The agent sent an invalid health",
    });
  });

  test("probes nothing for no host and splits long host lists", async () => {
    const { agent, calls } = agentAnswering(async request => {
      const { hosts } = (await request.json()) as { hosts: string[] };
      return Response.json({
        items: hosts.map(host => ({ host, state: "pending", checkedAt: "2026-12-25T10:00:00.000Z" })),
      });
    });
    expect(await agent.probeCertificates([])).toEqual([]);
    const hosts = Array.from({ length: 250 }, (_, index) => `h${index}.example.test`);
    const results = await agent.probeCertificates(hosts);
    expect(results.map(result => result.host)).toEqual(hosts);
    expect(calls).toHaveLength(2);
  });
});
