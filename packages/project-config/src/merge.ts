import {
  AcornError,
  ResourceSpecSchema,
  applyDefaults,
  isExposed,
  issue,
  parseWith,
  pointer,
  validateResourceSpec,
  type ConfigConflict,
  type ConfigFieldMeta,
  type FieldPrecedence,
  type FieldSource,
  type Issue,
  type MergeResult,
  type PaasConfigV1,
  type PaasService,
  type ResourceSpec,
} from "@neotamia/ntacorn-contracts";
import { configFieldMeta, precedenceOf } from "./meta";
import { child, clone, deepEqual, forEachLeaf, isRecord, sortKeys, valueAt, type JsonRecord } from "./tree";

export interface MergeInput {
  /** paas.yaml as parsePaasYaml returned it. */
  file?: PaasConfigV1 | undefined;
  /** Resource spec stored through the API. */
  ui: ResourceSpec;
  /** Picks the `services` entry of the resource; without it, only a single entry is used. */
  resourceSlug?: string | undefined;
  /** Precedence table, configFieldMeta by default. */
  meta?: ConfigFieldMeta | undefined;
}

export interface MergeOutput extends MergeResult {
  /** paas.yaml values that have no place in this resource (an image source, no exposure...). */
  warnings: Issue[];
}

/** Every path of MergeResult.sources and conflicts lives under the effective configuration's `resource`. */
const ROOT = "/resource";
const FILE_CODE = "INVALID_PAAS_CONFIG";

function warning(path: string, message: string): Issue {
  return { ...issue(path, FILE_CODE, message), severity: "warning" };
}

/** The `services` entry of the resource and its key: the resource slug, or the only entry. */
function pickService(
  file: PaasConfigV1,
  slug: string | undefined
): { key: string; service: PaasService } | { key: undefined; service: undefined; warning?: Issue } {
  const services = file.services ?? {};
  if (slug !== undefined && services[slug]) return { key: slug, service: services[slug] };
  const keys = Object.keys(services);
  const only = keys.length === 1 ? keys[0] : undefined;
  if (only !== undefined) return { key: only, service: services[only] as PaasService };
  if (keys.length > 1)
    return {
      key: undefined,
      service: undefined,
      warning: warning("/services", `No services entry is named after the resource ${slug ?? "(unknown)"}`),
    };
  return { key: undefined, service: undefined };
}

/** Projection of paas.yaml onto the resource spec, and where each projected subtree comes from. */
function projectFile(input: MergeInput): { tree: JsonRecord; mounts: Map<string, string>; warnings: Issue[] } {
  const tree: JsonRecord = {};
  const mounts = new Map<string, string>();
  const warnings: Issue[] = [];
  const { file, ui } = input;
  if (!file) return { tree, mounts, warnings };

  if ("source" in ui && ui.source.kind === "git") {
    tree.source = { build: file.build };
    mounts.set(`${ROOT}/source/build`, "/build");
  } else warnings.push(warning("/build", "build is ignored: the resource does not build from its Git repository"));

  const picked = pickService(file, input.resourceSlug);
  if ("warning" in picked && picked.warning) warnings.push(picked.warning);
  if (picked.key === undefined) return { tree, mounts, warnings };
  const base = pointer("services", picked.key);
  if (picked.service.healthCheck) {
    if ("source" in ui) {
      tree.healthCheck = picked.service.healthCheck;
      mounts.set(`${ROOT}/healthCheck`, `${base}/healthCheck`);
    } else warnings.push(warning(`${base}/healthCheck`, `healthCheck is ignored: ${ui.type} resources have none`));
  }
  if (picked.service.port !== undefined) {
    if (isExposed(ui)) {
      tree.exposure = { http: { port: picked.service.port } };
      mounts.set(`${ROOT}/exposure/http/port`, `${base}/port`);
    } else warnings.push(warning(`${base}/port`, "port is ignored: the resource is not exposed"));
  }
  return { tree, mounts, warnings };
}

class Merger {
  readonly sources: Record<string, FieldSource> = {};
  readonly conflicts: ConfigConflict[] = [];

  constructor(
    private readonly meta: ConfigFieldMeta,
    private readonly mounts: Map<string, string>,
    /** The API value before schema defaults: a leaf missing there is a default. */
    private readonly rawUi: unknown
  ) {}

  /** paas.yaml pointer of an effective path below a mount. */
  private filePathOf(path: string): string {
    for (const [mount, filePath] of this.mounts)
      if (path === mount || path.startsWith(`${mount}/`)) return `${filePath}${path.slice(mount.length)}`;
    throw new Error(`No paas.yaml origin for ${path}`);
  }

  private uiSource(path: string): FieldSource {
    return valueAt(this.rawUi, path.slice(ROOT.length)) === undefined ? { kind: "default" } : { kind: "ui" };
  }

  private recordUi(value: unknown, path: string): void {
    forEachLeaf(value, path, leaf => (this.sources[leaf] = this.uiSource(leaf)));
  }

  private recordFile(value: unknown, path: string, filePath: string | null): void {
    const base = filePath ?? this.filePathOf(path);
    forEachLeaf(value, path, (leaf, relative) => (this.sources[leaf] = { kind: "file", path: `${base}${relative}` }));
  }

  private conflict(path: string, precedence: FieldPrecedence, chosen: FieldSource, discarded: FieldSource): void {
    const winner = chosen.kind === "file" ? "the paas.yaml value is used" : "the API value is used";
    this.conflicts.push({
      path,
      precedence,
      chosen,
      discarded: [discarded],
      message: `paas.yaml and the API both set this field: ${winner} (precedence ${precedence})`,
    });
  }

  /**
   * A field declared deeper, or a paas.yaml value projected deeper, must keep its own precedence and
   * origin, so the objects above it merge key by key.
   */
  private declaresBelow(path: string): boolean {
    return [...Object.keys(this.meta), ...this.mounts.keys()].some(key => key.startsWith(`${path}/`));
  }

  merge(path: string, filePath: string | null, file: unknown, ui: unknown): unknown {
    if (file === undefined) {
      if (ui !== undefined) this.recordUi(ui, path);
      return ui;
    }
    if (ui === undefined) {
      this.recordFile(file, path, filePath);
      return file;
    }
    if (isRecord(file) && isRecord(ui) && this.declaresBelow(path)) return this.mergeKeys(path, filePath, file, ui);

    const precedence = precedenceOf(this.meta, path);
    const fileSource: FieldSource = { kind: "file", path: filePath ?? this.filePathOf(path) };
    if (deepEqual(file, ui)) {
      if (precedence === "file") this.recordFile(file, path, filePath);
      else this.recordUi(ui, path);
      return precedence === "file" ? file : ui;
    }
    if (precedence === "file") {
      this.conflict(path, precedence, fileSource, this.uiSource(path));
      this.recordFile(file, path, filePath);
      return file;
    }
    if (precedence !== "ui") {
      if (isRecord(file) && isRecord(ui) && sameVariant(file, ui)) return this.mergeKeys(path, filePath, file, ui);
      if (precedence === "merge" && Array.isArray(file) && Array.isArray(ui))
        return this.mergeArrays(path, filePath, file, ui);
    }
    this.conflict(path, precedence, this.uiSource(path), fileSource);
    this.recordUi(ui, path);
    return ui;
  }

  private mergeKeys(path: string, filePath: string | null, file: JsonRecord, ui: JsonRecord): JsonRecord {
    const keys = [...Object.keys(ui), ...Object.keys(file).filter(key => !Object.hasOwn(ui, key))];
    const result: JsonRecord = {};
    for (const key of keys) {
      const target = child(path, key);
      const origin = filePath === null ? (this.mounts.get(target) ?? null) : child(filePath, key);
      const value = this.merge(target, origin, file[key], ui[key]);
      if (value !== undefined) result[key] = value;
    }
    return result;
  }

  private mergeArrays(path: string, filePath: string | null, file: unknown[], ui: unknown[]): unknown[] {
    const base = filePath ?? this.filePathOf(path);
    const result = [...ui];
    ui.forEach((item, index) => this.recordUi(item, child(path, index)));
    file.forEach((item, index) => {
      if (ui.some(existing => deepEqual(existing, item))) return;
      this.recordFile(item, child(path, result.length), child(base, index));
      result.push(item);
    });
    return result;
  }

  /**
   * The paas.yaml port replaced the exposed port: the declared http port it pointed to follows,
   * or validateResourceSpec would reject the exposure.
   */
  followExposedPort(merged: JsonRecord, ui: ResourceSpec): void {
    const portPath = `${ROOT}/exposure/http/port`;
    const source = this.sources[portPath];
    if (source?.kind !== "file" || !isExposed(ui) || !("ports" in ui) || !Array.isArray(merged.ports)) return;
    const before = (ui as { exposure: { http: { port: number } } }).exposure.http.port;
    const after = (merged.exposure as { http: { port: number } }).http.port;
    if (before === after) return;
    merged.ports = (merged.ports as { containerPort: number; protocol: string }[]).map((entry, index) => {
      if (entry.protocol !== "http" || entry.containerPort !== before) return entry;
      const path = pointer("resource", "ports", index, "containerPort");
      this.conflict(path, "file", source, this.uiSource(path));
      this.sources[path] = source;
      return { ...entry, containerPort: after };
    });
  }
}

/** Members of a discriminated union (health checks, sources, builds) never mix their fields. */
function sameVariant(a: JsonRecord, b: JsonRecord): boolean {
  return a.type === b.type && a.kind === b.kind;
}

/**
 * Merges paas.yaml and the API values field by field according to `configFieldMeta`, recording the
 * source of every leaf and a ConfigConflict whenever one value is discarded for another. Throws an
 * AcornError when the merged spec is invalid (for example a paas.yaml value of the wrong shape).
 */
export function mergeConfig(input: MergeInput): MergeOutput {
  const meta = input.meta ?? configFieldMeta;
  const ui = applyDefaults(ResourceSpecSchema, clone(input.ui)) as ResourceSpec;
  const { tree, mounts, warnings } = projectFile(input);
  const merger = new Merger(meta, mounts, input.ui);
  const merged = merger.merge(ROOT, null, tree, ui) as JsonRecord;
  merger.followExposedPort(merged, ui);

  const parsed = parseWith(ResourceSpecSchema, validateResourceSpec, merged);
  if (!parsed.ok) {
    const first = parsed.error[0];
    const path = `${ROOT}${first?.path ?? ""}`;
    throw new AcornError(
      mounts.size > 0 ? FILE_CODE : "VALIDATION_ERROR",
      `The merged resource configuration is invalid at ${path}: ${first?.message ?? "unknown error"}`,
      { path }
    );
  }
  return { config: parsed.value, sources: sortKeys(merger.sources), conflicts: merger.conflicts, warnings };
}
