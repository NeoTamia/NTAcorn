// The outside world of the M4 acceptance (tests/m4/run.ts): the fake GitHub of S5 (the same driver
// as the M3 acceptance) and the fake OIDC provider of lot U, both from packages/test-utils.
//
// Each fake listens on an ephemeral loopback port and announces that origin in what it serves. The
// installed API runs in a container of the `host` Docker-in-Docker, where the loopback is its own:
// so each fake is published through a small proxy on a fixed port and a `*.m4.localhost` name, on
// the machine's loopback (the browser, which resolves *.localhost itself) and on the gateway of the
// Compose network (the API container, through a host entry). The proxy rewrites the fake's own
// origin into that public one, in bodies and redirects, so every URL a fake hands out works from
// both sides. The fakes are unchanged.
import type { Server } from "bun";
import { createFakeOidcProvider, type FakeOidcProvider } from "../../packages/test-utils/src/oidc/index";
import { startGitHub, type GitHubDriver } from "../poc/m3/github";

export interface PublishedFake {
  /** `http://<name>:<port>`, the origin the fake announces through the proxy. */
  origin: string;
  stop(): Promise<void>;
}

const TEXT_TYPES = /json|text|html|xml|javascript|x-www-form-urlencoded/;

/**
 * Proxies `upstream` (the fake's own origin) on each address at `port`, with `upstream` replaced by
 * `publicOrigin` in text bodies and in the Location header.
 */
export function publish(input: {
  upstream: string;
  publicOrigin: string;
  addresses: string[];
  port: number;
}): PublishedFake {
  const rewrite = (text: string) => text.replaceAll(input.upstream, input.publicOrigin);
  const handle = async (request: Request): Promise<Response> => {
    const incoming = new URL(request.url);
    const target = `${input.upstream}${incoming.pathname}${incoming.search}`;
    const headers = new Headers(request.headers);
    headers.delete("host");
    headers.delete("accept-encoding");
    // A fake closes idle connections after 10 s (Bun's default): no pooled socket is reused.
    headers.set("connection", "close");
    const body = request.method === "GET" || request.method === "HEAD" ? undefined : await request.arrayBuffer();
    const response = await fetch(target, {
      method: request.method,
      headers,
      body,
      redirect: "manual",
      keepalive: false,
    });
    const out = new Headers(response.headers);
    out.delete("content-length");
    out.delete("content-encoding");
    const location = out.get("location");
    if (location) out.set("location", rewrite(location));
    const type = out.get("content-type") ?? "";
    const payload = TEXT_TYPES.test(type) ? rewrite(await response.text()) : await response.arrayBuffer();
    return new Response(payload, { status: response.status, statusText: response.statusText, headers: out });
  };
  const servers: Server<undefined>[] = input.addresses.map(hostname =>
    // The API's calls through a proxy are short; a slow upstream still gets a minute.
    Bun.serve({ hostname, port: input.port, idleTimeout: 60, fetch: handle })
  );
  return {
    origin: input.publicOrigin,
    async stop() {
      await Promise.all(servers.map(server => server.stop(true)));
    },
  };
}

export interface Fakes {
  github: GitHubDriver;
  githubOrigin: string;
  oidc: FakeOidcProvider;
  oidcOrigin: string;
  stop(): Promise<void>;
}

export async function startFakes(input: {
  /** Where the proxies listen: the loopback and the Compose network's gateway. */
  addresses: string[];
  github: { host: string; port: number };
  oidc: { host: string; port: number; clientId: string; clientSecret: string };
}): Promise<Fakes> {
  const githubOrigin = `http://${input.github.host}:${input.github.port}`;
  const oidcOrigin = `http://${input.oidc.host}:${input.oidc.port}`;
  const github = await startGitHub(0);
  const oidc = await createFakeOidcProvider({
    clientId: input.oidc.clientId,
    clientSecret: input.oidc.clientSecret,
    // The issuer is compared as a string with the discovery document and every ID token: the
    // public name, which the API is configured with.
    issuer: oidcOrigin,
  });
  const proxies = [
    publish({
      upstream: github.fake.url,
      publicOrigin: githubOrigin,
      addresses: input.addresses,
      port: input.github.port,
    }),
    publish({ upstream: oidc.origin, publicOrigin: oidcOrigin, addresses: input.addresses, port: input.oidc.port }),
  ];
  return {
    github,
    githubOrigin,
    oidc,
    oidcOrigin,
    async stop() {
      await Promise.all(proxies.map(proxy => proxy.stop()));
      await Promise.allSettled([github.stop(), oidc.close()]);
    },
  };
}

// --- Control API ----------------------------------------------------------------------------------

/** One operation the Playwright specs ask the run for: GitHub's side, Docker observations. */
export type Handler = (args: Record<string, unknown>) => Promise<unknown>;

/**
 * The run's control API, on the loopback only: the specs (another process) call `POST /<name>` with
 * a JSON object and get `{ result }` or `{ error }`. It is how a test pushes to the fake GitHub or
 * looks into a Docker host; NTAcorn itself is only driven through the browser.
 */
export function startControl(port: number, handlers: Record<string, Handler>): Server<undefined> {
  return Bun.serve({
    hostname: "127.0.0.1",
    port,
    // An operation may wait on Docker and a webhook round trip, past Bun's 10 s default.
    idleTimeout: 0,
    async fetch(request) {
      const name = new URL(request.url).pathname.slice(1);
      const handler = handlers[name];
      if (request.method !== "POST" || !handler)
        return Response.json({ error: `no operation ${name}` }, { status: 404 });
      try {
        const args = (await request.json()) as Record<string, unknown>;
        return Response.json({ result: (await handler(args)) ?? null });
      } catch (error) {
        return Response.json({ error: error instanceof Error ? error.message : String(error) }, { status: 500 });
      }
    },
  });
}
