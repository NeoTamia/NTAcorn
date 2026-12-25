// Plugin registries (NTA-3, NTA-10). Implementations register under their kind in the composition
// root (apps/api/src/bootstrap.ts); core only ever sees the port interfaces.

export interface Registry<T> {
  register(kind: string, implementation: T): void;
  /** Throws when nothing is registered under `kind`. */
  get(kind: string): T;
  find(kind: string): T | undefined;
  has(kind: string): boolean;
  kinds(): string[];
}

export function createRegistry<T>(domain: string): Registry<T> {
  const entries = new Map<string, T>();
  return {
    register(kind, implementation) {
      if (entries.has(kind)) throw new Error(`${domain}: "${kind}" is already registered`);
      entries.set(kind, implementation);
    },
    get(kind) {
      const implementation = entries.get(kind);
      if (implementation === undefined) throw new Error(`${domain}: nothing registered for "${kind}"`);
      return implementation;
    },
    find: kind => entries.get(kind),
    has: kind => entries.has(kind),
    kinds: () => [...entries.keys()].toSorted(),
  };
}
