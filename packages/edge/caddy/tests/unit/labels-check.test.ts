import { describe, expect, test } from "bun:test";
import { validationCaddyfile } from "@/labels-check";

// NTA-119: what `caddy validate` receives, rendered from one container's labels the way
// caddy-docker-proxy renders them.

describe("validation Caddyfile of a container's edge labels", () => {
  test("renders sites, matchers and nested directives, without tls nor the wildcard site", () => {
    const caddyfile = validationCaddyfile({
      caddy_0: "shop.acme.com, www.acme.com",
      "caddy_0.reverse_proxy": "{{upstreams 8080}}",
      "caddy_0.tls": "/data/acorn/certificates/x.crt /data/acorn/certificates/x.key",
      "caddy_0.@blocked.path_regexp": "^/admin",
      "caddy_0.respond": "@blocked 403",
      "caddy_0.header.X-Frame-Options": "DENY",
      "caddy_0.handle_path_1": "/api/*",
      "caddy_0.handle_path_1.respond": "ok",
      caddy_1: "*.client.neotamia.re",
      "caddy_1.handle": "@acorn-x",
      caddy_ingress_network: "acorn-n-1",
      "re.neotamia.acorn.managed": "true",
    });
    expect(caddyfile).toBe(
      [
        "http://acorn-validate-0.invalid {",
        "\t@blocked {",
        "\t\tpath_regexp ^/admin",
        "\t}",
        "\thandle_path /api/* {",
        "\t\trespond ok",
        "\t}",
        "\theader {",
        "\t\tX-Frame-Options DENY",
        "\t}",
        "\trespond @blocked 403",
        "\treverse_proxy 127.0.0.1:80",
        "}",
        "",
      ].join("\n")
    );
  });

  test("drops the ordering prefixes as caddy-docker-proxy does, so that allowlisted labels validate", () => {
    const caddyfile = validationCaddyfile({
      caddy: "shop.acme.com",
      "caddy.reverse_proxy": "{{upstreams 80}}",
      "caddy.1_uri": "strip_prefix /api",
      "caddy.2_uri": "replace /old/ /new/ 1",
      "caddy.@admin.0_path": "/admin*",
      "caddy.0_tls": "internal",
    });
    expect(caddyfile).toContain("\turi strip_prefix /api\n\turi replace /old/ /new/ 1\n");
    expect(caddyfile).toContain("\t@admin {\n\t\tpath /admin*\n\t}");
    expect(caddyfile).not.toContain("1_uri");
    expect(caddyfile).not.toContain("tls");
  });

  test("gives nothing to validate without a site of the container", () => {
    expect(validationCaddyfile({ caddy_1: "*.zone.test", "caddy_1.handle": "@m" })).toBe("");
    expect(validationCaddyfile({ other: "label" })).toBe("");
  });
});
