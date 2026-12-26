// Content-Security-Policy with a fresh nonce per rendered page. Nuxt inlines its runtime config and
// import map, whose content changes with the environment, so a build-time hash cannot allow them.
// Production only: the Vite dev server injects its own client and HMR socket.
export default defineNitroPlugin(nitroApp => {
  if (import.meta.dev) return;

  nitroApp.hooks.hook("render:html", (html, { event }) => {
    const nonce = crypto.randomUUID();
    const withNonce = (chunk: string) => chunk.replaceAll("<script", `<script nonce="${nonce}"`);
    html.head = html.head.map(withNonce);
    html.bodyPrepend = html.bodyPrepend.map(withNonce);
    html.body = html.body.map(withNonce);
    html.bodyAppend = html.bodyAppend.map(withNonce);

    const api = new URL(useRuntimeConfig(event).public.apiBaseUrl).origin;
    setResponseHeader(
      event,
      "Content-Security-Policy",
      [
        "default-src 'self'",
        `script-src 'self' 'nonce-${nonce}'`,
        // Vue style bindings and Nuxt's inlined component styles.
        "style-src 'self' 'unsafe-inline'",
        "img-src 'self' data:",
        `connect-src 'self' ${api}`,
        "object-src 'none'",
        "base-uri 'self'",
        // The GitHub App manifest is posted to GitHub as a form (lot X, /git): GitHub Enterprise
        // Server would need its own origin here.
        "form-action 'self' https://github.com",
        "frame-ancestors 'none'",
      ].join("; ")
    );
  });
});
