/**
 * The Content-Security-Policy of a rendered page, with its script nonce. The API is reached over
 * HTTPS and, for the terminal (lot X), over a WebSocket on the same host: CSP3 does not let an
 * `https:` source match a `wss:` URL, so the socket origin is listed on its own.
 */
export function contentSecurityPolicy(nonce: string, apiBaseUrl: string): string {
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
    // The GitHub App manifest is posted to GitHub as a form (lot X, /git): GitHub Enterprise
    // Server would need its own origin here.
    "form-action 'self' https://github.com",
    "frame-ancestors 'none'",
  ].join("; ");
}
