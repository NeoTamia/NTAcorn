import type { ConfigFieldMeta, FieldPrecedence } from "@neotamia/ntacorn-contracts";

/**
 * Precedence of each EffectiveConfig field, by JSON pointer prefix; the longest matching prefix
 * wins and "" covers every other field. v1 rule (NTA-8): what paas.yaml can express (`build` and
 * the `services` entry of the resource) comes from the file, everything else from the API.
 *
 * - `file`: the paas.yaml value when the file sets one, else the API value. Atomic.
 * - `ui`: the API value when it sets one, else the paas.yaml value. Atomic.
 * - `ui-with-file-defaults`: objects merge key by key; on any other value the API wins.
 * - `merge`: like `ui-with-file-defaults`, but arrays keep the API items followed by the paas.yaml
 *   items the API does not already list.
 *
 * Whenever two different values compete for one place, the result records a ConfigConflict.
 */
export const configFieldMeta: ConfigFieldMeta = Object.freeze({
  "": "ui",
  "/resource/source/build": "file",
  "/resource/healthCheck": "file",
  "/resource/exposure/http/port": "file",
});

/** Precedence of `path`: the entry of the longest segment-wise prefix. */
export function precedenceOf(meta: ConfigFieldMeta, path: string): FieldPrecedence {
  let candidate = path;
  for (;;) {
    const precedence = meta[candidate];
    if (precedence !== undefined) return precedence;
    if (candidate === "") return "ui";
    candidate = candidate.slice(0, candidate.lastIndexOf("/"));
  }
}
