import { describe, expect, test } from "bun:test";
import {
  AcornError,
  builtImageTag,
  type DeploymentSpec,
  type EdgeLabeler,
  type EmittedSecrets,
} from "@neotamia/ntacorn-contracts";
import { createComposeEmitter, serializeCompose, type ComposeFile } from "@/index";
import { CASE_SECRETS, CASES } from "./cases";
import { DEPLOYMENT_ID, ENVIRONMENT_NETWORK, IDS, createFakeEdge, recordingEdge, whoamiSpec } from "./support";

const emitter = createComposeEmitter();
const emit = (spec: DeploymentSpec, edge: EdgeLabeler = createFakeEdge(), secrets?: EmittedSecrets): ComposeFile =>
  emitter.emit(spec, { edge, secrets });

function caught(run: () => unknown): AcornError {
  try {
    run();
  } catch (error) {
    if (error instanceof AcornError) return error;
    throw error;
  }
  throw new Error("Expected an AcornError");
}

/** Same object, keys inserted in reverse order at every level. */
function reversed<T>(value: T): T {
  if (Array.isArray(value)) return value.map(reversed) as T;
  if (value !== null && typeof value === "object")
    return Object.fromEntries(
      Object.entries(value)
        .toReversed()
        .map(([key, entry]) => [key, reversed(entry)])
    ) as T;
  return value;
}

describe("createComposeEmitter", () => {
  test("declares the compose format", () => {
    expect(emitter.format).toBe("compose");
  });

  test("is deterministic, whatever the key order of the spec", () => {
    for (const [name, spec] of Object.entries(CASES)) {
      const secrets = CASE_SECRETS[name];
      const first = serializeCompose(emit(spec(), undefined, secrets));
      expect(serializeCompose(emit(spec(), undefined, secrets))).toBe(first);
      expect(serializeCompose(emit(reversed(spec()), undefined, secrets))).toBe(first);
    }
  });

  test("never publishes a port on the host (I11)", () => {
    for (const [name, spec] of Object.entries(CASES)) {
      const file = emit(spec(), undefined, CASE_SECRETS[name]);
      for (const service of Object.values(file.services)) expect(service).not.toHaveProperty("ports");
      expect(serializeCompose(file)).not.toMatch(/^\s*ports:/m);
    }
  });

  test("declares every network and volume external, with its Docker name", () => {
    const file = emit(CASES.volume!());
    expect(file.name).toBe(`acorn-r-${IDS.resourceId.replaceAll("-", "")}`);
    expect(file.networks).toEqual({ app: { external: true, name: ENVIRONMENT_NETWORK } });
    expect(file.volumes).toEqual({
      data: { external: true, name: `acorn-v-${IDS.resourceId.replaceAll("-", "")}-data` },
    });
    expect(file.services.web?.volumes).toEqual([{ type: "volume", source: "data", target: "/data" }]);
  });

  test("gives no edge label to a service that is not exposed (I10)", () => {
    const edge = recordingEdge();
    const file = emit(CASES["not-exposed"]!(), edge);
    expect(edge.inputs).toHaveLength(0);
    expect(Object.keys(file.services.web?.labels ?? {}).every(key => key.startsWith("re.neotamia.acorn."))).toBe(true);
  });

  test("asks the edge for labels on the service network, with resolved TLS", () => {
    const edge = recordingEdge();
    emit(CASES["exposed-multi-domain"]!(), edge);
    expect(edge.inputs).toHaveLength(1);
    const input = edge.inputs[0]!;
    expect(input.networkName).toBe(ENVIRONMENT_NETWORK);
    expect(input.multiNetwork).toBe(false);
    expect(input.service.key).toBe("web");
    expect(input.tlsContext).toEqual({
      strategies: {
        "web-production-shop.ntacorn.localhost": "auto_http01",
        "shop.example.com": "auto_http01",
        "www.shop.example.com": "auto_http01",
      },
      dnsProvider: "none",
      wildcardZone: undefined,
    });
  });

  test("keeps the domain's own TLS strategy, then the route default", () => {
    const edge = recordingEdge();
    const spec = whoamiSpec();
    spec.services[0]!.edge!.tlsDefault = "off";
    spec.services[0]!.edge!.domains.push({ host: "shop.example.com", origin: "custom", tls: "platform_only" });
    emit(spec, edge);
    expect(edge.inputs[0]?.tlsContext.strategies).toEqual({
      "web-production-shop.ntacorn.localhost": "off",
      "shop.example.com": "platform_only",
    });
  });

  test("tells the edge when the service joins several networks, naming the first one", () => {
    const edge = recordingEdge();
    emit(CASES["multi-network"]!(), edge);
    expect(edge.inputs[0]?.multiNetwork).toBe(true);
    expect(edge.inputs[0]?.networkName).toBe(ENVIRONMENT_NETWORK);
  });

  test("merges the edge labels under the service labels (Q11)", () => {
    const spec = whoamiSpec();
    spec.services[0]!.labels["caddy.header"] = "user";
    const edge: EdgeLabeler = {
      labelsFor: () => ({
        ok: true,
        value: { caddy: "web.example.com", "caddy.header": "edge", "re.neotamia.acorn.managed": "false" },
      }),
    };
    const labels = emit(spec, edge).services.web?.labels;
    expect(labels?.caddy).toBe("web.example.com");
    expect(labels?.["caddy.header"]).toBe("user");
    expect(labels?.["re.neotamia.acorn.managed"]).toBe("true");
  });

  test("turns edge issues into an AcornError with their code", () => {
    const edge: EdgeLabeler = {
      labelsFor: () => ({
        ok: false,
        error: [{ path: "/labels/caddy", code: "EDGE_LABEL_CONFLICT", message: "Reserved", severity: "error" }],
      }),
    };
    const error = caught(() => emit(whoamiSpec(), edge));
    expect(error.code).toBe("EDGE_LABEL_CONFLICT");
    expect(error.details).toEqual({ service: "web", issues: 1, path: "/labels/caddy" });
  });

  test("injects env secrets in the environment and mounts file secrets from the tmpfs (M5-A)", () => {
    const spec = CASES.secrets!();
    const file = emit(spec, undefined, CASE_SECRETS.secrets);
    expect(file.services.web?.environment?.API_KEY).toBe("test-api-key-$1");
    expect(file.services.web?.secrets).toEqual([{ source: "DB_PASSWORD", target: "/run/secrets/db-password" }]);
    expect(file.secrets).toEqual({ DB_PASSWORD: { file: CASE_SECRETS.secrets!.files.DB_PASSWORD! } });
    // The reference never reaches the file, only the value of an env target.
    expect(serializeCompose(file)).not.toContain("environment/");
  });

  test("injects the env secrets of an M1 spec, kept in the service env", () => {
    const spec = whoamiSpec();
    spec.services[0]!.env.push({ name: "TOKEN", secretRef: { provider: "vault", key: "shop/token-value" } });
    const file = emit(spec, undefined, { values: { TOKEN: "m1-token-value" }, files: {} });
    expect(file.services.web?.environment?.TOKEN).toBe("m1-token-value");
  });

  test("refuses a secret it was not given, without naming its reference", () => {
    const spec = whoamiSpec();
    spec.services[0]!.env.push({ name: "TOKEN", secretRef: { provider: "vault", key: "shop/token-value" } });
    const error = caught(() => emit(spec));
    expect(error.code).toBe("SECRET_NOT_FOUND");
    expect(error.message).not.toContain("shop/token-value");
    expect(JSON.stringify(error.details)).not.toContain("vault");
    expect(caught(() => emit(CASES.secrets!(), undefined, { values: { API_KEY: "x" }, files: {} })).code).toBe(
      "SECRET_NOT_FOUND"
    );
  });

  test("refuses an inconsistent spec", () => {
    const spec = whoamiSpec();
    spec.services[0]!.networks[0]!.key = "missing";
    const error = caught(() => emit(spec));
    expect(error.code).toBe("VALIDATION_ERROR");
    expect(error.details?.path).toBe("/services/0/networks/0/key");
  });

  test("emits a healthcheck for command checks only, with the default timing", () => {
    const spec = whoamiSpec();
    spec.services[0]!.healthCheck = { type: "command", command: ["true"] };
    expect(emit(spec).services.web?.healthcheck).toEqual({
      test: ["CMD", "true"],
      interval: "10s",
      timeout: "5s",
      start_period: "10s",
      retries: 3,
    });
    spec.services[0]!.healthCheck = { type: "http", path: "/health" };
    expect(emit(spec).services.web).not.toHaveProperty("healthcheck");
    spec.services[0]!.healthCheck = { type: "tcp", port: 80 };
    expect(emit(spec).services.web).not.toHaveProperty("healthcheck");
  });

  test("emits only the limits that are set", () => {
    const spec = whoamiSpec();
    spec.services[0]!.limits = { memoryMb: 64 };
    expect(emit(spec).services.web?.deploy).toEqual({ resources: { limits: { memory: "64M" } } });
    spec.services[0]!.limits = {};
    expect(emit(spec).services.web).not.toHaveProperty("deploy");
  });

  test("pins registry images to their digest, not local builds", () => {
    const spec = whoamiSpec();
    const service = spec.services[0]!;
    const digest = `sha256:${"a".repeat(64)}`;
    service.image = { ref: "traefik/whoami:v1.10" };
    expect(emit(spec).services.web?.image).toBe("traefik/whoami:v1.10");
    service.image = { ref: "traefik/whoami:v1.10", digest };
    expect(emit(spec).services.web?.image).toBe(`traefik/whoami:v1.10@${digest}`);
    service.image = { ref: `traefik/whoami@${digest}`, digest };
    expect(emit(spec).services.web?.image).toBe(`traefik/whoami@${digest}`);
    const local = builtImageTag(IDS.resourceId, DEPLOYMENT_ID);
    service.image = { ref: local, digest };
    expect(emit(spec).services.web?.image).toBe(local);
  });

  test("exposes each internal port once, in numeric order", () => {
    const spec = whoamiSpec();
    spec.services[0]!.ports.push(
      { name: "metrics", containerPort: 9100, protocol: "http" },
      { name: "admin", containerPort: 8080, protocol: "tcp" },
      { name: "alt", containerPort: 80, protocol: "tcp" }
    );
    expect(emit(spec).services.web?.expose).toEqual(["80", "8080", "9100"]);
  });
});

describe("serializeCompose", () => {
  test("sorts keys at every level and keeps array order", () => {
    const file: ComposeFile = {
      name: "acorn-r-x",
      services: { web: { image: "a", command: ["z", "a"], networks: { b: {}, a: {} }, labels: { z: "1", a: "2" } } },
      networks: { b: { external: true, name: "nb" }, a: { external: true, name: "na" } },
    };
    expect(serializeCompose(file)).toBe(
      [
        "name: acorn-r-x",
        "networks:",
        "  a:",
        "    external: true",
        "    name: na",
        "  b:",
        "    external: true",
        "    name: nb",
        "services:",
        "  web:",
        "    command:",
        "      - z",
        "      - a",
        "    image: a",
        "    labels:",
        '      a: "2"',
        '      z: "1"',
        "    networks:",
        "      a: {}",
        "      b: {}",
        "",
      ].join("\n")
    );
  });

  test("escapes every $ of every value for Compose interpolation", () => {
    const file: ComposeFile = {
      name: "acorn-r-x",
      services: {
        web: {
          image: "a",
          command: ["echo", "$HOME"],
          environment: { PRICE: "${A:-$5}" },
          networks: { app: {} },
          labels: { "caddy.basic_auth.admin": "$2a$14$hash" },
        },
      },
      networks: { app: { external: true, name: "n" } },
    };
    const parsed = Bun.YAML.parse(serializeCompose(file)) as ComposeFile;
    expect(parsed.services.web?.command).toEqual(["echo", "$$HOME"]);
    expect(parsed.services.web?.environment).toEqual({ PRICE: "$${A:-$$5}" });
    expect(parsed.services.web?.labels).toEqual({ "caddy.basic_auth.admin": "$$2a$$14$$hash" });
  });

  test("round-trips through YAML without changing a value's type", () => {
    const file = emit(CASES["command-and-variables"]!());
    expect(Bun.YAML.parse(serializeCompose(file))).toEqual(JSON.parse(JSON.stringify(file)));
  });
});
