// The specs' side of the run's control API (tests/m4/fakes.ts startControl): what GitHub, a CI or an
// operator on node 2 does, and Docker observations of the two hosts. NTAcorn itself is only driven
// through the browser.
import { appendFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "@playwright/test";
import { runState } from "./state";

async function call<T>(name: string, args: Record<string, unknown> = {}): Promise<T> {
  // One connection per call: a pooled keep-alive socket the server closed during a long step
  // (a build) would fail the next call with ECONNRESET.
  const response = await fetch(`${runState().controlUrl}/${name}`, {
    method: "POST",
    headers: { "content-type": "application/json", connection: "close" },
    body: JSON.stringify(args),
    keepalive: false,
  });
  const body = (await response.json()) as { result?: T; error?: string };
  if (!response.ok) throw new Error(`control ${name}: ${body.error ?? response.status}`);
  return body.result as T;
}

export interface Delivered {
  deliveryId: string;
  status: number;
  body: string;
}

export interface GitHubDeployment {
  id: number;
  environment: string;
  sha: string;
  transient: boolean;
  payload: unknown;
  /** Oldest first. */
  states: string[];
  environmentUrl?: string;
}

export const github = {
  repository: () => call<{ fullName: string; id: number; cloneUrl: string }>("github.repository"),
  app: () => call<{ id: number; slug: string; name: string } | null>("github.app"),
  /** Installs the App on `acme` for `sample-app` and delivers `installation`. */
  install: () => call<Delivered>("github.install"),
  push: (branch: string, files: Record<string, string>, message: string) =>
    call<{ sha: string } & Delivered>("github.push", { branch, files, message }),
  ci: (sha: string, outcome: "pending" | "success" | "failure") => call<null>("github.ci", { sha, outcome }),
  pullRequest: (input: {
    action: "opened" | "synchronize" | "reopened" | "closed";
    number: number;
    headRef: string;
    headSha: string;
  }) => call<Delivered>("github.pullRequest", input),
  deployments: (environment?: string) => call<GitHubDeployment[]>("github.deployments", { environment }),
};

export const oidc = {
  signInAs: (user: { sub: string; email: string; name: string; login?: string }) =>
    call<null>("oidc.signInAs", { emailVerified: true, ...user }),
  authorizations: () => call<string[]>("oidc.authorizations"),
};

export const node2 = {
  /** Runs the join command copied from the UI on node 2. */
  join: (command: string) => call<string>("node2.join", { command }),
};

export interface DockerRun {
  code: number;
  stdout: string;
  stderr: string;
}

/** `docker <args>` in the installed host or in node 2. */
export const docker = (host: "host" | "node2", ...args: string[]) => call<DockerRun>("docker", { host, args });

/** One line of evidence of a criterion, for its Markdown report. */
export function evidence(criterion: number, line: string): void {
  appendFileSync(join(runState().artifacts, `criterion-${criterion}.evidence`), `${line.replaceAll("\n", " ")}\n`);
}

/** The criterion passes only in part: the report says PARTIAL with this reason. */
export function partial(reason: string): void {
  test.info().annotations.push({ type: "partial", description: reason });
}
