import { TLS_STRATEGIES, type TlsStrategy } from "@neotamia/ntacorn-contracts";

/** SlugSchema of the contracts: lower case letters, digits and inner dashes, 1 to 32 characters. */
export const SLUG_PATTERN = /^[a-z0-9]([a-z0-9-]{0,30}[a-z0-9])?$/;

/** A slug proposed from a name: `Orders API` gives `orders-api`. */
export function slugify(name: string): string {
  return name
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 32)
    .replace(/-+$/, "");
}

export function slugProblem(slug: string): string | undefined {
  if (!slug) return "Enter a slug.";
  return SLUG_PATTERN.test(slug)
    ? undefined
    : "Use 1 to 32 lower case letters, digits or dashes, starting and ending with a letter or a digit.";
}

/** Hostname with at least two labels (deviation 7: `localhost` alone is refused). */
export function hostProblem(host: string): string | undefined {
  if (!host) return "Enter a hostname.";
  const labels = host.split(".");
  const valid =
    host.length <= 253 &&
    labels.length >= 2 &&
    labels.every(label => /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/i.test(label));
  return valid ? undefined : "Enter a hostname such as shop.example.com.";
}

/** TLS strategies with what they mean, for the selects. The DNS ones also need a provider (project level). */
export const TLS_STRATEGY_LABELS: Record<TlsStrategy, string> = {
  auto_http01: "Automatic, HTTP challenge",
  auto_dns01: "Automatic, DNS challenge",
  wildcard_dns01: "Wildcard certificate, DNS challenge",
  manual: "Manual certificate",
  off: "No TLS (HTTP only)",
  platform_only: "Platform hostname only",
};

export const TLS_OPTIONS = TLS_STRATEGIES.map(value => ({ value, label: TLS_STRATEGY_LABELS[value] }));
