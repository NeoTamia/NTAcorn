import { pointerSegment } from "@neotamia/ntacorn-contracts";

// Bun.YAML returns plain values without positions, so the lines of paas.yaml are recovered here
// with a scanner of block mappings and sequences, the only structures a paas.yaml needs. It is a
// locator, not a parser: Bun.YAML stays the authority on what the document means. Whatever the
// scanner does not follow (flow collections, multi-line scalars) is skipped, and an issue inside
// it gets the line of the nearest key above.

interface Frame {
  indent: number;
  segment: string | number;
  kind: "key" | "item";
}

export interface YamlLocations {
  /** JSON pointer to the 1-based line of its key or sequence item (first occurrence). */
  lines: Map<string, number>;
  /** Keys repeated in the same block mapping: Bun.YAML silently keeps the last one. */
  duplicates: { path: string; line: number }[];
}

/** Plain, single-quoted or double-quoted key followed by ": " or ":" at the end of the line. */
const KEY = /^(?:"((?:[^"\\]|\\.)*)"|'((?:[^']|'')*)'|([^\s#'"[\]{},&*!|>%@`?-][^#]*?|-[^\s#]*?))\s*:(?:\s+|$)/;

/** Tracks flow brackets and quotes across lines, ignoring what follows a comment sign. */
class Openness {
  depth = 0;
  quote: '"' | "'" | null = null;

  get open(): boolean {
    return this.depth > 0 || this.quote !== null;
  }

  scan(text: string): void {
    for (let index = 0; index < text.length; index += 1) {
      const char = text[index];
      if (this.quote === '"') {
        if (char === "\\") index += 1;
        else if (char === '"') this.quote = null;
      } else if (this.quote === "'") {
        if (char === "'" && text[index + 1] === "'") index += 1;
        else if (char === "'") this.quote = null;
      } else if (char === "#" && (index === 0 || /\s/.test(text[index - 1] ?? ""))) return;
      else if (char === '"' || char === "'") {
        // A quote only opens a scalar at its start, not inside a plain scalar such as it's.
        const before = text.slice(0, index).trimEnd();
        if (before === "" || /[:,[{-]$/.test(before)) this.quote = char;
      } else if (char === "[" || char === "{") this.depth += 1;
      else if ((char === "]" || char === "}") && this.depth > 0) this.depth -= 1;
    }
  }
}

function unquote(match: RegExpExecArray): string {
  if (match[1] !== undefined) return match[1].replaceAll('\\"', '"').replaceAll("\\\\", "\\");
  if (match[2] !== undefined) return match[2].replaceAll("''", "'");
  return match[3] ?? "";
}

export function locateYaml(text: string): YamlLocations {
  const lines = new Map<string, number>();
  const duplicates: YamlLocations["duplicates"] = [];
  const counters = new Map<string, number>();
  const stack: Frame[] = [];
  const openness = new Openness();
  let blockScalarIndent: number | null = null;

  const current = () => stack.map(frame => `/${pointerSegment(frame.segment)}`).join("");

  text.split("\n").forEach((raw, index) => {
    const line = index + 1;
    const content = raw.replace(/\r$/, "");
    const trimmed = content.trimStart();
    const indent = content.length - trimmed.length;
    if (openness.open) {
      openness.scan(content);
      return;
    }
    if (blockScalarIndent !== null) {
      if (trimmed === "" || indent > blockScalarIndent) return;
      blockScalarIndent = null;
    }
    if (trimmed === "" || trimmed.startsWith("#")) return;
    if (/^(?:---|\.\.\.)(?:\s|$)/.test(content)) {
      stack.length = 0;
      return;
    }

    let column = indent;
    let rest = trimmed;
    while (rest === "-" || rest.startsWith("- ")) {
      while (stack.length > 0) {
        const top = stack.at(-1) as Frame;
        if (top.indent > column || (top.indent === column && top.kind === "item")) stack.pop();
        else break;
      }
      const parent = current();
      const position = counters.get(parent) ?? 0;
      counters.set(parent, position + 1);
      stack.push({ indent: column, segment: position, kind: "item" });
      const path = current();
      if (!lines.has(path)) lines.set(path, line);
      const after = rest.slice(1);
      const spaces = after.length - after.trimStart().length;
      column += 1 + spaces;
      rest = after.trimStart();
    }
    if (rest === "") return;

    const match = KEY.exec(rest);
    if (!match) {
      openness.scan(rest);
      return;
    }
    while (stack.length > 0 && (stack.at(-1) as Frame).indent >= column) stack.pop();
    const key = unquote(match);
    stack.push({ indent: column, segment: key, kind: "key" });
    const path = current();
    if (lines.has(path)) duplicates.push({ path, line });
    else lines.set(path, line);
    // A key seen again starts a new mapping value: its sequence items count from zero.
    for (const counted of counters.keys())
      if (counted === path || counted.startsWith(`${path}/`)) counters.delete(counted);

    const value = rest.slice(match[0].length);
    if (/^[|>][0-9+-]*\s*(?:#.*)?$/.test(value)) blockScalarIndent = column;
    else openness.scan(value);
  });
  return { lines, duplicates };
}

/** Line of the value at `path`, else of its nearest located ancestor. */
export function lineOf(locations: YamlLocations, path: string): number | undefined {
  let candidate = path;
  while (candidate !== "") {
    const line = locations.lines.get(candidate);
    if (line !== undefined) return line;
    candidate = candidate.slice(0, candidate.lastIndexOf("/"));
  }
  return undefined;
}

/**
 * Line of a YAML syntax error. Bun.YAML does not report positions, so this looks for the first line
 * from which every longer prefix of the document fails to parse. A multi-line construct that only
 * closes later (a quoted scalar, a flow collection) does not move the line, since a longer prefix
 * parses again.
 */
export function syntaxErrorLine(text: string): number | undefined {
  const lines = text.split("\n");
  const fails = (count: number) => {
    try {
      Bun.YAML.parse(lines.slice(0, count).join("\n"));
      return false;
    } catch {
      return true;
    }
  };
  if (!fails(lines.length)) return undefined;
  let line = lines.length;
  while (line > 1 && fails(line - 1)) line -= 1;
  // A trailing empty line only closes the document: the error belongs to the line before it.
  while (line > 1 && (lines[line - 1] ?? "").trim() === "") line -= 1;
  return line;
}
