// What tests/m4/run.ts hands the specs (M4_STATE, a JSON file in the run's directory), and the
// values the criteria share. Playwright restarts its worker after a failed test, so whatever one
// criterion leaves for the next ones goes through a file, never a module variable.
import { readFileSync, writeFileSync } from "node:fs";

export interface RunState {
  /** `https://acorn.m4.localhost:18681`, the web app through the installed edge. */
  webUrl: string;
  /** `https://api.acorn.m4.localhost:18681`. */
  apiUrl: string;
  /** Platform hostnames: `<resource>-<environment>-<project>.<baseDomain>`. */
  baseDomain: string;
  edgeHttpsPort: number;
  /** The owner bootstrap link install.sh printed (holds the one-time token). */
  bootstrapUrl: string;
  /** The run's control API (GitHub's side, Docker observations), see tests/m4/fakes.ts. */
  controlUrl: string;
  /** Screenshots, traces and the evidence lines of each criterion. */
  artifacts: string;
  sharedFile: string;
  githubUrl: string;
  oidcIssuer: string;
  node2: { host: string; httpsPort: number };
}

export function runState(): RunState {
  const file = process.env.M4_STATE;
  if (!file) throw new Error("M4_STATE is not set: run the acceptance with bun run test:acceptance:m4");
  return JSON.parse(readFileSync(file, "utf8")) as RunState;
}

/** Values one criterion leaves for the next ones (accounts, ids). */
export interface Shared {
  owner?: { email: string; password: string; name: string; totpSecret?: string };
  projectId?: string;
  projectSlug?: string;
  productionId?: string;
  resourceId?: string;
  resourceSlug?: string;
  nodeServerId?: string;
  /** Storage state of the owner's signed-in browser. */
  ownerStorage?: string;
  [key: string]: unknown;
}

export function shared(): Shared {
  try {
    return JSON.parse(readFileSync(runState().sharedFile, "utf8")) as Shared;
  } catch {
    return {};
  }
}

export function share(values: Partial<Shared>): Shared {
  const next = { ...shared(), ...values };
  writeFileSync(runState().sharedFile, JSON.stringify(next, null, 2), { mode: 0o600 });
  return next;
}
