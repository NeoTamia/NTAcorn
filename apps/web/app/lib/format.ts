import {
  shortRefName,
  type DeploymentSourceRef,
  type DeploymentTrigger,
  type FieldSource,
  type ResourceSpec,
} from "@neotamia/ntacorn-contracts";

const relative = new Intl.RelativeTimeFormat("en", { numeric: "auto" });
const absolute = new Intl.DateTimeFormat("en-GB", { dateStyle: "medium", timeStyle: "medium" });

const STEPS: [Intl.RelativeTimeFormatUnit, number][] = [
  ["year", 365 * 24 * 3600],
  ["month", 30 * 24 * 3600],
  ["week", 7 * 24 * 3600],
  ["day", 24 * 3600],
  ["hour", 3600],
  ["minute", 60],
  ["second", 1],
];

export function formatRelative(date: Date, now: Date = new Date()): string {
  const seconds = Math.round((date.getTime() - now.getTime()) / 1000);
  if (Math.abs(seconds) < 10) return "just now";
  for (const [unit, size] of STEPS) {
    if (Math.abs(seconds) >= size) return relative.format(Math.round(seconds / size), unit);
  }
  return "just now";
}

export function formatAbsolute(date: Date): string {
  return absolute.format(date);
}

/** Compact duration such as "4.2s", "3m 07s" or "1h 05m". */
export function formatDuration(milliseconds: number): string {
  if (milliseconds < 0) return "0s";
  if (milliseconds < 60_000) return `${(milliseconds / 1000).toFixed(milliseconds < 10_000 ? 1 : 0)}s`;
  const totalSeconds = Math.floor(milliseconds / 1000);
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  return hours > 0
    ? `${hours}h ${String(minutes).padStart(2, "0")}m`
    : `${minutes}m ${String(seconds).padStart(2, "0")}s`;
}

/** Short form of a content hash or digest, keeping its algorithm prefix out. */
export function shortHash(hash: string, length = 12): string {
  return hash.replace(/^sha256:/, "").slice(0, length);
}

/** Where a resource's image comes from, in one line. */
export function describeResourceSource(spec: ResourceSpec): string {
  if (!("source" in spec)) return `${spec.engine} ${spec.version}`;
  const source = spec.source;
  if (source.kind === "image") return source.image;
  return source.repository.ref ? `${source.repository.url}#${source.repository.ref}` : source.repository.url;
}

/** `url@v1.0.0 (0123456)`: the branch or tag of a Git trigger, then its exact commit (NTA-92). */
export function describeDeploymentSource(source: DeploymentSourceRef): string {
  if (source.kind === "image") return source.image;
  const ref = source.ref && (shortRefName(source.ref)?.name ?? source.ref);
  const commit = source.commitSha && shortHash(source.commitSha, 7);
  if (ref && commit && ref !== source.commitSha) return `${source.url}@${ref} (${commit})`;
  const shown = commit ?? ref;
  return shown ? `${source.url}@${shown}` : source.url;
}

/** Port the edge routes to, when the resource is exposed. */
export function exposedPort(spec: ResourceSpec): number | undefined {
  return "exposure" in spec ? spec.exposure?.http.port : undefined;
}

export function sourceLabel(source: FieldSource): string {
  switch (source.kind) {
    case "file":
      return "file";
    case "ui":
      return "ui";
    case "inherited":
      return "inherited";
    case "default":
      return "default";
  }
}

/** Longer explanation of a provenance badge, for its tooltip. */
export function sourceDescription(source: FieldSource): string {
  switch (source.kind) {
    case "file":
      return `paas.yaml, at ${source.path}`;
    case "ui":
      return "Set through the API at the resource level";
    case "inherited":
      return `Inherited from the ${source.level}`;
    case "default":
      return "Platform default";
  }
}

/** Reads a JSON pointer (RFC 6901) inside a value. Undefined when a segment is missing. */
export function readPointer(root: unknown, pointer: string): unknown {
  if (pointer === "" || pointer === "/") return root;
  let current = root;
  for (const raw of pointer.replace(/^\//, "").split("/")) {
    const segment = raw.replaceAll("~1", "/").replaceAll("~0", "~");
    if (current === null || typeof current !== "object") return undefined;
    current = (current as Record<string, unknown>)[segment];
  }
  return current;
}

/** Renders a configuration value on one line: strings as is, everything else as JSON. */
export function formatValue(value: unknown): string {
  if (value === undefined) return "not set";
  if (typeof value === "string") return value;
  return JSON.stringify(value);
}

/**
 * How long a deployment took to go live or to fail: from start to activation, or to its end when it
 * never activated. A deployment still in flight counts up to `now`.
 */
export function deploymentDuration(
  deployment: { startedAt?: Date | undefined; activatedAt?: Date | undefined; finishedAt?: Date | undefined },
  live: boolean,
  now: Date = new Date()
): string | undefined {
  if (!deployment.startedAt) return undefined;
  const end = deployment.activatedAt ?? deployment.finishedAt ?? (live ? now : undefined);
  return end ? formatDuration(end.getTime() - deployment.startedAt.getTime()) : undefined;
}

const TRIGGER_LABELS: Record<DeploymentTrigger, string> = {
  manual: "manual",
  cli: "CLI",
  api: "API",
  redeploy: "redeploy",
  rollback: "rollback",
  git_push: "push",
  git_tag: "tag",
  pull_request: "pull request",
};

/** What started a deployment, in words. */
export function triggerLabel(trigger: DeploymentTrigger): string {
  return TRIGGER_LABELS[trigger] ?? trigger;
}
