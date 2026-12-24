import { Format } from "typebox/format";

// String formats used by every contract, registered once. TypeBox 1 ships its own uuid and date-time
// checks; these keep the contract rules explicit and identical on every runtime.

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const HOST_LABEL = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/;
const DURATION = /^[0-9]+(ms|s|m|h)$/;

/** Lowercase FQDN with at least two labels, no trailing dot, no wildcard, at most 253 characters. */
export function isHostname(value: string): boolean {
  if (value.length === 0 || value.length > 253) return false;
  const labels = value.split(".");
  return labels.length >= 2 && labels.every(label => HOST_LABEL.test(label));
}

Format.Set("uuid", value => UUID.test(value));
Format.Set("date-time", value => /^\d{4}-\d{2}-\d{2}T/.test(value) && !Number.isNaN(Date.parse(value)));
Format.Set("hostname", isHostname);
Format.Set("duration", value => DURATION.test(value));
