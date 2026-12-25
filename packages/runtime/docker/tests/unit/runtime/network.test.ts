import { beforeEach, describe, expect, test } from "bun:test";
import { AcornError, LABELS, acornLabels } from "@neotamia/ntacorn-contracts";
import { createNetworkManager, type NetworkManager } from "@/network";
import { createFakeEngine, type FakeEngine } from "./support/fake-engine";

const instanceId = Bun.randomUUIDv7();
const labels = acornLabels({ instanceId, kind: "network", networkScope: "environment" });
const EDGE = "acorn-caddy-test";

let engine: FakeEngine;
let networks: NetworkManager;

beforeEach(() => {
  engine = createFakeEngine();
  networks = createNetworkManager(engine, instanceId);
});

const codeOf = (promise: Promise<unknown>) =>
  promise.then(
    () => undefined,
    (error: unknown) => (error instanceof AcornError ? error.code : String(error))
  );

describe("network manager", () => {
  test("creates a labelled network once", async () => {
    expect(await networks.ensure({ name: "acorn-e-1", labels })).toEqual({ created: true });
    expect(await networks.ensure({ name: "acorn-e-1", labels })).toEqual({ created: false });
    expect(engine.networks.get("acorn-e-1")?.Labels).toMatchObject({
      [LABELS.managed]: "true",
      [LABELS.instance]: instanceId,
      [LABELS.kind]: "network",
    });
    expect(engine.calls.filter(call => call.startsWith("network create"))).toHaveLength(1);
  });

  test("accepts a network created concurrently by the same instance", async () => {
    const create = engine.createNetwork.bind(engine);
    engine.createNetwork = async body => {
      await create(body);
      return create(body);
    };
    expect(await networks.ensure({ name: "acorn-e-2", labels })).toEqual({ created: false });
  });

  test("refuses a network of the same name it does not manage (I13)", async () => {
    engine.networks.set("acorn-e-3", { Id: "x", Name: "acorn-e-3", Labels: {} });
    expect(await codeOf(networks.ensure({ name: "acorn-e-3", labels }))).toBe("NETWORK_OPERATION_FAILED");
    expect(await codeOf(networks.attach("acorn-e-3", EDGE))).toBe("NETWORK_OPERATION_FAILED");
    expect(await networks.release("acorn-e-3", EDGE)).toEqual({ detached: false, removed: false });
    expect(engine.networks.has("acorn-e-3")).toBe(true);
  });

  test("refuses labels of another instance", async () => {
    const foreign = { ...labels, [LABELS.instance]: Bun.randomUUIDv7() };
    expect(await codeOf(networks.ensure({ name: "acorn-e-4", labels: foreign }))).toBe("NETWORK_OPERATION_FAILED");
  });

  test("attaches and detaches the edge idempotently", async () => {
    engine.addContainer({ Name: EDGE });
    await networks.ensure({ name: "acorn-e-5", labels });
    expect(await networks.attach("acorn-e-5", EDGE)).toBe(true);
    expect(await networks.attach("acorn-e-5", EDGE)).toBe(false);
    expect(await networks.isAttached("acorn-e-5", EDGE)).toBe(true);
    expect(await networks.detach("acorn-e-5", EDGE)).toBe(true);
    expect(await networks.detach("acorn-e-5", EDGE)).toBe(false);
  });

  test("requires a running edge", async () => {
    expect(await codeOf(networks.requireEdge(EDGE))).toBe("EDGE_UNAVAILABLE");
    engine.addContainer({ Name: EDGE, status: "exited" });
    expect(await codeOf(networks.requireEdge(EDGE))).toBe("EDGE_UNAVAILABLE");
  });

  test("keeps a network another container uses, even stopped", async () => {
    engine.addContainer({ Name: EDGE });
    await networks.ensure({ name: "acorn-e-6", labels });
    await networks.attach("acorn-e-6", EDGE);
    engine.addContainer({ Name: "app", status: "exited", networks: new Set(["acorn-e-6"]) });
    expect(await networks.release("acorn-e-6", EDGE)).toEqual({ detached: false, removed: false });
    expect(await networks.isAttached("acorn-e-6", EDGE)).toBe(true);
  });

  test("detaches the edge then removes an unused network", async () => {
    engine.addContainer({ Name: EDGE });
    await networks.ensure({ name: "acorn-e-7", labels });
    await networks.attach("acorn-e-7", EDGE);
    expect(await networks.release("acorn-e-7", EDGE)).toEqual({ detached: true, removed: true });
    expect(engine.networks.has("acorn-e-7")).toBe(false);
    expect(await networks.release("acorn-e-7", EDGE)).toEqual({ detached: false, removed: false });
  });

  test("never releases the platform network", async () => {
    engine.networks.set("acorn-platform", { Id: "p", Name: "acorn-platform", Labels: labels });
    expect(await networks.release("acorn-platform", EDGE)).toEqual({ detached: false, removed: false });
  });

  test("lists only the networks of this instance", async () => {
    await networks.ensure({ name: "acorn-e-8", labels });
    engine.networks.set("other", { Id: "o", Name: "other", Labels: { ...labels, [LABELS.instance]: "someone" } });
    expect((await networks.listManaged()).map(network => network.Name)).toEqual(["acorn-e-8"]);
  });
});
