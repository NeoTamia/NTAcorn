// Criterion 8 of the M5 acceptance (tests/m5/run.ts): the M1 acceptance in full (its own `bun run
// check` and the integration tests), then the M2, M3 and M4 acceptances with --skip-checks, each with
// its report kept in the evidence. They run after the M5 world is removed, one after the other, in
// Compose projects <project>-m1*, -m2*, -m3* and -m4*, on ports chosen for lot AF
// (docs/acceptance-m5.md): away from the lots still running (AD: 55620, 56540, 18740 to 18744).
// Each port moves with an M5_M<n>_* variable named after the acceptance's own.
import { join } from "node:path";
import { exec, lines, quiet, type Report } from "../poc/harness";

const env = process.env;

/** `M5_M2_AGENT_PORT` moves `M2_AGENT_PORT` of the M2 run, and so on. */
function ports(milestone: string, prefix: string, defaults: Record<string, string>): Record<string, string> {
  return Object.fromEntries(
    Object.entries(defaults).map(([name, value]) => [
      `${prefix}${name}`,
      env[`M5_${milestone}_${prefix}${name}`] ?? value,
    ])
  );
}

export async function nonRegression(
  report: Report,
  options: { skipChecks: boolean; artifacts: string; project: string }
): Promise<void> {
  const { artifacts, project } = options;
  await report.criterion(
    8,
    "Non-regression: the M1 to M4 acceptances, bun run check and the integration tests",
    async evidence => {
      if (options.skipChecks) {
        evidence.push("--skip-checks: CI runs bun run check and the M1 to M4 acceptances in their own jobs");
        return "SKIPPED";
      }
      const short = project.replace(/^ntacorn-/, "");
      const m1Caddy = `${project}-m1/acorn-caddy:local`;
      const runs: [string, string[], Record<string, string>][] = [
        [
          "M1",
          ["bun", "run", "test:acceptance", "--report", join(artifacts, "m1-report.md")],
          {
            POC_COMPOSE_PROJECT: `${project}-m1`,
            POC_EDGE_COMPOSE_PROJECT: `${project}-m1-edge`,
            ...ports("M1", "POC_", { POSTGRES_PORT: "55641", REDIS_PORT: "56561", API_PORT: "18780" }),
            ...ports("M1", "ACORN_", { EDGE_HTTP_PORT: "18781", EDGE_HTTPS_PORT: "18782" }),
            ACORN_EDGE_CONTAINER: `acorn-caddy-${short}-m1`,
            ACORN_PLATFORM_NETWORK: `acorn-platform-${short}-m1`,
            ACORN_CADDY_IMAGE: m1Caddy,
          },
        ],
        [
          "M2",
          ["bun", "run", "test:acceptance:m2", "--skip-checks", "--report", join(artifacts, "m2-report.md")],
          {
            M2_COMPOSE_PROJECT: `${project}-m2`,
            M2_EDGE_COMPOSE_PROJECT: `${project}-m2-edge`,
            M2_NODE_COMPOSE_PROJECT: `${project}-m2-node2`,
            M2_NODE_CONTAINER: `${project}-m2-node2`,
            ...ports("M2", "M2_", {
              POSTGRES_PORT: "18783",
              REDIS_PORT: "18784",
              API_PORT: "18785",
              AGENT_PORT: "18786",
              NODE_HTTP_PORT: "18787",
              NODE_HTTPS_PORT: "18788",
              EDGE_HTTP_PORT: "18789",
              EDGE_HTTPS_PORT: "18790",
            }),
            M2_EDGE_CONTAINER: `acorn-caddy-${short}-m2`,
            M2_PLATFORM_NETWORK: `acorn-platform-${short}-m2`,
          },
        ],
        [
          "M3",
          ["bun", "run", "test:acceptance:m3", "--skip-checks", "--report", join(artifacts, "m3-report.md")],
          {
            M3_COMPOSE_PROJECT: `${project}-m3`,
            ...ports("M3", "M3_", {
              POSTGRES_PORT: "55642",
              REDIS_PORT: "56562",
              API_PORT: "18791",
              GITHUB_PORT: "18792",
              EDGE_HTTP_PORT: "18793",
              EDGE_HTTPS_PORT: "18794",
            }),
            M3_EDGE_CONTAINER: `acorn-caddy-${short}-m3`,
            M3_PLATFORM_NETWORK: `acorn-platform-${short}-m3`,
          },
        ],
        [
          "M4",
          [
            "bun",
            "run",
            "test:acceptance:m4",
            "--skip-checks",
            "--report",
            join(artifacts, "m4-report.md"),
            "--artifacts",
            join(artifacts, "m4"),
          ],
          {
            M4_COMPOSE_PROJECT: `${project}-m4`,
            ...ports("M4", "M4_", {
              EDGE_HTTP_PORT: "18795",
              EDGE_HTTPS_PORT: "18796",
              AGENT_PORT: "18797",
              NODE_HTTP_PORT: "18798",
              NODE_HTTPS_PORT: "18799",
              GITHUB_PORT: "18800",
              OIDC_PORT: "18801",
              CONTROL_PORT: "18802",
            }),
          },
        ],
      ];
      const failures: string[] = [];
      for (const [name, command, runEnv] of runs) {
        const started = Date.now();
        console.info(`\n[8] ${command.join(" ")}`);
        // Sequential: they drive Turbo over the whole repository and Docker.
        // oxlint-disable-next-line no-await-in-loop
        const result = await exec(command, { env: runEnv });
        // oxlint-disable-next-line no-await-in-loop
        await Bun.write(join(artifacts, `criterion-8-${name}.log`), `${result.stdout}\n${result.stderr}`);
        for (const row of lines(result.stdout).filter(line => /^\| \d /.test(line))) evidence.push(`${name} ${row}`);
        const seconds = Math.round((Date.now() - started) / 1000);
        if (result.code === 0) evidence.push(`${command.slice(1, 3).join(" ")}: exit 0 in ${seconds} s`);
        else
          failures.push(
            `${command.slice(1, 3).join(" ")} exited ${result.code} after ${seconds} s (report ${name.toLowerCase()}-report.md)`
          );
      }
      // The M1 acceptance builds its edge image under this name and leaves it.
      await quiet(["docker", "image", "rm", m1Caddy]);
      if (failures.length > 0) throw new Error(failures.join("; "));
    }
  );
}
