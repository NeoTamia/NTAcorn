import type { IncomingMessage, ServerResponse } from "node:http";
import { createServer, type Server } from "node:https";
import type { AddressInfo } from "node:net";
import type { TLSSocket } from "node:tls";
import { errorFields, silentLog, type Logger } from "../logger";
import type { HostPort } from "../env";
import type { ServerTlsOptions } from "./pki";

// Mutual TLS server of the agent (I23). Bun.serve verifies a client certificate against the CA but
// does not expose it to the handler (spike of lot K, Bun 1.5.0), so the subject cannot be checked
// there. node:https gives the verified peer certificate (`getPeerCertificate`) and
// `setSecureContext` for the renewal: this file serves the Elysia app through a small node to
// fetch adapter. A connection is dropped right after the handshake unless the client certificate
// was issued by the instance CA (requestCert, rejectUnauthorized) and carries the control plane
// subject, so an unauthorized client never reaches a route.

export interface MtlsServerOptions {
  tls: ServerTlsOptions;
  listen: HostPort;
  handler: (request: Request) => Response | Promise<Response>;
  /** Largest request body accepted. Default 16 MiB. */
  maxBodyBytes?: number | undefined;
  log?: Logger | undefined;
}

export interface MtlsServer {
  readonly port: number;
  /** New server certificate and key for the next handshakes (renewal); open connections keep theirs. */
  setIdentity(identity: { certificatePem: string; keyPem: string; caPem: string }): void;
  /** Stops listening and closes every connection, streams included. */
  stop(): Promise<void>;
}

const DEFAULT_MAX_BODY_BYTES = 16 * 1024 * 1024;

class BodyTooLarge extends Error {}

function readBody(request: IncomingMessage, limit: number): Promise<Uint8Array<ArrayBuffer>> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    request.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > limit) {
        reject(new BodyTooLarge());
        request.destroy();
        return;
      }
      chunks.push(chunk);
    });
    request.once("end", () => resolve(new Uint8Array(Buffer.concat(chunks))));
    request.once("error", reject);
  });
}

function toHeaders(request: IncomingMessage): Headers {
  const headers = new Headers();
  for (let index = 0; index + 1 < request.rawHeaders.length; index += 2)
    headers.append(request.rawHeaders[index] as string, request.rawHeaders[index + 1] as string);
  return headers;
}

function problem(response: ServerResponse, status: number, code: string, title: string): void {
  response.writeHead(status, { "content-type": "application/problem+json" });
  response.end(JSON.stringify({ type: code.toLowerCase().replaceAll("_", "-"), code, title, status }));
}

async function writeResponse(target: ServerResponse, response: Response, signal: AbortSignal): Promise<void> {
  const headers: Record<string, string> = {};
  response.headers.forEach((value, key) => {
    headers[key] = value;
  });
  target.writeHead(response.status, headers);
  if (!response.body) return void target.end();
  target.flushHeaders();
  const reader = response.body.getReader();
  const cancel = () => void reader.cancel().catch(() => undefined);
  signal.addEventListener("abort", cancel, { once: true });
  try {
    for (;;) {
      // oxlint-disable-next-line no-await-in-loop -- chunks are written in order
      const { done, value } = await reader.read();
      if (done) break;
      target.write(value);
    }
    target.end();
  } finally {
    signal.removeEventListener("abort", cancel);
  }
}

export async function startMtlsServer(options: MtlsServerOptions): Promise<MtlsServer> {
  const log = options.log ?? silentLog;
  const maxBodyBytes = options.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES;
  const { tls } = options;
  const allowed = (socket: TLSSocket) => {
    if (!socket.authorized) return false;
    // A CN given twice comes as an array: never an allowed client.
    const cn = socket.getPeerCertificate()?.subject?.CN;
    return typeof cn === "string" && tls.isAllowedClient({ subject: { CN: cn } });
  };

  const server: Server = createServer(
    {
      cert: tls.cert,
      key: tls.key,
      ca: tls.ca,
      requestCert: tls.requestCert,
      rejectUnauthorized: tls.rejectUnauthorized,
      minVersion: "TLSv1.2",
    },
    (request, response) => void serve(request, response)
  );

  server.on("secureConnection", (socket: TLSSocket) => {
    if (allowed(socket)) return;
    log("warn", "agent.client_rejected", { reason: socket.authorized ? "subject" : "certificate" });
    socket.destroy();
  });
  // Handshakes refused by rejectUnauthorized (no certificate, another CA) end here.
  server.on("tlsClientError", () => log("warn", "agent.client_rejected", { reason: "handshake" }));

  async function serve(request: IncomingMessage, response: ServerResponse): Promise<void> {
    // Checked again per request: the TLS check above is the gate, this one a safety net.
    if (!allowed(request.socket as TLSSocket)) return problem(response, 403, "FORBIDDEN", "Forbidden");
    const controller = new AbortController();
    response.once("close", () => controller.abort());
    const started = performance.now();
    try {
      const method = request.method ?? "GET";
      const body = method === "GET" || method === "HEAD" ? undefined : await readBody(request, maxBodyBytes);
      // The Host header is the client's: routes only look at the path.
      const url = new URL(request.url ?? "/", "https://agent.invalid");
      const answer = await options.handler(
        new Request(url, { method, headers: toHeaders(request), body, signal: controller.signal })
      );
      log("info", "agent.request", {
        method,
        route: url.pathname,
        status: answer.status,
        durationMs: Math.round(performance.now() - started),
      });
      await writeResponse(response, answer, controller.signal);
    } catch (error) {
      if (error instanceof BodyTooLarge) return problem(response, 413, "PAYLOAD_TOO_LARGE", "Request body too large");
      log("error", "agent.request_failed", errorFields(error));
      if (!response.headersSent) problem(response, 500, "INTERNAL_ERROR", "Internal server error");
      else response.destroy();
    }
  }

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(options.listen.port, options.listen.hostname, () => {
      server.off("error", reject);
      resolve();
    });
  });

  return {
    port: (server.address() as AddressInfo).port,
    setIdentity(identity) {
      server.setSecureContext({ cert: identity.certificatePem, key: identity.keyPem, ca: identity.caPem });
    },
    async stop() {
      await new Promise<void>(resolve => {
        server.close(() => resolve());
        server.closeAllConnections();
      });
    },
  };
}
