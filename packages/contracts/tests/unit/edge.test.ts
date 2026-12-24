import { describe, expect, test } from "bun:test";
import { Value } from "typebox/value";
import {
  DomainAttachmentSchema,
  EdgeRouteSpecSchema,
  getPrimaryHost,
  isDirectSubdomain,
  resolveTlsContext,
  resolveTlsStrategy,
  validateEdgeRoute,
  validateRedirects,
  type EdgeRouteSpec,
  type TlsResolutionContext,
} from "@/edge";

const cloudflare: TlsResolutionContext = {
  instance: { strategy: "auto_http01", dnsProvider: "cloudflare", wildcardZone: "client.neotamia.re" },
};

// Fixtures modelled on the NTA-78 examples.
const examples: Record<string, EdgeRouteSpec> = {
  customerCname: {
    servicePort: 3000,
    domains: [
      { host: "shop-production-acme.client.neotamia.re", origin: "platform" },
      { host: "www.acme.com", origin: "custom", primary: true, tls: "auto_http01" },
    ],
  },
  platformWildcard: {
    servicePort: 80,
    tlsDefault: "wildcard_dns01",
    domains: [{ host: "web-production-shop.client.neotamia.re", origin: "platform" }],
  },
  multiDomain: {
    servicePort: 8080,
    domains: [
      { host: "acme.com", origin: "custom", primary: true },
      { host: "acme.fr", origin: "custom" },
      { host: "api.acme.com", origin: "custom", tls: "auto_dns01" },
    ],
  },
  redirect: {
    servicePort: 80,
    domains: [
      { host: "acme.com", origin: "custom", primary: true },
      { host: "www.acme.com", origin: "custom", redirectTo: "acme.com", redirectPermanent: true },
    ],
  },
};

describe("NTA-78 examples", () => {
  test.each(Object.entries(examples))("%s is valid", (_, route) => {
    expect(Value.Check(EdgeRouteSpecSchema, route)).toBe(true);
    expect(validateEdgeRoute(route, cloudflare)).toEqual([]);
  });
});

describe("domain attachment schema", () => {
  test("defaults redirectPermanent to true and rejects unknown fields", () => {
    expect(Value.Default(DomainAttachmentSchema, { host: "a.com", origin: "custom" })).toMatchObject({
      redirectPermanent: true,
    });
    expect(Value.Check(DomainAttachmentSchema, { host: "a.com", origin: "custom", cert: "x" })).toBe(false);
    expect(Value.Check(DomainAttachmentSchema, { host: "*.a.com", origin: "custom" })).toBe(false);
  });
});

describe("validateEdgeRoute", () => {
  const route = (domains: EdgeRouteSpec["domains"], extra: Partial<EdgeRouteSpec> = {}): EdgeRouteSpec => ({
    servicePort: 80,
    domains,
    ...extra,
  });

  test("rejects duplicate hosts and more than one primary", () => {
    const issues = validateEdgeRoute(
      route([
        { host: "a.com", origin: "custom", primary: true },
        { host: "a.com", origin: "custom", primary: true },
      ])
    );
    expect(issues.map(entry => entry.code)).toEqual(["DOMAIN_TAKEN", "PRIMARY_DOMAIN_CONFLICT"]);
  });

  test("rejects wildcard hosts", () => {
    expect(validateEdgeRoute(route([{ host: "*.a.com", origin: "custom" }]))[0]?.message).toContain("Wildcard");
  });

  test("requires a DNS provider for DNS-01 strategies", () => {
    const issues = validateEdgeRoute(route([{ host: "a.com", origin: "custom", tls: "auto_dns01" }]));
    expect(issues).toEqual([expect.objectContaining({ path: "/domains/0/tls" })]);
    expect(
      validateEdgeRoute(route([{ host: "a.com", origin: "custom", tls: "auto_dns01" }]), {
        project: { strategy: "off", dnsProvider: "none" },
      })
    ).toHaveLength(1);
  });

  test("a wildcard covers a single label of its zone", () => {
    const wildcard = (host: string) => route([{ host, origin: "platform", tls: "wildcard_dns01" }]);
    expect(validateEdgeRoute(wildcard("web.client.neotamia.re"), cloudflare)).toEqual([]);
    expect(validateEdgeRoute(wildcard("a.web.client.neotamia.re"), cloudflare)[0]?.path).toBe("/domains/0/host");
    expect(validateEdgeRoute(wildcard("web.other.re"), cloudflare)).toHaveLength(1);
    expect(
      validateEdgeRoute(wildcard("web.client.neotamia.re"), {
        instance: { strategy: "off", dnsProvider: "cloudflare" },
      })
    ).toEqual([expect.objectContaining({ message: "wildcard_dns01 requires a wildcard zone" })]);
    expect(isDirectSubdomain("client.neotamia.re", "client.neotamia.re")).toBe(false);
  });

  test("manual TLS requires a certificate reference", () => {
    expect(validateEdgeRoute(route([{ host: "a.com", origin: "custom", tls: "manual" }]))).toHaveLength(1);
    expect(
      validateEdgeRoute(
        route([
          { host: "a.com", origin: "custom", tls: "manual", manualCertificateRef: { provider: "file", key: "a" } },
        ])
      )
    ).toEqual([]);
  });
});

describe("redirects (I9)", () => {
  const codes = (domains: EdgeRouteSpec["domains"]) => validateRedirects({ domains }).map(entry => entry.path);

  test("rejects self redirects, unknown targets, chains and loops", () => {
    expect(codes([{ host: "a.com", origin: "custom", redirectTo: "a.com" }])).toEqual(["/domains/0/redirectTo"]);
    expect(codes([{ host: "a.com", origin: "custom", redirectTo: "b.com" }])).toEqual(["/domains/0/redirectTo"]);
    expect(
      codes([
        { host: "a.com", origin: "custom", redirectTo: "b.com" },
        { host: "b.com", origin: "custom", redirectTo: "c.com" },
        { host: "c.com", origin: "custom" },
      ])
    ).toEqual(["/domains/0/redirectTo"]);
    expect(
      codes([
        { host: "a.com", origin: "custom", redirectTo: "b.com" },
        { host: "b.com", origin: "custom", redirectTo: "a.com" },
      ])
    ).toEqual(["/domains/0/redirectTo", "/domains/1/redirectTo"]);
  });
});

describe("TLS inheritance: domain > environment > project > instance", () => {
  const instance = { strategy: "auto_http01" as const };
  const project = { strategy: "auto_dns01" as const };
  const environment = { strategy: "off" as const };

  test("each level wins over the more general ones", () => {
    expect(resolveTlsStrategy({ tls: "manual" }, environment, project, instance)).toBe("manual");
    expect(resolveTlsStrategy({}, environment, project, instance)).toBe("off");
    expect(resolveTlsStrategy({}, undefined, project, instance)).toBe("auto_dns01");
    expect(resolveTlsStrategy({}, undefined, undefined, instance)).toBe("auto_http01");
    expect(resolveTlsStrategy({})).toBe("auto_http01");
  });

  test("resolves the DNS settings independently, most specific first", () => {
    const resolved = resolveTlsContext(
      { servicePort: 80, domains: [{ host: "a.com", origin: "custom" }] },
      { environment: { strategy: "off" }, project: { strategy: "auto_http01", dnsProvider: "cloudflare" }, instance }
    );
    expect(resolved).toEqual({ strategies: { "a.com": "off" }, dnsProvider: "cloudflare", wildcardZone: undefined });
  });

  test("the route default applies before the inherited levels", () => {
    const resolved = resolveTlsContext(
      { servicePort: 80, tlsDefault: "platform_only", domains: [{ host: "a.com", origin: "custom" }] },
      { environment }
    );
    expect(resolved.strategies["a.com"]).toBe("platform_only");
  });
});

describe("getPrimaryHost", () => {
  test("prefers primary, then platform, then the first domain", () => {
    expect(getPrimaryHost(examples.customerCname!)).toBe("www.acme.com");
    expect(
      getPrimaryHost({
        domains: [
          { host: "b.com", origin: "custom" },
          { host: "p.base.re", origin: "platform" },
        ],
      })
    ).toBe("p.base.re");
    expect(getPrimaryHost({ domains: [{ host: "b.com", origin: "custom" }] })).toBe("b.com");
  });
});
