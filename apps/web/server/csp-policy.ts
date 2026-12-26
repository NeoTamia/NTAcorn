/** github.com, where the GitHub App manifest goes when ACORN_GITHUB_WEB_URL is unset. */
export const DEFAULT_GITHUB_WEB_URL = "https://github.com";

/**
 * The origin the GitHub App manifest form is posted to (lot X, /git): the configured GitHub web
 * URL (ACORN_GITHUB_WEB_URL, a GitHub Enterprise Server), else github.com. The API refuses to start
 * with a malformed value, so one that is not an http(s) URL falls back to github.com here rather
 * than break every page.
 */
export function githubOrigin(githubWebUrl: string | undefined): string {
  const url = githubWebUrl ? URL.parse(githubWebUrl) : null;
  return url && (url.protocol === "https:" || url.protocol === "http:") ? url.origin : DEFAULT_GITHUB_WEB_URL;
}

/**
 * The Content-Security-Policy of a rendered page, with its script nonce. The API is reached over
 * HTTPS and, for the terminal (lot X), over a WebSocket on the same host: CSP3 does not let an
 * `https:` source match a `wss:` URL, so the socket origin is listed on its own.
 */
export function contentSecurityPolicy(nonce: string, apiBaseUrl: string, githubWebUrl?: string): string {
  const api = new URL(apiBaseUrl);
  const socket = `${api.protocol === "https:" ? "wss:" : "ws:"}//${api.host}`;
  return [
    "default-src 'self'",
    `script-src 'self' 'nonce-${nonce}'`,
    // Vue style bindings and Nuxt's inlined component styles.
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data:",
    `connect-src 'self' ${api.origin} ${socket}`,
    "object-src 'none'",
    "base-uri 'self'",
    // The GitHub App manifest is posted to GitHub as a form (lot X, /git).
    `form-action 'self' ${githubOrigin(githubWebUrl)}`,
    "frame-ancestors 'none'",
  ].join("; ");
}
