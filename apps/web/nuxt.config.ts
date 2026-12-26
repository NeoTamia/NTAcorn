import tailwindcss from "@tailwindcss/vite";

export default defineNuxtConfig({
  compatibilityDate: "2026-08-23",
  css: ["~/assets/css/main.css"],
  devtools: { enabled: false },
  nitro: { preset: "bun" },
  // Client rendering only: the administrator token lives in the tab's sessionStorage, so the server
  // could never render authenticated data.
  ssr: false,
  runtimeConfig: {
    apiBaseUrl: process.env.NUXT_API_BASE_URL ?? "http://localhost:8080",
    // The GitHub (Enterprise Server) the App manifest is posted to, allowed by the CSP's form-action
    // (server/csp-policy.ts). Server only. Read from ACORN_GITHUB_WEB_URL, the API's variable, when
    // the server starts or builds; a built image takes NUXT_GITHUB_WEB_URL at run time.
    githubWebUrl: process.env.ACORN_GITHUB_WEB_URL ?? "",
    public: {
      apiBaseUrl: process.env.NUXT_PUBLIC_API_BASE_URL ?? "http://localhost:8080",
    },
  },
  routeRules: {
    "/**": {
      headers: {
        "Cross-Origin-Opener-Policy": "same-origin",
        "Permissions-Policy": "camera=(), geolocation=(), microphone=()",
        "Referrer-Policy": "strict-origin-when-cross-origin",
        "X-Content-Type-Options": "nosniff",
        "X-Frame-Options": "DENY",
      },
    },
  },
  // Type checking runs in `bun run typecheck` (bun check + @vue/content-mapper): Nuxt's built-in
  // checker uses vue-tsc, which cannot run on TypeScript 7.
  typescript: { strict: true, typeCheck: false },
  vite: { plugins: [tailwindcss()] },
});
