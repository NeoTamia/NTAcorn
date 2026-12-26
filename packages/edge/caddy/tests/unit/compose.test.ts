import { describe, expect, test } from "bun:test";
import { join } from "node:path";

// acorn-caddy reads Docker through a read-only proxy in every Compose file that starts it (lot J7,
// security review H5). The proxy service is repeated in each file, which a reader runs on its own:
// this test keeps the copies equal and the socket out of acorn-caddy.

const ROOT = join(import.meta.dir, "../../../../..");
const FILES = ["deploy/edge/compose.yaml", "deploy/agent/compose.yaml", "compose.production.yaml"];

interface Service {
  image?: string;
  user?: string;
  command?: string[];
  environment?: Record<string, string>;
  networks?: string[];
  volumes?: string[];
  depends_on?: Record<string, { condition: string }>;
  read_only?: boolean;
  cap_drop?: string[];
  ports?: string[];
}
interface Compose {
  services: Record<string, Service>;
  networks: Record<string, { internal?: boolean; name?: string } | null>;
}

const read = async (file: string) => Bun.YAML.parse(await Bun.file(join(ROOT, file)).text()) as Compose;

describe.each(FILES)("%s", file => {
  test("acorn-caddy has no Docker socket and reads Docker through acorn-docker-proxy", async () => {
    const compose = await read(file);
    const caddy = compose.services["acorn-caddy"];
    expect(caddy?.volumes?.some(volume => volume.includes("docker.sock"))).toBe(false);
    expect(caddy?.environment?.["DOCKER_HOST"]).toBe("tcp://acorn-docker-proxy:2375");
    expect(caddy?.networks).toContain("acorn-edge-docker");
    expect(caddy?.depends_on?.["acorn-docker-proxy"]?.condition).toBe("service_healthy");
  });

  test("the proxy is alone with acorn-caddy on an internal network, read-only, with no port", async () => {
    const compose = await read(file);
    const proxy = compose.services["acorn-docker-proxy"];
    expect(compose.networks["acorn-edge-docker"]).toEqual({ internal: true });
    expect(proxy?.networks).toEqual(["acorn-edge-docker"]);
    expect(proxy?.ports).toBeUndefined();
    expect(proxy?.read_only).toBe(true);
    expect(proxy?.cap_drop).toEqual(["ALL"]);
    expect(proxy?.volumes?.[0]).toEndWith(":/var/run/docker.sock:ro");
    expect(proxy?.user).toStartWith("65534:${DOCKER_GID:?");
    const others = Object.entries(compose.services)
      .filter(([name]) => name !== "acorn-caddy" && name !== "acorn-docker-proxy")
      .filter(([, service]) => service.networks?.includes("acorn-edge-docker"));
    expect(others).toEqual([]);
  });
});

describe("acorn-docker-proxy", () => {
  test("is the same pinned image with the same allowlist in every file", async () => {
    const [reference, ...copies] = await Promise.all(
      FILES.map(async file => (await read(file)).services["acorn-docker-proxy"])
    );
    expect(reference?.image).toMatch(/^wollomatic\/socket-proxy:[\d.]+@sha256:[0-9a-f]{64}$/);
    for (const copy of copies) {
      expect(copy?.image).toBe(reference?.image);
      expect(copy?.command).toEqual(reference?.command);
    }
  });

  test("allows GET on what caddy-docker-proxy reads, and nothing else", async () => {
    const command = (await read(FILES[0] ?? "")).services["acorn-docker-proxy"]?.command ?? [];
    expect(command).toContain("-allowfrom=acorn-caddy");
    expect(
      command.filter(argument => /^-allow(?:POST|PUT|PATCH|DELETE|CONNECT|TRACE|OPTIONS)=/i.test(argument))
    ).toEqual([]);
    const get = command.find(argument => argument.startsWith("-allowGET="))?.slice("-allowGET=".length) ?? "";
    // socket-proxy anchors the pattern with ^ and $ itself.
    const allowed = new RegExp(`^${get}$`);
    const id = "a".repeat(64);
    for (const path of [
      "/_ping",
      "/v1.47/version",
      "/v1.47/info",
      "/v1.47/events",
      "/v1.47/containers/json",
      `/v1.47/containers/${id}/json`,
      `/v1.47/networks/${id}`,
    ])
      expect(allowed.test(path)).toBe(true);
    for (const path of [
      `/v1.47/containers/${id}/archive`,
      `/v1.47/containers/${id}/export`,
      `/v1.47/containers/${id}/logs`,
      `/v1.47/containers/${id}/attach/ws`,
      `/v1.47/containers/${id}/exec`,
      "/v1.47/containers/acorn-caddy/json",
      "/v1.47/containers/create",
      "/v1.47/exec/abc/json",
      "/v1.47/images/json",
      "/v1.47/networks",
      "/v1.47/volumes",
      "/v1.47/secrets",
      "/v1.47/swarm",
      "/v1.47/info/../containers/create",
    ])
      expect(allowed.test(path)).toBe(false);
  });
});
