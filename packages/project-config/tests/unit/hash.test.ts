import { describe, expect, test } from "bun:test";
import type { DeploymentContext, DeploymentSpec } from "@neotamia/ntacorn-contracts";
import { canonicalJson, canonicalize, deriveDeploymentSpec, resolveInheritance, specHash } from "@/index";
import { deriveScenario, scenarios } from "./scenarios";

const golden = (index = 1): DeploymentSpec =>
  deriveDeploymentSpec(deriveScenario(scenarios()[index] as ReturnType<typeof scenarios>[number]));

/** Deterministic pseudo-random generator (mulberry32), so a failing property is reproducible. */
function random(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let value = state;
    value = Math.imul(value ^ (value >>> 15), value | 1);
    value ^= value + Math.imul(value ^ (value >>> 7), value | 61);
    return ((value ^ (value >>> 14)) >>> 0) / 4_294_967_296;
  };
}

/** The same value with the keys of every object inserted in a random order, as JSONB does. */
function shuffleKeys(value: unknown, next: () => number): unknown {
  if (Array.isArray(value)) return value.map(item => shuffleKeys(item, next));
  if (value === null || typeof value !== "object") return value;
  const entries = Object.entries(value).map(([key, item]) => [key, shuffleKeys(item, next)] as const);
  for (let index = entries.length - 1; index > 0; index -= 1) {
    const other = Math.floor(next() * (index + 1));
    [entries[index], entries[other]] = [
      entries[other] as (typeof entries)[number],
      entries[index] as (typeof entries)[number],
    ];
  }
  return Object.fromEntries(entries);
}

/** Every leaf path of a JSON value, with a setter. */
function leaves(value: unknown, path: (string | number)[] = []): (string | number)[][] {
  if (Array.isArray(value)) return value.flatMap((item, index) => leaves(item, [...path, index]));
  if (value !== null && typeof value === "object")
    return Object.entries(value).flatMap(([key, item]) => leaves(item, [...path, key]));
  return [path];
}
function mutate(value: unknown, path: (string | number)[]): unknown {
  const copy = structuredClone(value) as Record<string | number, unknown>;
  let node = copy;
  for (const segment of path.slice(0, -1)) node = node[segment] as Record<string | number, unknown>;
  const last = path.at(-1) as string | number;
  const current = node[last];
  node[last] =
    typeof current === "number" ? current + 1 : typeof current === "boolean" ? !current : `${String(current)}~`;
  return copy;
}

describe("specHash", () => {
  test("is the SHA-256 of the canonical JSON, lowercase hex", () => {
    const spec = golden();
    expect(specHash(spec)).toMatch(/^[0-9a-f]{64}$/);
    expect(specHash(spec)).toBe(new Bun.CryptoHasher("sha256").update(canonicalJson(spec)).digest("hex"));
  });

  test("does not depend on key order, as after a JSONB round trip (property, 200 runs)", () => {
    const spec = golden();
    const expected = specHash(spec);
    const next = random(42);
    for (let run = 0; run < 200; run += 1) expect(specHash(shuffleKeys(spec, next) as DeploymentSpec)).toBe(expected);
  });

  test("ignores keys holding undefined, like JSON", () => {
    const spec = golden();
    const withUndefined = { ...spec, extra: undefined } as unknown as DeploymentSpec;
    expect(specHash(withUndefined)).toBe(specHash(spec));
  });

  test("changes when any single leaf changes (property over every leaf)", () => {
    for (const index of [0, 1, 2]) {
      const spec = golden(index);
      const hashes = new Set([specHash(spec)]);
      for (const path of leaves(spec)) {
        const hash = specHash(mutate(spec, path) as DeploymentSpec);
        expect(hashes.has(hash), path.join("/")).toBe(false);
        hashes.add(hash);
      }
    }
  });

  test("array order is significant", () => {
    const spec = golden();
    const env = spec.services[0]?.env ?? [];
    const reversed = { ...spec, services: [{ ...spec.services[0], env: env.toReversed() }] } as DeploymentSpec;
    expect(specHash(reversed)).not.toBe(specHash(spec));
  });

  test("survives a JSON round trip unchanged", () => {
    const spec = golden();
    expect(specHash(JSON.parse(JSON.stringify(spec)) as DeploymentSpec)).toBe(specHash(spec));
  });
});

describe("canonical JSON", () => {
  test("sorts keys by code unit at every depth and keeps arrays in order", () => {
    expect(canonicalJson({ b: 1, a: { d: [3, { z: 1, y: 2 }], c: null }, B: true, _: "x" })).toBe(
      '{"B":true,"_":"x","a":{"c":null,"d":[3,{"y":2,"z":1}]},"b":1}'
    );
  });

  test.each([
    ["NaN", Number.NaN],
    ["Infinity", Number.POSITIVE_INFINITY],
    ["a function", () => 1],
    ["a bigint", 1n],
    ["a symbol", Symbol("x")],
  ])("refuses %s rather than collapsing it", (_, value) => {
    expect(() => canonicalize({ value })).toThrow(TypeError);
  });

  test("does not mutate its input", () => {
    const value = { b: [{ d: 1, c: 2 }], a: 1 };
    const copy = structuredClone(value);
    canonicalize(value);
    expect(value).toEqual(copy);
    expect(Object.keys(value)).toEqual(["b", "a"]);
  });
});

/** The context with its unordered collections (domains, variables) shuffled. */
function shuffled(ctx: DeploymentContext, next: () => number): DeploymentContext {
  const shuffle = <T>(items: T[]) =>
    items
      .map(item => [next(), item] as const)
      .toSorted(([a], [b]) => a - b)
      .map(([, item]) => item);
  return {
    ...(shuffleKeys(ctx, next) as DeploymentContext),
    domains: shuffle(ctx.domains),
    variables: shuffle(ctx.variables),
  };
}

describe("hash stability of the whole chain (I17)", () => {
  test("resolve then derive gives the same hash whatever the order the database returns rows in", () => {
    const next = random(7);
    for (const scenario of scenarios()) {
      const expected = specHash(deriveDeploymentSpec(deriveScenario(scenario)));
      for (let run = 0; run < 50; run += 1) {
        const ctx = shuffled(scenario.context, next);
        expect(specHash(deriveDeploymentSpec(deriveScenario({ ...scenario, context: ctx })))).toBe(expected);
      }
    }
  });

  test("a new deployment id or revision changes the hash; resolving again does not", () => {
    const scenario = scenarios()[0] as ReturnType<typeof scenarios>[number];
    const base = deriveScenario(scenario);
    const hash = specHash(deriveDeploymentSpec(base));
    expect(specHash(deriveDeploymentSpec({ ...base, revision: base.revision + 1 }))).not.toBe(hash);
    const again = resolveInheritance(scenario.context).config;
    expect(specHash(deriveDeploymentSpec({ ...base, config: again }))).toBe(hash);
  });
});
