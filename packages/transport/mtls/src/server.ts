import { once } from "node:events";
import type { IncomingMessage, ServerResponse } from "node:http";
import { createServer, type Server } from "node:https";
import type { AddressInfo } from "node:net";
import type { TLSSocket } from "node:tls";
import { AcornError } from "@neotamia/ntacorn-contracts";
import { certificateMatchesKey, parseCertificate } from "./certificate";
import { assertSubject } from "./names";

// The agent's side of I23. `Bun.serve` requests and verifies client certificates (`requestCert`,
// `rejectUnauthorized`, and it refuses a certificate without the clientAuth usage) but does not
// expose the peer certificate to the handler, so it cannot check the CN. node:https does
// (`getPeerCertificate`): serveMtls bridges it to a Web `fetch` handler such as `app.handle` of
// Elysia, streaming responses so server-sent events flow as they are written.

export interface ServerTlsInput {
  certificatePem: string;
  keyPem: string;
  caPem: string;
  /** CN a client certificate must carry, `control-plane:<instanceId>` (I23). */
  allowedClientSubject: string;
}

/** TLS options of the agent server: client certificate required and checked against the CA. */
export interface ServerTlsOptions {
  cert: string;
  key: string;
  ca: string;
  requestCert: true;
  rejectUnauthorized: true;
  minVersion: "TLSv1.3";
  /** True when a verified peer certificate carries the allowed subject (and only one CN). */
  isAllowedClient(peer: { subject?: { CN?: string | string[] | undefined } | undefined } | undefined): boolean;
}

/** Checks the identity files once, so a bad state directory fails at start and not per handshake. */
export function serverTlsOptions(input: ServerTlsInput): ServerTlsOptions {
  parseCertificate(input.caPem);
  if (!certificateMatchesKey(input.certificatePem, input.keyPem))
    throw new AcornError("VALIDATION_ERROR", "The server certificate does not match its key");
  const allowed = assertSubject(input.allowedClientSubject);
  return {
    cert: input.certificatePem,
    key: input.keyPem,
    ca: input.caPem,
    requestCert: true,
    rejectUnauthorized: true,
    minVersion: "TLSv1.3",
    isAllowedClient: peer => peer?.subject?.CN === allowed,
  };
}

export interface MtlsServerOptions {
  tls: ServerTlsOptions;
  /** Default `127.0.0.1`. */
  hostname?: string | undefined;
  /** 0 picks a free port. */
  port: number;
  /** Web handler, `app.handle` for an Elysia app. `request.signal` aborts when the client leaves. */
  fetch(request: Request): Response | Promise<Response>;
  /** Largest request body. Default 16 MiB. */
  maxBodyBytes?: number | undefined;
}

export interface MtlsServer {
  readonly port: number;
  /** `https://<hostname>:<port>`. */
  readonly url: string;
  /** Swaps the server identity (certificate renewal) for the next handshakes. */
  reload(tls: ServerTlsOptions): void;
  /** Stops listening and closes every connection, streams included. */
  stop(): Promise<void>;
}

const problemBody = (status: number, code: string, title: string) =>
  JSON.stringify({ type: code.toLowerCase().replaceAll("_", "-"), code, title, status });

function sendProblem(response: ServerResponse, status: number, code: string, title: string): void {
  response.writeHead(status, { "content-type": "application/problem+json" });
  response.end(problemBody(status, code, title));
}

async function readBody(request: IncomingMessage, maxBytes: number): Promise<Uint8Array<ArrayBuffer> | null> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request as AsyncIterable<Buffer>) {
    size += chunk.length;
    if (size > maxBytes) return null;
    chunks.push(chunk);
  }
  const body = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    body.set(chunk, offset);
    offset += chunk.length;
  }
  return body;
}

function toHeaders(request: IncomingMessage): Headers {
  const headers = new Headers();
  for (const [name, value] of Object.entries(request.headers)) {
    if (value === undefined || name.startsWith(":")) continue;
    for (const entry of Array.isArray(value) ? value : [value]) headers.append(name, entry);
  }
  return headers;
}

/** Writes the Web response, chunk by chunk, until it ends or the client leaves. */
async function writeResponse(response: Response, target: ServerResponse, signal: AbortSignal): Promise<void> {
  const headers: Record<string, string | string[]> = {};
  response.headers.forEach((value, name) => {
    if (name !== "set-cookie") headers[name] = value;
  });
  const cookies = response.headers.getSetCookie();
  if (cookies.length > 0) headers["set-cookie"] = cookies;
  target.writeHead(response.status, headers);
  if (!response.body) {
    target.end();
    return;
  }
  // Node holds the headers until the first body write: a stream that starts quiet must not wait.
  target.flushHeaders();
  const reader = response.body.getReader();
  const cancel = () => void reader.cancel().catch(() => undefined);
  signal.addEventListener("abort", cancel, { once: true });
  try {
    for (;;) {
      // oxlint-disable-next-line no-await-in-loop -- a stream is read one chunk after the other
      const { done, value } = await reader.read();
      if (done) break;
      // oxlint-disable-next-line no-await-in-loop -- backpressure: wait until the socket drains
      if (!target.write(value)) await Promise.race([once(target, "drain"), once(target, "close")]);
      if (signal.aborted) return;
    }
    target.end();
  } catch {
    // The handler's stream failed: cut the connection so the client sees an incomplete response.
    target.destroy();
  } finally {
    signal.removeEventListener("abort", cancel);
  }
}

/**
 * HTTPS server with mutual TLS for a Web `fetch` handler. A client without a certificate of the CA
 * fails the handshake; a verified client whose CN is not the allowed subject gets a 403 FORBIDDEN
 * problem and never reaches the handler.
 */
export async function serveMtls(options: MtlsServerOptions): Promise<MtlsServer> {
  let tls = options.tls;
  const hostname = options.hostname ?? "127.0.0.1";
  const maxBodyBytes = options.maxBodyBytes ?? 16 * 1024 * 1024;

  async function handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const socket = request.socket as TLSSocket;
    if (!socket.authorized || !tls.isAllowedClient(socket.getPeerCertificate())) {
      sendProblem(response, 403, "FORBIDDEN", "Forbidden");
      return;
    }
    const controller = new AbortController();
    response.once("close", () => controller.abort());
    const method = request.method ?? "GET";
    const body = method === "GET" || method === "HEAD" ? undefined : await readBody(request, maxBodyBytes);
    if (body === null) {
      sendProblem(response, 413, "PAYLOAD_TOO_LARGE", "Request body too large");
      return;
    }
    const url = new URL(request.url ?? "/", `https://${request.headers.host ?? hostname}`);
    let answer: Response;
    try {
      answer = await options.fetch(
        new Request(url, { method, headers: toHeaders(request), body: body ?? null, signal: controller.signal })
      );
    } catch {
      sendProblem(response, 500, "INTERNAL_ERROR", "Internal server error");
      return;
    }
    await writeResponse(answer, response, controller.signal);
  }

  const server: Server = createServer(
    {
      cert: tls.cert,
      key: tls.key,
      ca: tls.ca,
      requestCert: tls.requestCert,
      rejectUnauthorized: tls.rejectUnauthorized,
      minVersion: tls.minVersion,
    },
    (request, response) => {
      handle(request, response).catch(() => {
        if (!response.headersSent) sendProblem(response, 500, "INTERNAL_ERROR", "Internal server error");
        else response.destroy();
      });
    }
  );
  server.listen(options.port, hostname);
  await Promise.race([
    once(server, "listening"),
    once(server, "error").then(([error]) => {
      throw error;
    }),
  ]);
  const port = (server.address() as AddressInfo).port;
  const host = hostname.includes(":") ? `[${hostname}]` : hostname;

  return {
    port,
    url: `https://${host}:${port}`,
    reload(next) {
      server.setSecureContext({ cert: next.cert, key: next.key, ca: next.ca, minVersion: next.minVersion });
      tls = next;
    },
    async stop() {
      const closed = new Promise<void>(resolve => server.close(() => resolve()));
      server.closeAllConnections();
      await closed;
    },
  };
}
