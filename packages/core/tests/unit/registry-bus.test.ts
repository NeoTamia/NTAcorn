import { describe, expect, mock, test } from "bun:test";
import { createEventBus, createRegistry } from "@/index";

describe("registry", () => {
  test("registers, finds and lists implementations by kind", () => {
    const registry = createRegistry<{ name: string }>("builders");
    registry.register("image", { name: "image" });
    registry.register("dockerfile", { name: "dockerfile" });
    expect(registry.get("image").name).toBe("image");
    expect(registry.find("nix")).toBeUndefined();
    expect(registry.has("dockerfile")).toBe(true);
    expect(registry.kinds()).toEqual(["dockerfile", "image"]);
  });

  test("refuses duplicates and unknown kinds", () => {
    const registry = createRegistry<number>("runtimes");
    registry.register("docker", 1);
    expect(() => registry.register("docker", 2)).toThrow('runtimes: "docker" is already registered');
    expect(() => registry.get("swarm")).toThrow('runtimes: nothing registered for "swarm"');
  });
});

describe("event bus", () => {
  const payload = { projectId: "p", slug: "shop" };

  test("calls handlers in subscription order, waiting for async ones", async () => {
    const bus = createEventBus();
    const calls: string[] = [];
    bus.on("project.created", async () => {
      await Bun.sleep(5);
      calls.push("first");
    });
    bus.on("project.created", () => {
      calls.push("second");
    });
    bus.on("project.deleted", () => {
      calls.push("other event");
    });
    await bus.emit("project.created", payload);
    expect(calls).toEqual(["first", "second"]);
  });

  test("isolates failing handlers and reports their errors", async () => {
    const onError = mock(() => undefined);
    const bus = createEventBus({ onError });
    const after = mock(() => undefined);
    bus.on("project.created", () => {
      throw new Error("subscriber bug");
    });
    bus.on("project.created", async () => {
      throw new Error("async subscriber bug");
    });
    bus.on("project.created", after);
    await bus.emit("project.created", payload);
    expect(after).toHaveBeenCalledWith(payload);
    expect(onError).toHaveBeenCalledTimes(2);
    expect(onError.mock.calls[0]).toEqual([expect.any(Error), "project.created"] as never);
  });

  test("unsubscribes", async () => {
    const bus = createEventBus();
    const handler = mock(() => undefined);
    const off = bus.on("project.created", handler);
    off();
    await bus.emit("project.created", payload);
    expect(handler).not.toHaveBeenCalled();
  });
});
