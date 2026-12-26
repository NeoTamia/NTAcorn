import type { EdgeStatsHourly } from "@neotamia/ntacorn-contracts";

// Edge statistics of a domain (lot AB, M5-G): hourly rows per server, summed per hour for the
// chart and over the window for the totals. p95 cannot be summed: the largest one stands for it,
// as the control plane does when it folds minutes into hours.

export interface StatsTotals {
  requests: number;
  status2xx: number;
  status3xx: number;
  status4xx: number;
  status5xx: number;
  bytesOut: number;
  p95Ms?: number | undefined;
}

export interface StatsHour extends StatsTotals {
  hour: Date;
}

const empty = (): StatsTotals => ({ requests: 0, status2xx: 0, status3xx: 0, status4xx: 0, status5xx: 0, bytesOut: 0 });

function add(into: StatsTotals, row: StatsTotals): void {
  into.requests += row.requests;
  into.status2xx += row.status2xx;
  into.status3xx += row.status3xx;
  into.status4xx += row.status4xx;
  into.status5xx += row.status5xx;
  into.bytesOut += row.bytesOut;
  if (row.p95Ms !== undefined) into.p95Ms = Math.max(into.p95Ms ?? 0, row.p95Ms);
}

/** The rows of every server, one entry per hour, oldest first. */
export function statsByHour(rows: readonly EdgeStatsHourly[]): StatsHour[] {
  const hours = new Map<number, StatsHour>();
  for (const row of rows) {
    const at = new Date(row.hour).getTime();
    const hour = hours.get(at) ?? { ...empty(), hour: new Date(at) };
    add(hour, row);
    hours.set(at, hour);
  }
  return [...hours.values()].toSorted((a, b) => a.hour.getTime() - b.hour.getTime());
}

export function statsTotals(rows: readonly StatsTotals[]): StatsTotals {
  const totals = empty();
  for (const row of rows) add(totals, row);
  return totals;
}

/** Share of errors (4xx and 5xx), as a percentage with one decimal. */
export function errorRate(totals: StatsTotals): string {
  if (totals.requests === 0) return "0%";
  return `${(((totals.status4xx + totals.status5xx) / totals.requests) * 100).toFixed(1)}%`;
}

const UNITS = ["B", "KB", "MB", "GB", "TB"];

/** Bytes in decimal units: 1.2 MB. */
export function formatBytes(bytes: number): string {
  let value = bytes;
  let unit = 0;
  while (value >= 1000 && unit < UNITS.length - 1) {
    value /= 1000;
    unit += 1;
  }
  return `${unit === 0 ? value : value.toFixed(1)} ${UNITS[unit]}`;
}

export function formatMs(ms: number | undefined): string {
  if (ms === undefined) return "-";
  return ms >= 1000 ? `${(ms / 1000).toFixed(2)} s` : `${ms.toFixed(ms < 10 ? 1 : 0)} ms`;
}
