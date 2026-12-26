# @neotamia/ntacorn-edge-caddy

`createCaddyEdge(options): CaddyEdge`, the M1 `EdgeProvider` (lot C). It turns an `EdgeRouteSpec`
into [caddy-docker-proxy](https://github.com/lucaslorentz/caddy-docker-proxy) labels. Pure: it
never calls Docker. The emitter puts the labels on the service, the runtime attaches `acorn-caddy`
to the service network, and caddy-docker-proxy reloads Caddy from the labels without a restart.

```ts
const edge = createCaddyEdge({ dnsProvider: "cloudflare", wildcardZones: ["client.neotamia.re"] });
edge.labelsFor({ service, route, networkName, multiNetwork, tlsContext }); // Result<labels, Issue[]>
edge.explainLabels(input); // same labels, with the provenance of each one
edge.validateRoute(route); // Issue[] against what acorn-caddy supports
edge.containerLabels(); // labels of acorn-caddy itself: the wildcard sites
```

| Option            | Default          | Meaning                                                           |
| ----------------- | ---------------- | ----------------------------------------------------------------- |
| `containerName`   | `acorn-caddy`    | Edge container the runtime attaches to exposed networks           |
| `dnsProvider`     | `none`           | DNS module and token acorn-caddy has; required by the DNS-01 ones |
| `wildcardZones`   | `[]`             | Zones whose `*.<zone>` site is declared on acorn-caddy            |
| `platformNetwork` | `acorn-platform` | Network shared by acorn-caddy and the API                         |

## Labels per TLS strategy (spec 3.7)

| Strategy         | Labels                                                                                                               |
| ---------------- | -------------------------------------------------------------------------------------------------------------------- |
| `auto_http01`    | `caddy=<host>`, `caddy.reverse_proxy={{upstreams <port>}}`. On `*.localhost` Caddy issues from its internal CA (M1). |
| `auto_dns01`     | the same, plus `caddy.tls.dns=cloudflare {env.CLOUDFLARE_API_TOKEN}`                                                 |
| `wildcard_dns01` | `caddy=*.<zone>`, `caddy.@acorn-<hash>.host=<hosts>`, `caddy.handle=@acorn-<hash>`, `caddy.handle.reverse_proxy=...` |
| `manual`         | `caddy=<host>`, `caddy.reverse_proxy=...`, `caddy.tls=<dir>/<id>.crt <dir>/<id>.key` (M5-L, see below)               |
| `off`            | `caddy=http://<host>`, `caddy.reverse_proxy=...`                                                                     |
| `platform_only`  | like `off`; with `redirectTo`, a redirect to that host                                                               |

- Hosts of one strategy without redirect share a site: `caddy=a.com, b.com`; `manual` hosts share
  one only when they use the same certificate. As soon as a route
  has more than one site, every site is indexed (`caddy_0`, `caddy_1`) in the order of its domains.
- A redirect is its own site: `caddy_N=<host>`, `caddy_N.redir=https://<target>{uri} permanent`
  (`302` when `redirectPermanent` is false). The scheme follows the target's strategy.
- Basic auth: `caddy_N.basic_auth.<user>=<bcrypt hash>` on proxied sites only. The user must be
  usable as a label key segment and the hash must be bcrypt.
- `caddy_ingress_network=<network>` when the service is on several networks (`multiNetwork`).
- Labels come sorted by key: the same route always gives the same labels.

Values hold `{{upstreams}}` and bcrypt hashes with `$`: the Compose serializer must escape `$` as
`$$`.

## User labels (`customLabels`, owner decision Q11)

- **An allowlist** (owner decision of 2026-12-27, security review H6 and M12, lot J7):
  `validateCustomEdgeLabels` of the contracts (`packages/contracts/src/edge-labels.ts`). The API
  runs it when it stores a resource (`validateResourceSpec`), and this package again when it
  generates the labels. Allowed on a site of the route:
  - `header` (response headers, as a line or a block of fields after a matcher) and
    `request_header`;
  - `reverse_proxy.header_up` and `reverse_proxy.header_down`, the only children of the generated
    `reverse_proxy`, on a proxied site (a redirect site has no upstream);
  - `encode` (`gzip`, `zstd`, `encode.gzip <1-9>`, `encode.zstd <level>`, `encode.minimum_length`),
    `redir`, `rewrite`, `uri` (`strip_prefix`, `strip_suffix`, `replace`), `respond` (a status, or a
    body and a status) and `request_body.max_size`;
  - matchers of the site, `caddy.@name.<type>`, with `path`, `method`, `header`, `query`,
    `protocol`, `remote_ip`, `client_ip` and `not`; a directive may only name a matcher of its site.
- **Read as caddy-docker-proxy reads them**: an ordering prefix (`caddy.1_uri`) or an isolating suffix
  (`caddy.header_2`) does not change the directive, so `caddy.1_forward_auth` is refused like
  `caddy.forward_auth`; directives are case-sensitive, so `caddy.Header` is refused.
- **Values** carry arguments Caddy 2.11.9 adapts and loads (codes, sizes, levels, IP ranges are
  checked), whole double-quoted arguments for spaces, and only request and response placeholders
  (`{uri}`, `{host}`, `{http.request.header.X}`...): no Go template, `{env.*}`, `{$*}`, `{file.*}`
  or `{system.*}`, no brace outside a placeholder, no control character, backslash, backquote or
  unquoted `#`. At most 64 labels of 1024 characters.
- **Refused** (`VALIDATION_ERROR`): everything else, at any depth, such as `forward_auth`,
  `php_fastcgi`, `reverse_proxy` itself, `handle*`, `route`, `root`, `file_server`, `log`,
  `templates`, `import`, `basic_auth` (the route's `basicAuth` field), global options and regular
  expressions (RE2 only fails once Caddy loads them, which would stop every tenant's updates).
- **Reserved** (`EDGE_LABEL_CONFLICT`): site addresses (`caddy`, `caddy_N`), `caddy_ingress_network`,
  `tls*` and `reverse_proxy` at any depth, any key the generator writes (a redirect's `redir`, the
  basic auth), a site prefix the route does not generate (`caddy_7.header`: a block without address
  would be Caddy's global options) and the shared wildcard site.
- `explainLabels` traces user labels as `user`; generated labels are `generated`.
- **Checked by the edge before the deployment starts** (NTA-119, lot J6; kept by lot J7 as a second
  barrier behind the allowlist): caddy-docker-proxy drops a site
  block that does not adapt (an unknown directive only loses its own site), but a block that adapts
  and fails when Caddy provisions it (a bad `path_regexp`, an invalid IP range...) makes Caddy refuse
  the whole merged configuration, so no route of any tenant changes until the label goes (checked
  with caddy-docker-proxy 2.13.1). `createCaddyLabelCheck` (`./labels-check`) renders a service's
  labels as caddy-docker-proxy does and runs `caddy validate` inside the edge container; the Docker
  runtime calls it for every service with custom labels before Compose (`edgeLabelCheck`) and
  answers `EDGE_LABEL_CONFLICT` with Caddy's error.

## Wildcard spike (`wildcard_dns01`)

Retained: the site `*.<zone>` and its `tls.dns` are labels of `acorn-caddy`
(`deploy/edge/compose.cloudflare.yaml`, `edge.containerLabels()`). Each resource repeats the site
address with its own host matcher and `handle`; caddy-docker-proxy merges sites with the same
address across containers. The integration test checks the merge for two resources and a redirect,
with `tls internal` standing in for `tls.dns` (Caddy 2.11.9, caddy-docker-proxy 2.13.1):

```caddyfile
*.client.neotamia.re {
	@acorn-<sha256 of web.client.neotamia.re> {
		host web.client.neotamia.re
	}
	handle @acorn-<sha256 of web.client.neotamia.re> {
		reverse_proxy 10.0.3.4:80
	}
	tls {
		dns cloudflare {env.CLOUDFLARE_API_TOKEN}
	}
}
```

Matcher names derive from a host, unique on the edge, through a full SHA-256 (NTA-117): with a
short hash, another tenant of the zone could pick a colliding host, and caddy-docker-proxy then
merges both matchers and both upstreams into one load-balanced `handle` (checked on a lab
caddy-docker-proxy 2.13.1; the integration test covers it). The alternative, `auto_https prefer_wildcard`,
is not retained: it is a global option, so it would change how every site of the edge gets its
certificate.

## Manual certificates (M5-L, `./certificates`)

`@neotamia/ntacorn-edge-caddy/certificates` holds what the API and the agent share; the main entry
stays a pure label generator.

- `validateManualCertificate({ certificatePem, chainPem, keyPem }, { host, now })` checks with
  `node:crypto` only: the PEMs parse (an encrypted key is refused), the key matches the leaf
  (`checkPrivateKey`), the leaf and the chain are valid now, each chain certificate issued the one
  before it, and a DNS subjectAltName covers the host (a wildcard covers exactly one label). It
  returns the metadata the API stores, the leaf followed by its chain and the key in PKCS#8, or a
  reason that never repeats a PEM.
- `createManualCertificateInstaller({ socketPath, edgeContainer })` writes `<id>.crt` and `<id>.key`
  (mode 0600, root) in `MANUAL_CERTIFICATE_DIR` of the edge container through the Docker Engine API
  (`PUT /containers/:id/archive`, then a swap script run with `exec`): neither the agent nor the API
  mounts the certificate volume. The route's label is `caddy.tls=<dir>/<id>.crt <dir>/<id>.key`.
- **Replacement without restarting Caddy.** Caddy reads those files when its configuration loads, and
  caddy-docker-proxy only pushes a configuration whose labels changed. When a container label
  already serves the certificate, the installer forces a reload of the running configuration through
  the admin API inside the container (`POST /load` with `Cache-Control: must-revalidate`). If Caddy
  refuses it, the previous files come back and `CERTIFICATE_INVALID` is raised: a label naming
  files Caddy cannot load would make it refuse every later configuration of the edge.
- **Removal** answers `CONFIG_CONFLICT` while a container label still names the files, for the same
  reason: change the domain's strategy and redeploy first.

## Certificate probes (NTA-84, M2-G)

`createCertificateProber({ host, port, timeoutMs, concurrency })` opens one TLS handshake per
hostname against the edge's HTTPS listener, with that hostname as SNI, and reads the certificate a
client gets (`getPeerCertificate`). It needs no access to the Caddy volume and no Caddy module.
Each host gives a `CertificateProbeResult` of the contracts; `probe` never throws.

| Handshake                                   | State     | Reported                               |
| ------------------------------------------- | --------- | -------------------------------------- |
| Certificate covering the host               | `active`  | `issuer` (`CN=..., O=...`), `notAfter` |
| Certificate for another name                | `failed`  | `issuer`, `notAfter`, a message        |
| Connection accepted, handshake aborted      | `pending` | Caddy holds no certificate yet         |
| Connection refused, or no handshake in time | `failed`  | a message                              |

The chain is not verified on purpose: `tls internal` and staging issuers are states to report. An
expired certificate stays `active` with its `notAfter`; `certificateStatusOf` stores it as
`expired`. The agent probes its node's edge (`acorn-caddy:443` on the platform network); the
`LocalAgent` can use the same prober against the local edge.

## acorn-caddy

- Image: `deploy/caddy/Dockerfile`, xcaddy build of Caddy 2.11.9 with caddy-docker-proxy 2.13.1
  and `caddy-dns/cloudflare` 0.2.4. Basic auth is built into Caddy. Extra modules (Tailscale) go
  through `--build-arg EXTRA_MODULES="--with <module>@<version>"`. Published to GHCR by
  `.github/workflows/caddy-image.yaml`; Docker Hub needs an account and a CI secret (owner).
- Compose: `docker compose -f deploy/edge/compose.yaml up -d --build` starts the project
  `ntacorn-edge` with the `acorn-platform` network (renamed by `ACORN_PLATFORM_NETWORK`), ports
  `127.0.0.1:${ACORN_EDGE_HTTP_PORT:-18481}` and `127.0.0.1:${ACORN_EDGE_HTTPS_PORT:-18444}` (Nook
  owns 80 and 443) and the `caddy_data` and `caddy_config` volumes. `CADDY_INGRESS_NETWORKS` stays
  unset (NTA-80). It needs `DOCKER_GID=$(stat -c %g /var/run/docker.sock)`, for the proxy below.
- Docker access (lot J7, security review H5): `acorn-caddy` mounts no Docker socket. Its
  caddy-docker-proxy reads Docker through `acorn-docker-proxy` (`DOCKER_HOST=tcp://acorn-docker-proxy:2375`),
  wollomatic/socket-proxy pinned by digest, on the internal network `acorn-edge-docker` of the two.
  It answers `acorn-caddy` only, GET only, on `_ping`, `version`, `info`, `events`,
  `containers/json`, `containers/<id>/json` and `networks/<id>`, what caddy-docker-proxy 2.13.1
  calls; anything else answers 403. `compose.production.yaml` and `deploy/agent/compose.yaml` run
  the same service (`tests/unit/compose.test.ts`). Whoever drives the node (the agent, the API's
  LocalAgent) keeps the real socket: it attaches the edge to networks and writes the manual
  certificates through it.
- DNS-01: add `-f deploy/edge/compose.cloudflare.yaml` with `ACORN_EDGE_WILDCARD_ZONE` and
  `ACORN_EDGE_CLOUDFLARE_TOKEN_FILE`; the entrypoint exports the token from the secret file.
- Local test: `curl --resolve web-production-shop.ntacorn.localhost:18444:127.0.0.1 -k https://web-production-shop.ntacorn.localhost:18444/`.

## Tests

`bun run test:unit` covers the validation of manual certificates (on a test CA made with openssl),
every strategy, site grouping, redirects, basic auth, user labels and
`caddy_ingress_network`, and the proxy settings of the three Compose files. `bun run test:integration`
builds the image (or uses `ACORN_CADDY_TEST_IMAGE`), starts a test `acorn-caddy` behind the proxy of
`deploy/edge/compose.yaml` (`startProxiedEdge`), on random loopback ports, and whoami
containers, then removes everything carrying its random instance label. It is skipped without
Docker or curl. Like the real edge, the test Caddy reads the labels of every container of the
daemon; its hosts are unique to the run. `manual-certificates.test.ts` serves a certificate of an
openssl test CA (`curl --resolve` with that CA only), replaces it without restarting Caddy, checks
that a pair Caddy refuses leaves the previous one served, then removes it.
`TEST_EDGE_CONTAINER`, `TEST_EDGE_HTTP_PORT` and `TEST_EDGE_HTTPS_PORT` fix its name and ports.
