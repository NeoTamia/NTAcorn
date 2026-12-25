import { pointerSegment } from "@neotamia/ntacorn-contracts";

// Small helpers over plain JSON trees, shared by the merge, the resolution and the derivation.

export type JsonRecord = Record<string, unknown>;

export function isRecord(value: unknown): value is JsonRecord {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Structural equality of JSON values. Keys whose value is undefined count as absent. */
export function deepEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    return a.every((item, index) => deepEqual(item, b[index]));
  }
  if (!isRecord(a) || !isRecord(b)) return false;
  const keysA = Object.keys(a).filter(key => a[key] !== undefined);
  const keysB = Object.keys(b).filter(key => b[key] !== undefined);
  return keysA.length === keysB.length && keysA.every(key => deepEqual(a[key], b[key]));
}

/** Deep copy of a JSON value. */
export function clone<T>(value: T): T {
  return value === undefined ? value : (JSON.parse(JSON.stringify(value)) as T);
}

export function child(path: string, segment: string | number): string {
  return `${path}/${pointerSegment(segment)}`;
}

/**
 * Calls `visit` for every leaf of `value`: scalars, plus empty objects and arrays (which have no
 * leaf of their own). `relative` is the pointer below `path`.
 */
export function forEachLeaf(
  value: unknown,
  path: string,
  visit: (path: string, relative: string) => void,
  relative = ""
): void {
  if (Array.isArray(value) && value.length > 0) {
    value.forEach((item, index) => forEachLeaf(item, child(path, index), visit, child(relative, index)));
    return;
  }
  if (isRecord(value)) {
    const keys = Object.keys(value).filter(key => value[key] !== undefined);
    if (keys.length > 0) {
      for (const key of keys) forEachLeaf(value[key], child(path, key), visit, child(relative, key));
      return;
    }
  }
  visit(path, relative);
}

/** Value at a JSON pointer, undefined when any segment is missing. */
export function valueAt(value: unknown, path: string): unknown {
  if (path === "") return value;
  let current = value;
  for (const raw of path.slice(1).split("/")) {
    const segment = raw.replaceAll("~1", "/").replaceAll("~0", "~");
    if (Array.isArray(current)) current = current[Number(segment)];
    else if (isRecord(current) && Object.hasOwn(current, segment)) current = current[segment];
    else return undefined;
  }
  return current;
}

/** Object with sorted keys, so that its JSON form does not depend on insertion order. */
export function sortKeys<T>(record: Record<string, T>): Record<string, T> {
  return Object.fromEntries(Object.entries(record).toSorted(([a], [b]) => compareStrings(a, b)));
}

/** Code unit order: unlike localeCompare, it does not depend on the ICU data or the locale. */
export function compareStrings(a: string, b: string): number {
  if (a === b) return 0;
  return a < b ? -1 : 1;
}
