import type { DeploymentSpec } from "@neotamia/ntacorn-contracts";
import { whoamiSpec, withSecondNetwork, withVolume } from "./support";

function edit(spec: DeploymentSpec, change: (service: DeploymentSpec["services"][number]) => void): DeploymentSpec {
  const next = structuredClone(spec);
  for (const service of next.services) change(service);
  return next;
}

/** bcrypt of "hiccup", the example of Caddy's basic_auth documentation. */
export const BCRYPT_HASH = "$2a$14$Zkx19XLiW6VYouLHR5NmfOFU0z2GTNmpkT/5qqR7hx4IjWJPDhjvG";

/** One golden file per case, in tests/fixtures/compose/<name>.yaml. */
export const CASES: Record<string, () => DeploymentSpec> = {
  "exposed-single-domain": () => whoamiSpec(),
  "exposed-multi-domain": () =>
    edit(whoamiSpec(), service => {
      service.edge?.domains.push(
        { host: "shop.example.com", origin: "custom", primary: true, tls: "auto_http01" },
        { host: "www.shop.example.com", origin: "custom", redirectTo: "shop.example.com" }
      );
    }),
  "not-exposed": () =>
    whoamiSpec({
      resource: {
        type: "application",
        source: { kind: "image", image: "traefik/whoami" },
        ports: [{ name: "http", containerPort: 80, protocol: "http" }],
      },
    }),
  "project-scope": () => whoamiSpec({ config: { networkScope: "project" } }),
  "multi-network": () => withSecondNetwork(whoamiSpec()),
  limits: () =>
    edit(whoamiSpec(), service => {
      service.limits = { cpus: 0.5, memoryMb: 256 };
    }),
  "healthcheck-command": () =>
    edit(whoamiSpec(), service => {
      service.healthCheck = { type: "command", command: ["/whoami", "--help"], interval: "30s", retries: 5 };
    }),
  "basic-auth": () =>
    edit(whoamiSpec(), service => {
      if (service.edge) service.edge.basicAuth = { user: "admin", passwordHash: BCRYPT_HASH };
      service.command = ["--name", "$HOSTNAME"];
      service.env.push({ name: "PRICE", value: "$5 or ${CURRENCY}" });
      service.env.sort((a, b) => a.name.localeCompare(b.name));
    }),
  volume: () => withVolume(whoamiSpec()),
  "command-and-variables": () =>
    edit(whoamiSpec(), service => {
      service.command = ["--port", "80", "--verbose"];
      service.env = [
        { name: "ACORN_DEPLOYMENT_ID", value: "0194d1a0-0000-7000-8000-000000000005" },
        { name: "ACORN_REVISION", value: "1" },
        { name: "FEATURE_FLAG", value: "true" },
        { name: "GREETING", value: "hello: world" },
        { name: "WORKERS", value: "4" },
      ];
    }),
};
