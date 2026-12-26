import { describe, expect, test } from "bun:test";
import { createComposeEmitter, serializeCompose } from "@/index";
import { CASE_SECRETS, CASES } from "./cases";
import { FIXTURES, fixtureEdge } from "./support";

// Golden Compose files. Regenerate them with `UPDATE_GOLDEN=1 bun test tests/unit/emitter` and
// review the diff: a change here changes what every deployment runs.

const update = process.env.UPDATE_GOLDEN === "1";

describe("Compose golden files", () => {
  const emitter = createComposeEmitter();

  for (const [name, spec] of Object.entries(CASES)) {
    test(name, async () => {
      const yaml = serializeCompose(emitter.emit(spec(), { edge: fixtureEdge(), secrets: CASE_SECRETS[name] }));
      const file = Bun.file(new URL(`${name}.yaml`, FIXTURES));
      if (update) await Bun.write(file, yaml);
      expect(yaml).toBe(await file.text());
    });
  }
});
