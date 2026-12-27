# acorn-agent

The NTAcorn node daemon (NTA-18, lot K of M2). It runs on every remote Docker node next to its own
`acorn-caddy`, and the control plane drives it over mutual TLS (M2-A). It reuses the M1 Docker logic
as is: `createDockerRuntime` (with the node's `serverId`), the `image` and `dockerfile` builders, the
git CLI fetcher and the Caddy edge labels.

```text
control plane --mTLS--> acorn-agent --unix socket--> Docker engine
                             |                          `--> acorn-caddy (acorn-platform network)
                             `-- once, at the first start: GET /api/v1/agents/ca,
                                 then POST /api/v1/agents/join
```

## Running a node

`deploy/agent/compose.yaml` starts `acorn-agent` and `acorn-caddy` (network `acorn-platform`, Docker
socket, state volume `acorn-agent-state`). Every port binds to `ACORN_BIND_ADDRESS`, `127.0.0.1` by
default; a real node sets its public address.

```bash
DOCKER_GID=$(stat -c %g /var/run/docker.sock) \
ACORN_CONTROL_PLANE_URL=https://acorn.example.com ACORN_CA_FINGERPRINT=<from the join command> \
ACORN_JOIN_TOKEN=<token from acorn server add> \
ACORN_AGENT_ENDPOINT=https://node-2.example.com:7443 ACORN_BIND_ADDRESS=203.0.113.10 \
docker compose -f deploy/agent/compose.yaml up -d
```

| Variable                         | Default                      | Meaning                                                          |
| -------------------------------- | ---------------------------- | ---------------------------------------------------------------- |
| `ACORN_AGENT_ENDPOINT`           | required                     | `https://host:port` the control plane calls; its host is the SAN |
| `ACORN_CONTROL_PLANE_URL`        | first start only             | API the agent joins, `https` (plain `http` on localhost only)    |
| `ACORN_CA_FINGERPRINT`           | first start only             | SHA-256 of the instance CA (NTA-112), checked before the join    |
| `ACORN_JOIN_TOKEN`               | first start only             | One-time join token (I22); never logged nor stored               |
| `ACORN_JOIN_TOKEN_FILE`          | unset                        | File holding the token, read once at start; wins over the above  |
| `ACORN_AGENT_LISTEN`             | `0.0.0.0:7443`               | mTLS listener, `host:port` or `[ipv6]:port`                      |
| `ACORN_AGENT_STATE_DIR`          | `/var/lib/acorn`             | Identity, Compose projects, build clones                         |
| `ACORN_DOCKER_SOCKET`            | `/var/run/docker.sock`       | Docker engine of the node                                        |
| `ACORN_EDGE_CONTAINER`           | `acorn-caddy`                | Edge the runtime attaches to exposed networks                    |
| `ACORN_EDGE_PROBE_ADDRESS`       | `<ACORN_EDGE_CONTAINER>:443` | HTTPS listener the certificate probes reach (M2-G)               |
| `ACORN_GIT_ALLOW_FILE_URLS`      | `false`                      | Test only: lets builds clone `file://` repositories              |
| `ACORN_ALLOW_HTTP_CONTROL_PLANE` | `false`                      | Development only: lets the first join use plain `http` elsewhere |

The first join brings the CA the agent trusts from then on, and carries the join token: over plain
HTTP, whoever answers first could pose as the control plane or take the node's place. The agent
therefore refuses an `http` control plane URL for the join unless its host is `localhost`,
`127.0.0.0/8` or `::1`. `ACORN_ALLOW_HTTP_CONTROL_PLANE=true` lifts that check for a development
or test network only; never set it on a node reached over an untrusted network. The join request
follows no redirect.

**The instance CA is pinned by the join command (NTA-112).** `acorn server add` and `acorn server
token` print `ACORN_CA_FINGERPRINT`, the SHA-256 of the instance CA certificate (the DER, in hex;
colons and upper case are accepted, as `openssl x509 -fingerprint -sha256` prints it). On the first
start the agent first reads `GET /api/v1/agents/ca`, which is public and carries no secret, and
compares the fingerprint of the certificate it gets: another CA, or none, stops the agent with
`AGENT_REJECTED` before the join token and the CSR are sent. The join answer must then bring the
same CA. A control plane reached by mistake, or an attacker on the path who answers with their own
CA, therefore never gets the node. Without `ACORN_CA_FINGERPRINT` (a join command of an older
control plane) the agent logs `agent.ca_not_pinned` and trusts the CA the join returns, as before.

With `ACORN_JOIN_TOKEN_FILE=<path on the node>`, `deploy/agent/compose.yaml` mounts that file as the
secret `/run/secrets/acorn_join_token` and points the agent at it, so the token never shows in
`docker inspect`. The mount keeps the file's owner and mode: make it readable by uid 1000, the
image's `bun` user (`chown 1000`, mode 0600 or 0400). An empty file means no token.

Compose only: `ACORN_AGENT_IMAGE`, `ACORN_AGENT_CONTAINER`, `ACORN_AGENT_PORT` (7443),
`ACORN_CADDY_IMAGE`, `ACORN_EDGE_HTTP_PORT` (80), `ACORN_EDGE_HTTPS_PORT` (443),
`ACORN_PLATFORM_NETWORK` (`acorn-platform`), `ACORN_DOCKER_SOCKET_PATH` (host socket, for a
Docker-in-Docker node), `DOCKER_GID` (group of the socket on the host).

## Join and state (spec M2 4.3)

On the first start the agent makes an ECDSA P-256 key and a CSR (SAN: the endpoint host), checks the
CA of `AGENT_CA_PATH` against `ACORN_CA_FINGERPRINT` when it is set, then calls `AGENT_JOIN_PATH`
with `{ token, csrPem, endpoint, agentVersion }`. The control plane signs only an ECDSA P-256 key
(security review L6), and refuses an endpoint whose host is not the one declared for the server,
when one was (L5). It retries network failures and
5xx answers with a backoff, and stops at once on 401 (`JOIN_TOKEN_INVALID`). Before trusting the
answer it checks that the certificate matches its key and was issued by the returned CA, and that
`controlPlaneSubject` is `control-plane:<instanceId>`.

The CSR's CN is `agent:<endpoint host>`: the agent does not know its server slug before the join, and
`CertificateAuthority.signCsr` sets the CN `agent:<slug>` itself.

`<ACORN_AGENT_STATE_DIR>/identity` (mode 0700) then holds `agent.json` (server and instance ids,
control plane subject, endpoint; 0600), `agent-key.pem` (0600), `agent-cert.pem`, `ca.pem` and, during
a renewal, `pending-key.pem` (0600). Each file is written to a temporary name and renamed. Later
starts reuse this state and need neither the token nor the control plane URL. Removing the directory
and issuing a new token (`acorn server token <slug>`) joins again.

## Mutual TLS (I23): why `node:https`

A spike on Bun 1.5.0 showed that `Bun.serve` with `tls: { ca, requestCert: true, rejectUnauthorized:
true }` does verify the client chain, but exposes nothing of the client certificate to the handler
(no `getPeerCertificate` on the server or the request). The subject check of I23 is impossible there.
Lot L reached the same conclusion, so the agent serves through `serveMtls` of
`@neotamia/ntacorn-transport-mtls`, which runs `node:https` (as Bun implements it) in front of
`app.handle`:

- `requestCert` and `rejectUnauthorized` refuse a client without a certificate or from another CA
  during the handshake (TLS 1.3 only);
- a verified client whose CN is not the control plane subject saved at the join gets a 403
  `FORBIDDEN` problem and never reaches a route;
- responses stream chunk by chunk, so server-sent events flow as they are written;
- `reload(serverTlsOptions(...))` swaps the server certificate on renewal, without a restart.

Keys and CSRs come from L's `createCsr`, certificate checks from `inspectCertificate`,
`certificateMatchesKey` and `isIssuedBy`. The tests use L's `createOpensslCertificateAuthority` as
the instance CA (`tests/support/pki.ts`) and `mtlsFetch` as the control plane's client.

## Protocol notes for the client (lot L)

- **Operations.** `POST /v1/operations` answers 202 `{ operationId }`. The same `idempotencyKey`
  returns the same operation for one hour after it ends (a key reused for another kind is 422). A
  second `deploy` of a resource while one runs is 409 `DEPLOYMENT_STATE_CONFLICT`.
- **Events.** `GET /v1/operations/:id/events?after=<seq>` is `text/event-stream`: each message is
  `id: <seq>` and `data: <OperationEvent JSON>`, without an `event:` field. The stream ends after the
  `result` or `error` entry. A `: ping` comment comes every 15 s, well within the client's 60 s idle
  timeout. An unknown or expired operation
  is 404 `OPERATION_NOT_FOUND` before any stream.
- **Cancel.** `POST /v1/operations/:id/cancel` answers 202; the journal then ends with an `error`
  entry of code `CANCELLED`. Errors other than `AcornError` are journaled as `INTERNAL_ERROR`
  without their message.
- **Logs.** `GET /v1/logs?<RuntimeResourceRef>&<LogOptions>` streams `data: <LogLine JSON>`. A bad
  reference is a 422 problem before the stream; a failure during the stream sends one
  `event: error` message with `{ code, message }`, then ends it.
- **Resource commands** answer 202 (`restart`, `stop`, `remove`) or the `RuntimeStatus`. A reference
  whose `instanceId` or `serverId` is not this agent's is 422.
- **Health** reports `ok` (the Docker engine answers), `version` and `dockerVersion` (the engine's),
  `edge: { container, running }`, `serverId`, `agentVersion` and `certificateExpiresAt`. An edge that
  is down does not make `ok` false.
- **Renewal.** `POST /v1/certificate/csr` returns `{ csrPem }` for a new key kept on the node;
  `PUT /v1/certificate { certificatePem }` checks the issuer and the key, saves, swaps the TLS identity
  and returns `{ fingerprint, notAfter }`, the new value to pin. Without a pending CSR, or with a
  certificate of another key or CA, it is 422.

## Development

```bash
bun run --filter @neotamia/ntacorn-agent test:unit         # no Docker; needs openssl
bun run --filter @neotamia/ntacorn-agent test:integration  # real Docker, curl and openssl
```

The unit tests use ephemeral ports. The integration test uses the names and ports reserved to lot K:
agent on 18520, Compose project `ntacorn-lotk` with `acorn-caddy-lotk` on 18525 (HTTP) and 18526
(HTTPS) and a private `acorn-platform-lotk` network. It deploys a whoami over mTLS, checks it
through the edge, probes its `tls internal` certificate, then restarts, stops and removes it; a
second test does the same through lot L's `RemoteAgent` with a pinned fingerprint (loaded by path:
a workspace dependency on `agent-client`, which depends on this app for its types, would be a
cycle). Everything carrying the random instance label is removed at the end. `ACORN_CADDY_TEST_IMAGE` reuses an
`acorn-caddy` image (default `acorn-caddy:integration`, built from `deploy/caddy` when missing).

Known limit: a `follow` log stream of a quiet container keeps its Docker connection until the next
line or the container stops, after the client went away: the runtime's log merge only sees the
cancellation then.
