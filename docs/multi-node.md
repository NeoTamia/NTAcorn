# M2 acceptance: multi-node agent

Milestone M2 (`ntacorn-m2-spec.md`, kept outside the repository): the control plane drives one or
more remote Docker nodes without SSH. Each node runs `acorn-agent` and its own `acorn-caddy`; the
control plane calls the agent over mutual TLS, and the agent calls the control plane once, to join.
This page describes the automated acceptance on a node simulated with Docker-in-Docker, then the
manual procedure for a real second host.

## Running the acceptance

```bash
bun install --frozen-lockfile
bun run test:acceptance:m2                      # the nine criteria, criterion 9 runs the M1 acceptance
bun run test:acceptance:m2 --skip-checks        # criteria 1 to 8 only, as in CI
bun run test:acceptance:m2 --report report.md   # also writes the verdicts and their evidence
bun run test:acceptance:m2 --keep               # leaves everything in place to inspect it
```

Prerequisites: Docker with the Compose and Buildx plugins and the right to run a privileged
container, Git, curl, openssl, and these free loopback ports, each movable with its variable:

| Port  | Variable             | Use                                             |
| ----- | -------------------- | ----------------------------------------------- |
| 55510 | `M2_POSTGRES_PORT`   | PostgreSQL of the control plane                 |
| 56430 | `M2_REDIS_PORT`      | Redis of the control plane                      |
| 18560 | `M2_API_PORT`        | API on the host (and the join relay, see below) |
| 18561 | `M2_AGENT_PORT`      | `acorn-agent` of node 2 (mTLS)                  |
| 18562 | `M2_NODE_HTTP_PORT`  | `acorn-caddy` of node 2, HTTP                   |
| 18563 | `M2_NODE_HTTPS_PORT` | `acorn-caddy` of node 2, HTTPS                  |
| 18564 | `M2_EDGE_HTTP_PORT`  | `acorn-caddy-m2`, edge of the local server      |
| 18565 | `M2_EDGE_HTTPS_PORT` | same, HTTPS                                     |

Nothing reads `.env` or `~/.acorn`. The run uses the Compose projects `ntacorn-m2` (control plane,
`M2_COMPOSE_PROJECT`), `ntacorn-m2-edge` (edge of the local server, `M2_EDGE_COMPOSE_PROJECT`) and
`ntacorn-m2-node2` (node 2, `M2_NODE_COMPOSE_PROJECT`, container `M2_NODE_CONTAINER`), the edge
container `acorn-caddy-m2` (`M2_EDGE_CONTAINER`) on the network `acorn-platform-m2`
(`M2_PLATFORM_NETWORK`), and the images `<control plane project>/agent:local` and
`<control plane project>/acorn-caddy:local`, built from the checkout (`M2_AGENT_IMAGE` and
`M2_CADDY_IMAGE` reuse existing images instead). Criterion 9 then runs the M1 acceptance on the same
ports, edge container, network and image, with the Compose projects `ntacorn-m2-poc` and
`ntacorn-m2-edge`. Lot J2 ran it next to other runs on one daemon with:

```bash
M2_COMPOSE_PROJECT=ntacorn-j2 M2_NODE_COMPOSE_PROJECT=ntacorn-j2-node2 M2_NODE_CONTAINER=ntacorn-j2-node2 \
M2_EDGE_CONTAINER=acorn-caddy-j2 M2_PLATFORM_NETWORK=acorn-platform-j2 \
M2_POSTGRES_PORT=55650 M2_REDIS_PORT=56660 M2_API_PORT=18780 M2_AGENT_PORT=18781 \
M2_NODE_HTTP_PORT=18782 M2_NODE_HTTPS_PORT=18783 M2_EDGE_HTTP_PORT=18784 M2_EDGE_HTTPS_PORT=18785 \
bun run test:acceptance:m2
```

Lot J8 ran it with the projects `ntacorn-j8-m2`, `ntacorn-j8-m2-node2` and `ntacorn-j8-m2-edge`, the
edge container `acorn-caddy-j8m2` on `acorn-platform-j8m2`, PostgreSQL 55711, Redis 56721 and the
ports 18980 to 18985 (API, agent, node edge HTTP and HTTPS, local edge HTTP and HTTPS).

### Layout

```text
host Docker engine (server "local")              node 2: docker:29.10.1-dind, privileged
  ntacorn-m2: postgres, redis                      deploy/agent/compose.yaml (project ntacorn-agent)
  ntacorn-m2-edge: acorn-caddy-m2                    acorn-agent  <- image built from docker/Dockerfile
  API: bun apps/api/src/index.ts, 127.0.0.1:18560    acorn-caddy  <- image built from deploy/caddy
    |                                                 own images, containers, networks, volumes
    `-- mTLS --> https://127.0.0.1:18561 ---------> 7443
  join relay <gateway of ntacorn-m2-node2>:18560 <-- GET /api/v1/agents/ca, POST /api/v1/agents/join, once
```

[`tests/poc/m2.ts`](../tests/poc/m2.ts):

1. compiles the CLI and runs it with its own `HOME`; builds the `agent` target of
   `docker/Dockerfile` and the `acorn-caddy` image;
2. starts PostgreSQL and Redis ([`tests/poc/m2/compose.yaml`](../tests/poc/m2/compose.yaml)), the
   edge of the local server from [`deploy/edge/compose.yaml`](../deploy/edge/compose.yaml) as
   shipped, with its container, ports and platform network moved (`ACORN_EDGE_*`,
   `ACORN_PLATFORM_NETWORK`), then node 2 ([`tests/poc/m2/node2.compose.yaml`](../tests/poc/m2/node2.compose.yaml)): a
   `docker:<pinned version>-dind` container whose engine also listens on a socket in a temporary
   directory of the host, owned by the host user's group, so the script can observe the node with
   `docker -H unix://...` and load the two images and whoami into it;
3. starts the API on the host as the M1 acceptance does, with the M2 variables (instance CA in the
   run's directory, `ACORN_PUBLIC_URL` on the relay, a 5 s heartbeat so criterion 5 does not wait);
4. replays the criteria below through the CLI, then removes what it created: node 2 and its
   anonymous `/var/lib/docker` volume (which holds every remote object), the objects labelled with
   the run's instance id on the host, the three Compose projects with their volumes, the two images
   and the temporary directory.

**Why the agent image runs inside node 2**, rather than `bun apps/agent` on the host pointed at the
node's socket: it is what an operator runs. The run then covers the `agent` image (Docker CLI, Compose and Buildx
from Docker's APT repository against a newer engine, openssl, the `bun` user in the socket's group, no
SSH), `deploy/agent/compose.yaml` as shipped (only the test-only `file://` clone is added by
[`agent.override.yaml`](../tests/poc/m2/agent.override.yaml)), and a node that shares nothing with
the control plane: the Dockerfile build, the certificate probe of the node's edge and the clone all
happen on the node. The cost is a build of the image and a join relay.

**The join relay.** The API listens on the host loopback, which a container of the node cannot
reach. The script listens on the host side of the node's Compose network (its gateway) and forwards
`POST /api/v1/agents/join` only, the one call an agent makes to the control plane (M2-A); any other
request gets a 404. `ACORN_PUBLIC_URL` points at it, so the join command printed by
`acorn server add` is the one the run uses. On a real node, the agent reaches the public API URL.

**The sample app repository** is cloned twice from the same `file://` URL, as M2-B describes: by
the control plane to read `paas.yaml`, and by the agent to build. The script copies it into node 2
at the same path, owned by uid 1000 (the agent's `bun` user), and the override mounts it read-only
into `acorn-agent` with `ACORN_GIT_ALLOW_FILE_URLS=true`, which a real node never sets.

The CI job `M2 acceptance` (`.github/workflows/ci.yaml`) runs it with `--skip-checks` on a GitHub
runner, which allows privileged containers, and uploads the report. The `quality`, `integration`
and `M1 acceptance` jobs are criterion 9.

## The criteria and how they are verified

| #   | Criterion (spec M2 6.5)                                                                    | What the script does and checks                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| --- | ------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | `acorn server add node-2` gives a one-time token, the agent joins, `server list` online    | `acorn server add node-2 --base-domain node-2.ntacorn.localhost` (`pending`, token never printed); `deploy/agent/compose.yaml` started in node 2 with the values of the join command, the token in a file (`ACORN_JOIN_TOKEN_FILE`, absent from `docker inspect`); the join command's `ACORN_CA_FINGERPRINT` is the `openssl x509 -fingerprint -sha256` of the instance CA, and an agent given another fingerprint exits on `AGENT_REJECTED` before sending the token, which still joins afterwards (NTA-112); `acorn server list` shows `online`, the agent and Docker versions, the certificate expiry and the pinned fingerprint; `openssl version` in `acorn-agent` is 3.0 or later, and the Docker CLI, Compose and Buildx versions are reported; a second agent started with the same token exits on `JOIN_TOKEN_INVALID` |
| 2   | mTLS: a direct call without a client certificate or with one of another CA is refused      | `curl` to `https://127.0.0.1:18561/v1/health`, verified against the instance CA: refused during the handshake without a client certificate, and with a certificate of another CA carrying the control plane's CN. Controls: the instance CA with another CN gets 403 (I23), with `control-plane:<instanceId>` 200. No `ssh`, `sshd`, `scp` or `sftp` in the agent image, no `sshd` on node 2, which publishes only 7443, 80 and 443                                                                                                                                                                                                                                                                                                                                                                                             |
| 3   | `env create staging --server node-2`: `web` and `api` (built on node 2) over HTTPS         | `production` keeps a whoami on the local server. On `staging`: `web` (`traefik/whoami`) and `api` (sample app from Git, Dockerfile) deploy with `--wait`; the `acorn.local/...` image exists on node 2 and not on the host; the `paas.yaml` health check applies; both platform hostnames answer through node 2's edge, checked against its internal CA; no container or image of `staging` on the host engine                                                                                                                                                                                                                                                                                                                                                                                                                  |
| 4   | Logs, restart, stop and delete work remotely; delete keeps `retain` volumes                | `acorn logs <api deployment> --stream build` shows the build on the node; `acorn logs ... --follow --stream runtime` streams the app's start line; a `box` resource with `keep:/data:retain` and `scratch:/cache:delete` is restarted (new start time), stopped (container stopped, resource `stopped`) and deleted (no container left, only the `keep` volume on node 2)                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| 5   | Agent stopped: `offline` within 60 s, deploys fail at once; restarted: `online`, edge back | `docker stop acorn-agent` in node 2; `acorn server list` shows `offline` (measured); `acorn deploy web --wait` on `staging` fails with `AGENT_UNREACHABLE` within seconds; the node's edge is detached from the staging network by hand; `docker start acorn-agent`: `online` again, the agent logs `agent.identity_loaded` and no join, and the reconcile reattaches the edge                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| 6   | Reconcile at API start: active projects of both servers intact, orphans removed            | A container labelled as an orphan Compose project of the instance is started by hand on each engine (with the server label of that engine, I25); the API is restarted; both orphans disappear, every other container of the instance keeps its id on both engines, and both edges still serve their hostnames                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| 7   | `acorn domain list` shows `valid`, with the issuer and the expiry                          | On `web` and `api` of `staging` (probed by the agent on node 2) and `web` of `production` (probed by the API through `ACORN_EDGE_PROBE_ADDRESS`), every domain reaches the stored status `valid` (probe `active`, deviation 29), with the issuer of Caddy's internal CA and `notAfter`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| 8   | I20 and I21 are refused with their codes                                                   | `acorn env update staging --server local` gives `ENVIRONMENT_HAS_DEPLOYMENTS`; `acorn project update --network-scope project` on `shop` (environments on two servers) gives `NETWORK_SCOPE_SPANS_SERVERS`, and so does moving an environment of a project already in scope `project` to `node-2`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| 9   | Non-regression                                                                             | `bun run test:acceptance` (M1) on the same ports, including its own `bun run check` and integration tests; skipped by `--skip-checks`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |

## A real second host

Manual, and never run by the acceptance: deploying to a real server needs the owner's approval. The
control plane is assumed to run from `compose.production.yaml` behind `acorn-caddy`, reachable at
`https://api.acorn.example.com`, with `ACORN_PUBLIC_URL` set to that URL.

### Control plane

1. Keep `ACORN_CA_DIR` on the persistent state volume (`/var/lib/acorn/ca` in
   `compose.production.yaml`). It holds the instance CA key: losing it means every node joins again;
   leaking it lets anyone impersonate the control plane. Back it up with the database.
2. Check that the control plane can open TCP connections to the node's agent port (7443 by default)
   and that the node can reach `ACORN_PUBLIC_URL` over HTTPS. Nothing else crosses between them.

### Node

Prerequisites: Docker Engine with the Compose plugin, a checkout of this repository at the release
of the control plane (for `deploy/agent/compose.yaml` and `deploy/caddy`), a public address, and DNS
for the hostnames the node will serve (`*.node-2.example.com` with `--base-domain`, M2-F). The node
needs no SSH access for NTAcorn.

1. On the control plane side, register the node:

   ```bash
   acorn server add node-2 --name "Node 2" --base-domain node-2.example.com \
     --endpoint-host node-2.example.com
   ```

   The join token and command are printed once and the token expires after one hour; `acorn server
token node-2` issues a new one and revokes the previous. Treat the token as a secret: anyone who
   uses it first gets the node's place.

   `--endpoint-host` (optional, `expectedEndpointHost` of `POST /servers`, security review L5)
   declares the host of the agent's endpoint: the join command is filled in with it, and a join
   whose `ACORN_AGENT_ENDPOINT` has another host is refused (`VALIDATION_ERROR`) before the token
   is spent. Without it, any host is accepted, as before, and the holder of the token chooses
   where the heartbeat connects. `PATCH /servers/:id` changes it, `null` removes it. Whatever the
   host, a failed heartbeat only reports `AGENT_UNREACHABLE` with one message, so it tells nothing
   about the ports of that host.

2. On the node, open the agent port to the control plane only (firewall or security group), and 80
   and 443 to the clients of the hosted applications. Create the tmpfs directory of the deployment
   secret files (M5-A), owned by the agent's user and recreated at boot:

   ```bash
   printf 'd /run/acorn/secrets 0700 1000 1000 -\n' > /etc/tmpfiles.d/acorn.conf
   systemd-tmpfiles --create /etc/tmpfiles.d/acorn.conf
   ```

3. Start the agent with the command printed in step 1, filling in the placeholders:

   ```bash
   DOCKER_GID=$(stat -c %g /var/run/docker.sock) \
   ACORN_CONTROL_PLANE_URL=https://api.acorn.example.com ACORN_CA_FINGERPRINT=<fingerprint> \
   ACORN_JOIN_TOKEN=<token> \
   ACORN_AGENT_ENDPOINT=https://node-2.example.com:7443 ACORN_BIND_ADDRESS=<public IP> \
   docker compose -f deploy/agent/compose.yaml up -d
   ```

   `DOCKER_GID` puts the agent and the edge's read-only Docker proxy (`acorn-docker-proxy`, lot
   J7) in the socket's group: `acorn-caddy` mounts no socket and reads its routes through that
   proxy, while the agent keeps the real socket.

   `ACORN_CA_FINGERPRINT` (NTA-112) is the SHA-256 of the instance CA, which the join command
   carries. Before it sends the token and its CSR, the agent reads the CA certificate from
   `GET /api/v1/agents/ca` (public) and stops with `AGENT_REJECTED` if its fingerprint differs; the
   join answer must bring the same CA. A wrong URL, or someone on the path answering with their own
   CA, thus never gets the token nor the node. On the control plane host, `openssl x509 -noout
-fingerprint -sha256 -in <ACORN_CA_DIR>/ca.pem` prints the same value with colons, which the agent
   accepts too.

   `ACORN_AGENT_ENDPOINT` is the address the control plane calls; its host becomes the SAN of the
   agent certificate, so it must not change afterwards (a change means a new join). Set
   `ACORN_AGENT_IMAGE` to the published `agent` image digest of the release rather than `latest`.

   Given as `ACORN_JOIN_TOKEN`, the token stays in the container's environment (`docker inspect`)
   after the join, spent by then. To keep it out, write it to a file on the node, readable by the
   agent's user (uid 1000), and give its path instead; the file wins over `ACORN_JOIN_TOKEN`, is read
   once at start and never logged:

   ```bash
   (umask 077 && printf '%s\n' '<token>' > /root/acorn-join-token) && chown 1000 /root/acorn-join-token
   DOCKER_GID=$(stat -c %g /var/run/docker.sock) \
   ACORN_CONTROL_PLANE_URL=https://api.acorn.example.com ACORN_JOIN_TOKEN_FILE=/root/acorn-join-token \
   ACORN_AGENT_ENDPOINT=https://node-2.example.com:7443 ACORN_BIND_ADDRESS=<public IP> \
   docker compose -f deploy/agent/compose.yaml up -d
   ```

   Compose mounts it as the secret `/run/secrets/acorn_join_token`, so only that path shows in
   `docker inspect`. Once the agent is `online`, delete the file and recreate the container without
   it (the same command without `ACORN_JOIN_TOKEN_FILE`): later starts need no token.

4. Check the join: `docker compose -f deploy/agent/compose.yaml logs acorn-agent` shows
   `agent.joined` then `agent.listening`, and `acorn server list` shows `node-2` `online` with its
   agent version and certificate expiry within one heartbeat (15 s).

5. Replay criteria 1 to 8 above with the CLI against the public API, with real hostnames instead of
   `*.localhost` and a `--git` URL the node can clone (`https://`, with a credential if private). On
   a public host the edge uses ACME: `acorn domain list` then shows `valid` with a Let's Encrypt
   issuer once the certificates are issued (NTA-86, waiting for the owner's acceptance host). For
   criterion 2, run curl from a machine that is not the control plane: without the control plane's
   client certificate the TLS handshake fails.

6. Remove the node: delete or move its environments (`acorn env update <env> --server <other>`, once
   they have no deployment), then `acorn server remove node-2`, then on the node
   `docker compose -f deploy/agent/compose.yaml down`. Add `--volumes` to drop the agent identity and
   the Caddy data; the volumes of removed resources marked `retain` stay until removed by hand.

Restarting the agent (or the node) needs no token: its identity is in the `acorn-agent-state`
volume. The control plane renews the agent certificate within 30 days of its expiry.
