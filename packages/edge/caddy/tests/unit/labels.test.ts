import { describe, expect, test } from "bun:test";
import { manualCertificateRef, type EdgeLabelInput, type Issue } from "@neotamia/ntacorn-contracts";
import { createCaddyEdge, isReservedEdgeKey } from "@/index";
import { ALLOWED_CUSTOM_LABELS, BCRYPT_SECRET, labelInput } from "../fixtures";

const edge = createCaddyEdge();
const cloudflare = createCaddyEdge({ dnsProvider: "cloudflare", wildcardZones: ["client.neotamia.re"] });
const dnsContext = { dnsProvider: "cloudflare" as const, wildcardZone: "client.neotamia.re" };

function labels(input: EdgeLabelInput, provider = edge): Record<string, string> {
  const result = provider.labelsFor(input);
  if (!result.ok) throw new Error(`Unexpected issues: ${JSON.stringify(result.error)}`);
  return result.value;
}

function issues(input: EdgeLabelInput, provider = edge): Issue[] {
  const result = provider.labelsFor(input);
  if (result.ok) throw new Error(`Expected issues, got ${JSON.stringify(result.value)}`);
  return result.error;
}

const codes = (list: Issue[]): string[] => list.map(entry => entry.code);

const manualRoute = (manual?: { provider: string; key: string }) =>
  labelInput({
    domains: [
      {
        host: "shop.acme.com",
        origin: "custom",
        tls: "manual",
        ...(manual ? { manualCertificateRef: manual } : {}),
      },
    ],
  });

describe("labels per TLS strategy (spec 3.7)", () => {
  test("auto_http01 routes the host to the upstreams of the service port", () => {
    const input = labelInput({ domains: [{ host: "web-production-shop.ntacorn.localhost", origin: "platform" }] });
    expect(labels(input)).toEqual({
      caddy: "web-production-shop.ntacorn.localhost",
      "caddy.reverse_proxy": "{{upstreams 80}}",
    });
  });

  test("auto_dns01 adds the Cloudflare DNS challenge with the token placeholder", () => {
    const input = labelInput({ domains: [{ host: "api.acme.com", origin: "custom", tls: "auto_dns01" }] }, dnsContext);
    expect(labels(input, cloudflare)).toEqual({
      caddy: "api.acme.com",
      "caddy.reverse_proxy": "{{upstreams 80}}",
      "caddy.tls.dns": "cloudflare {env.CLOUDFLARE_API_TOKEN}",
    });
  });

  test("auto_dns01 needs a DNS provider in the context and on acorn-caddy", () => {
    const domains = [{ host: "api.acme.com", origin: "custom" as const, tls: "auto_dns01" as const }];
    expect(issues(labelInput({ domains }), cloudflare)).toEqual([
      { path: "/domains/0/tls", code: "VALIDATION_ERROR", message: "auto_dns01 requires a DNS provider" },
    ]);
    expect(issues(labelInput({ domains }, dnsContext), edge)).toEqual([
      { path: "/domains/0/tls", code: "VALIDATION_ERROR", message: "acorn-caddy is not configured for cloudflare DNS" },
    ]);
  });

  test("wildcard_dns01 joins the wildcard site declared on acorn-caddy with a host matcher", () => {
    const input = labelInput(
      {
        tlsDefault: "wildcard_dns01",
        domains: [
          { host: "web-production-shop.client.neotamia.re", origin: "platform" },
          { host: "api-production-shop.client.neotamia.re", origin: "platform" },
        ],
      },
      dnsContext
    );
    const result = labels(input, cloudflare);
    const matcher = result["caddy.handle"];
    expect(matcher).toMatch(/^@acorn-[0-9a-f]{64}$/);
    expect(result).toEqual({
      caddy: "*.client.neotamia.re",
      [`caddy.${matcher}.host`]: "web-production-shop.client.neotamia.re api-production-shop.client.neotamia.re",
      "caddy.handle": matcher ?? "",
      "caddy.handle.reverse_proxy": "{{upstreams 80}}",
    });
  });

  test("wildcard_dns01 matcher names never put `_<digits>` at the end", () => {
    // caddy-docker-proxy reads a trailing `_<digits>` as an ordering index and strips it.
    const input = labelInput(
      { tlsDefault: "wildcard_dns01", domains: [{ host: "web18.client.neotamia.re", origin: "platform" }] },
      dnsContext
    );
    const matcher = labels(input, cloudflare)["caddy.handle"] ?? "";
    expect(matcher).toStartWith("@acorn-");
    expect(matcher).not.toMatch(/_\d+$/);
  });

  test("wildcard_dns01 matcher names of two tenants do not collide (NTA-117)", () => {
    // Both hosts have the same 32-bit FNV-1a hash: merged under *.<zone> by caddy-docker-proxy,
    // the two tenants shared one matcher and one reverse_proxy, load balanced between them (checked
    // on a lab caddy-docker-proxy v2.13.1).
    const matcherOf = (host: string) =>
      labels(
        labelInput({ tlsDefault: "wildcard_dns01", domains: [{ host, origin: "platform" }] }, dnsContext),
        cloudflare
      )["caddy.handle"];
    const first = matcherOf("t439599.client.neotamia.re");
    const second = matcherOf("t622382.client.neotamia.re");
    expect(first).not.toBe(second);
  });

  test("wildcard_dns01 refuses an undeclared zone and a host deeper than one label", () => {
    const route = {
      tlsDefault: "wildcard_dns01" as const,
      domains: [{ host: "a.b.client.neotamia.re", origin: "platform" as const }],
    };
    expect(issues(labelInput(route, dnsContext), cloudflare)).toEqual([
      {
        path: "/domains/0/host",
        code: "VALIDATION_ERROR",
        message: "Host must be a direct subdomain of client.neotamia.re",
      },
    ]);
    const other = labelInput(route, { dnsProvider: "cloudflare", wildcardZone: "other.example" });
    expect(issues(other, cloudflare)[0]?.message).toBe(
      "The wildcard site *.other.example is not declared on acorn-caddy"
    );
    expect(issues(labelInput(route, { dnsProvider: "cloudflare" }), cloudflare)[0]?.message).toBe(
      "wildcard_dns01 requires a wildcard zone"
    );
  });

  test("manual serves the uploaded files with tls <cert> <key>, one site per certificate", () => {
    const one = manualCertificateRef("0194f0a0-1111-7000-8000-000000000001");
    const two = manualCertificateRef("0194f0a0-2222-7000-8000-000000000002");
    const input = labelInput({
      domains: [
        { host: "shop.acme.com", origin: "custom", tls: "manual", manualCertificateRef: one },
        { host: "www.acme.com", origin: "custom", tls: "manual", manualCertificateRef: one },
        { host: "shop.other.com", origin: "custom", tls: "manual", manualCertificateRef: two },
        {
          host: "old.acme.com",
          origin: "custom",
          tls: "manual",
          manualCertificateRef: one,
          redirectTo: "shop.acme.com",
        },
      ],
    });
    const dir = "/data/acorn/certificates";
    expect(labels(input)).toEqual({
      caddy_0: "shop.acme.com, www.acme.com",
      "caddy_0.reverse_proxy": "{{upstreams 80}}",
      "caddy_0.tls": `${dir}/${one.key}.crt ${dir}/${one.key}.key`,
      caddy_1: "shop.other.com",
      "caddy_1.reverse_proxy": "{{upstreams 80}}",
      "caddy_1.tls": `${dir}/${two.key}.crt ${dir}/${two.key}.key`,
      caddy_2: "old.acme.com",
      "caddy_2.redir": "https://shop.acme.com{uri} permanent",
      "caddy_2.tls": `${dir}/${one.key}.crt ${dir}/${one.key}.key`,
    });
  });

  test("manual needs a certificate uploaded to NTAcorn", () => {
    expect(issues(manualRoute())).toEqual([
      {
        path: "/domains/0/manualCertificateRef",
        code: "VALIDATION_ERROR",
        message: "manual TLS requires an uploaded certificate",
      },
    ]);
    expect(codes(issues(manualRoute({ provider: "env", key: "SHOP_CERT" })))).toEqual(["UNSUPPORTED"]);
    // The key becomes a file path on the edge: nothing but a certificate id.
    expect(codes(issues(manualRoute({ provider: "acorn-certificate", key: "../../etc/passwd" })))).toEqual([
      "UNSUPPORTED",
    ]);
  });

  test("off and platform_only serve plain HTTP", () => {
    const input = labelInput({
      domains: [
        { host: "plain.acme.com", origin: "custom", tls: "off" },
        { host: "legacy.acme.com", origin: "custom", tls: "platform_only" },
      ],
    });
    expect(labels(input)).toEqual({
      caddy_0: "http://plain.acme.com",
      "caddy_0.reverse_proxy": "{{upstreams 80}}",
      caddy_1: "http://legacy.acme.com",
      "caddy_1.reverse_proxy": "{{upstreams 80}}",
    });
  });

  test("platform_only redirects to the platform hostname when redirectTo is set", () => {
    const input = labelInput({
      domains: [
        { host: "web-production-shop.ntacorn.localhost", origin: "platform" },
        {
          host: "legacy.acme.com",
          origin: "custom",
          tls: "platform_only",
          redirectTo: "web-production-shop.ntacorn.localhost",
        },
      ],
    });
    expect(labels(input)).toEqual({
      caddy_0: "web-production-shop.ntacorn.localhost",
      "caddy_0.reverse_proxy": "{{upstreams 80}}",
      caddy_1: "http://legacy.acme.com",
      "caddy_1.redir": "https://web-production-shop.ntacorn.localhost{uri} permanent",
    });
  });
});

describe("sites, redirects and options", () => {
  test("hosts of the same strategy without redirect share one site block", () => {
    const input = labelInput({
      domains: [
        { host: "acme.com", origin: "custom", primary: true },
        { host: "acme.fr", origin: "custom" },
        { host: "www.acme.com", origin: "custom" },
      ],
    });
    expect(labels(input)).toEqual({
      caddy: "acme.com, acme.fr, www.acme.com",
      "caddy.reverse_proxy": "{{upstreams 80}}",
    });
  });

  test("other hosts get indexed sites, in the order of the route", () => {
    const input = labelInput(
      {
        domains: [
          { host: "acme.com", origin: "custom" },
          { host: "api.acme.com", origin: "custom", tls: "auto_dns01" },
          { host: "www.acme.com", origin: "custom", redirectTo: "acme.com" },
          { host: "acme.fr", origin: "custom" },
        ],
      },
      dnsContext
    );
    expect(labels(input, cloudflare)).toEqual({
      caddy_0: "acme.com, acme.fr",
      "caddy_0.reverse_proxy": "{{upstreams 80}}",
      caddy_1: "api.acme.com",
      "caddy_1.reverse_proxy": "{{upstreams 80}}",
      "caddy_1.tls.dns": "cloudflare {env.CLOUDFLARE_API_TOKEN}",
      caddy_2: "www.acme.com",
      "caddy_2.redir": "https://acme.com{uri} permanent",
    });
  });

  test("redirects are 301 by default and 302 when not permanent, towards the target's scheme", () => {
    const input = labelInput({
      domains: [
        { host: "plain.acme.com", origin: "custom", tls: "off" },
        { host: "old.acme.com", origin: "custom", redirectTo: "plain.acme.com", redirectPermanent: false },
      ],
    });
    expect(labels(input)).toMatchObject({ caddy_1: "old.acme.com", "caddy_1.redir": "http://plain.acme.com{uri} 302" });
  });

  test("a redirect inside the wildcard site gets its own matcher and handle", () => {
    const input = labelInput(
      {
        tlsDefault: "wildcard_dns01",
        domains: [
          { host: "web.client.neotamia.re", origin: "platform" },
          { host: "old.client.neotamia.re", origin: "platform", redirectTo: "web.client.neotamia.re" },
        ],
      },
      dnsContext
    );
    const result = labels(input, cloudflare);
    expect(result["caddy"]).toBe("*.client.neotamia.re");
    expect(result["caddy.handle_0.reverse_proxy"]).toBe("{{upstreams 80}}");
    expect(result["caddy.handle_1.redir"]).toBe("https://web.client.neotamia.re{uri} permanent");
    expect(result[`caddy.${result["caddy.handle_1"]}.host`]).toBe("old.client.neotamia.re");
    expect(result["caddy.handle_0"]).not.toBe(result["caddy.handle_1"]);
  });

  test("basic auth protects proxied sites, never redirects", () => {
    const input = labelInput({
      basicAuth: { user: "admin", passwordHash: BCRYPT_SECRET },
      domains: [
        { host: "acme.com", origin: "custom" },
        { host: "www.acme.com", origin: "custom", redirectTo: "acme.com" },
      ],
    });
    expect(labels(input)).toEqual({
      caddy_0: "acme.com",
      "caddy_0.basic_auth.admin": BCRYPT_SECRET,
      "caddy_0.reverse_proxy": "{{upstreams 80}}",
      caddy_1: "www.acme.com",
      "caddy_1.redir": "https://acme.com{uri} permanent",
    });
  });

  test("basic auth needs a bcrypt hash and a user usable as a label key", () => {
    const input = labelInput({
      basicAuth: { user: "ad.min", passwordHash: "clear-password" },
      domains: [{ host: "acme.com", origin: "custom" }],
    });
    expect(issues(input).map(entry => entry.path)).toEqual(["/basicAuth/user", "/basicAuth/passwordHash"]);
  });

  test("caddy_ingress_network names the resource network when the service has several", () => {
    const input = { ...labelInput({ domains: [{ host: "acme.com", origin: "custom" }] }), multiNetwork: true };
    expect(labels(input)["caddy_ingress_network"]).toBe(input.networkName);
    expect(labels({ ...input, multiNetwork: false })["caddy_ingress_network"]).toBeUndefined();
  });

  test("labels are sorted by key, so the same route always gives the same labels", () => {
    const input = labelInput({
      basicAuth: { user: "admin", passwordHash: BCRYPT_SECRET },
      domains: [{ host: "acme.com", origin: "custom" }],
      customLabels: { "caddy.encode": "gzip" },
    });
    const keys = Object.keys(labels(input));
    expect(keys).toEqual(keys.toSorted());
    expect(labels(input)).toEqual(labels(input));
  });

  test("invalid routes are refused with their path", () => {
    const duplicate = labelInput({
      domains: [
        { host: "acme.com", origin: "custom" },
        { host: "acme.com", origin: "custom" },
      ],
    });
    expect(codes(issues(duplicate))).toEqual(["DOMAIN_TAKEN"]);
    const loop = labelInput({
      domains: [
        { host: "a.acme.com", origin: "custom", redirectTo: "b.acme.com" },
        { host: "b.acme.com", origin: "custom", redirectTo: "a.acme.com" },
      ],
    });
    expect(codes(issues(loop))).toEqual(["REDIRECT_INVALID", "REDIRECT_INVALID"]);
    const port = labelInput({ servicePort: 0, domains: [{ host: "acme.com", origin: "custom" }] });
    expect(issues(port)[0]).toMatchObject({ path: "/servicePort", code: "VALIDATION_ERROR" });
  });
});

const route = (customLabels: Record<string, string>): EdgeLabelInput =>
  labelInput({
    basicAuth: { user: "admin", passwordHash: BCRYPT_SECRET },
    domains: [{ host: "acme.com", origin: "custom" }],
    customLabels,
  });

describe("user labels (Q11, allowlist)", () => {
  test.each(Object.entries(ALLOWED_CUSTOM_LABELS))("the allowlisted set %s is added as the user's", (_, custom) => {
    const plan = edge.explainLabels(route(custom));
    expect(plan.issues).toEqual([]);
    for (const [key, value] of Object.entries(custom)) {
      expect(plan.labels[key]).toBe(value);
      expect(plan.provenance[key]).toBe("user");
    }
    expect(plan.provenance["caddy.reverse_proxy"]).toBe("generated");
  });

  test.each([
    "caddy",
    "caddy_1",
    "caddy_ingress_network",
    "caddy.reverse_proxy",
    "caddy.reverse_proxy.lb_policy",
    "caddy.reverse_proxy_1",
    "caddy.tls",
    "caddy.tls.dns",
    "caddy.tls_internal",
    "caddy.handle.tls",
  ])("%s is reserved and raises EDGE_LABEL_CONFLICT", key => {
    expect(isReservedEdgeKey(key)).toBe(true);
    expect(issues(route({ [key]: "x" }))).toEqual([
      {
        path: `/customLabels/${key}`,
        code: "EDGE_LABEL_CONFLICT",
        message: `${key} is a routing key generated by NTAcorn`,
      },
    ]);
  });

  test.each([
    "caddy.forward_auth",
    "caddy.1_forward_auth",
    "caddy.handle_path.php_fastcgi",
    "caddy.templates",
    "caddy.handle_path.root",
    "caddy.route_1.fs",
    "caddy.log.output",
    "caddy.import",
    "caddy.invoke",
    "caddy.acme_server",
    "caddy.bind",
    "caddy.metrics",
    "caddy.not_a_directive",
  ])("%s is not on the allowlist and never reaches the labels", key => {
    const refused = issues(route({ [key]: "unix//var/run/docker.sock" }));
    expect(refused).toHaveLength(1);
    expect(refused[0]).toMatchObject({ path: `/customLabels/${key}`, code: "VALIDATION_ERROR" });
  });

  test("the generated basic auth and redirects cannot be replaced", () => {
    expect(issues(route({ "caddy.basic_auth.admin": BCRYPT_SECRET }))[0]?.code).toBe("VALIDATION_ERROR");
    const redirect = labelInput({
      domains: [
        { host: "acme.com", origin: "custom" },
        { host: "www.acme.com", origin: "custom", redirectTo: "acme.com" },
      ],
      customLabels: { "caddy_1.redir": "https://attacker.example{uri}" },
    });
    expect(issues(redirect)).toEqual([
      {
        path: "/customLabels/caddy_1.redir",
        code: "EDGE_LABEL_CONFLICT",
        message: "caddy_1.redir is a routing key generated by NTAcorn",
      },
    ]);
  });

  test("a redirect site has no upstream for header_up and header_down", () => {
    const input = labelInput({
      domains: [
        { host: "acme.com", origin: "custom" },
        { host: "www.acme.com", origin: "custom", redirectTo: "acme.com" },
      ],
      customLabels: { "caddy_1.reverse_proxy.header_up": "X-A b", "caddy_0.reverse_proxy.header_up": "X-A b" },
    });
    expect(issues(input)).toEqual([
      {
        path: "/customLabels/caddy_1.reverse_proxy.header_up",
        code: "EDGE_LABEL_CONFLICT",
        message: "caddy_1 redirects: it has no upstream for header_up or header_down",
      },
    ]);
  });

  test("a value cannot open or close a Caddyfile block", () => {
    for (const value of ["b } reverse_proxy x {", "{", "a}"])
      expect(issues(route({ "caddy.header.X-Test": value }))[0]?.code).toBe("VALIDATION_ERROR");
    expect(edge.explainLabels(route({ "caddy.header.X-Host": "{http.request.host} {uri}" })).issues).toEqual([]);
  });

  test("a site prefix the route does not generate is refused: it would become global options", () => {
    expect(issues(route({ "caddy_7.header.X-A": "b" }))).toEqual([
      {
        path: "/customLabels/caddy_7.header.X-A",
        code: "EDGE_LABEL_CONFLICT",
        message: "caddy_7 is not a site generated for this route",
      },
    ]);
    expect(issues(route({ "caddy_7.email": "someone@example.com" }))[0]?.code).toBe("VALIDATION_ERROR");
  });

  test("the shared wildcard site cannot take user labels", () => {
    const input = labelInput(
      {
        tlsDefault: "wildcard_dns01",
        domains: [{ host: "web.client.neotamia.re", origin: "platform" }],
        customLabels: { "caddy.encode": "gzip" },
      },
      dnsContext
    );
    expect(issues(input, cloudflare)[0]?.message).toBe("caddy is the shared wildcard site of the zone");
  });

  test("templates, secret placeholders and control characters are refused in values", () => {
    for (const value of [
      '{{env "CLOUDFLARE_API_TOKEN"}}',
      "{env.CLOUDFLARE_API_TOKEN}",
      "{$HOME}",
      "{file./etc/x}",
      "a\nb",
    ])
      expect(issues(route({ "caddy.header.X-Test": value }))[0]?.code).toBe("VALIDATION_ERROR");
    expect(edge.explainLabels(route({ "caddy.header.X-Path": "{uri}" })).issues).toEqual([]);
  });

  test("keys outside the caddy namespace are refused", () => {
    expect(issues(route({ "re.neotamia.acorn.managed": "false" }))[0]?.code).toBe("VALIDATION_ERROR");
    expect(isReservedEdgeKey("caddy.encode")).toBe(false);
  });
});

describe("createCaddyEdge", () => {
  test("defaults to acorn-caddy on acorn-platform", () => {
    expect(edge).toMatchObject({ kind: "caddy", containerName: "acorn-caddy", platformNetwork: "acorn-platform" });
    expect(createCaddyEdge({ containerName: "edge-test" }).containerName).toBe("edge-test");
  });

  test("validateRoute checks a route against what acorn-caddy supports", () => {
    expect(edge.validateRoute({ servicePort: 80, domains: [{ host: "acme.com", origin: "custom" }] })).toEqual([]);
    const wildcard = {
      servicePort: 80,
      tlsDefault: "wildcard_dns01" as const,
      domains: [{ host: "web.client.neotamia.re", origin: "platform" as const }],
    };
    expect(cloudflare.validateRoute(wildcard)).toEqual([]);
    expect(codes(edge.validateRoute(wildcard))).toEqual(["VALIDATION_ERROR", "VALIDATION_ERROR"]);
  });

  test("the edge container declares one wildcard site per zone", () => {
    expect(cloudflare.containerLabels()).toEqual({
      caddy_0: "*.client.neotamia.re",
      "caddy_0.tls.dns": "cloudflare {env.CLOUDFLARE_API_TOKEN}",
    });
    expect(edge.containerLabels()).toEqual({});
  });

  test("refuses wildcard zones without a DNS provider, and invalid zones", () => {
    expect(() => createCaddyEdge({ wildcardZones: ["client.neotamia.re"] })).toThrow("require a DNS provider");
    expect(() => createCaddyEdge({ dnsProvider: "cloudflare", wildcardZones: ["*.bad"] })).toThrow("Invalid");
  });
});
