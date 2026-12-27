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
  /** A list, or a map when a network carries options (acorn-caddy's fixed address, L2). */
  networks?: string[] | Record<string, { ipv4_address?: string } | null>;
  volumes?: string[];
  depends_on?: Record<string, { condition: string }>;
  read_only?: boolean;
  cap_drop?: string[];
  ports?: string[];
}
interface Compose {
  services: Record<string, Service>;
  networks: Record<
    string,
    { internal?: boolean; name?: string; ipam?: { config?: { subnet?: string; ip_range?: string }[] } } | null
  >;
}

const networksOf = (service: Service | undefined): string[] =>
  Array.isArray(service?.networks) ? service.networks : Object.keys(service?.networks ?? {});

const read = async (file: string) => Bun.YAML.parse(await Bun.file(join(ROOT, file)).text()) as Compose;

describe.each(FILES)("%s", file => {
  test("acorn-caddy has no Docker socket and reads Docker through acorn-docker-proxy", async () => {
    const compose = await read(file);
    const caddy = compose.services["acorn-caddy"];
    expect(caddy?.volumes?.some(volume => volume.includes("docker.sock"))).toBe(false);
    expect(caddy?.environment?.["DOCKER_HOST"]).toBe("tcp://acorn-docker-proxy:2375");
    expect(networksOf(caddy)).toContain("acorn-edge-docker");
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
      .filter(([, service]) => networksOf(service).includes("acorn-edge-docker"));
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

// Security review L2: the web app and the API share acorn-platform with the edge, so the API trusts
// X-Forwarded-For from the edge's own address only, which Docker never hands out to another container.
describe("compose.production.yaml: the edge is the only trusted proxy (L2)", () => {
  const defaultOf = (value: string | undefined) => /^\$\{[A-Z_]+:-([^}]+)\}$/.exec(value ?? "")?.[1];
  const octets = (address: string) => address.split(".").map(Number);
  const inRange = (address: string, cidr: string) => {
    const [base = "", bits = "32"] = cidr.split("/");
    const toNumber = (value: string) => octets(value).reduce((sum, octet) => sum * 256 + octet, 0);
    const size = 2 ** (32 - Number(bits));
    return Math.floor(toNumber(address) / size) === Math.floor(toNumber(base) / size);
  };

  test("acorn-caddy has a fixed address in the subnet, outside the range Docker hands out", async () => {
    const compose = await read("compose.production.yaml");
    const caddy = compose.services["acorn-caddy"]?.networks;
    const fixed = Array.isArray(caddy) ? undefined : defaultOf(caddy?.["acorn-platform"]?.ipv4_address ?? undefined);
    const [config] = compose.networks["acorn-platform"]?.ipam?.config ?? [];
    const subnet = defaultOf(config?.subnet);
    const range = defaultOf(config?.ip_range);
    expect(fixed).toBe("172.30.250.2");
    expect(subnet).toBe("172.30.250.0/24");
    expect(range).toBeDefined();
    expect(inRange(fixed ?? "", subnet ?? "")).toBe(true);
    expect(inRange(fixed ?? "", range ?? "")).toBe(false);
    expect(compose.services["acorn-caddy"]?.networks).toHaveProperty(["acorn-platform", "ipv4_address"]);
  });

  test("the API trusts that address alone, not the subnet", async () => {
    const compose = await read("compose.production.yaml");
    const trusted = compose.services["api"]?.environment?.["ACORN_TRUSTED_PROXIES"];
    const caddy = compose.services["acorn-caddy"]?.networks;
    expect(trusted).toBe(Array.isArray(caddy) ? "" : caddy?.["acorn-platform"]?.ipv4_address);
    expect(defaultOf(trusted)).toBe("172.30.250.2");
  });
});
