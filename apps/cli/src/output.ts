import type { Context } from "./context";

/** Stable JSON for scripts: Dates become ISO strings through their toJSON. */
export function renderJson(value: unknown): string {
  return `${JSON.stringify(value, null, 2)}\n`;
}

/** Left-aligned columns separated by two spaces; an empty list prints `empty` instead. */
export function renderTable(headers: string[], rows: string[][], empty = "Nothing to show."): string {
  if (rows.length === 0) return `${empty}\n`;
  const widths = headers.map((header, column) =>
    Math.max(header.length, ...rows.map(row => (row[column] ?? "").length))
  );
  const line = (cells: string[]) =>
    cells
      .map((cell, column) => (column === cells.length - 1 ? cell : cell.padEnd(widths[column] ?? 0)))
      .join("  ")
      .trimEnd();
  return [line(headers), ...rows.map(line)].join("\n") + "\n";
}

/** `label  value` lines, aligned. */
export function renderFields(fields: [string, string][]): string {
  const width = Math.max(...fields.map(([label]) => label.length));
  return fields.map(([label, value]) => `${label.padEnd(width)}  ${value}`).join("\n") + "\n";
}

export function formatDate(value: unknown): string {
  if (value instanceof Date) return value.toISOString().replace(/\.\d{3}Z$/, "Z");
  return typeof value === "string" ? value : "-";
}

/** Prints `value` as JSON with --json, else the human text. */
export function emit(context: Context, value: unknown, human: () => string): void {
  context.io.stdout(context.json ? renderJson(value) : human());
}
