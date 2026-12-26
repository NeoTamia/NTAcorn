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

- **Reserved**, `EDGE_LABEL_CONFLICT`: site addresses (`caddy`, `caddy_N`), `caddy_ingress_network`,
  and any key going through `reverse_proxy`, `redir` or `tls*` (`caddy.tls.dns`,
  `caddy_1.reverse_proxy.lb_policy`, `caddy.reverse_proxy_1`...).
- **Refused as well**, because they would reach other tenants:
  - a prefix the route does not generate (`caddy_7.email`): caddy-docker-proxy renders a block
    without address as Caddy's global options (checked with caddy-docker-proxy 2.13.1);
  - the shared wildcard site (`EDGE_LABEL_CONFLICT`);
  - values with Go templates, `{env.*}`, `{$*}`, `{file.*}` or control characters
    (`VALIDATION_ERROR`): caddy-docker-proxy renders values as templates with Sprig's `env`, so a
    header could leak the Cloudflare token;
  - keys going through a directive that reaches past the route (`EDGE_LABEL_CONFLICT`, security
    review): `forward_auth`, `php_fastcgi`, `handle_response`, `intercept`, `copy_response*`
    (other upstreams, such as the Docker socket the edge mounts), `root`, `file_server`, `fs`,
    `log*` (the edge's files and certificate keys), `templates` (renders the upstream's answer with
    `env`), `import`, `invoke`, `bind`, `acme_server`, `metrics` and `tracing`;
  - values with a `{` or `}` outside a placeholder such as `{uri}` (`VALIDATION_ERROR`): they would
    open or close a block, and a Caddyfile that does not adapt stops every route update;
  - keys outside `caddy` and `caddy_N` (`VALIDATION_ERROR`).
- **Any other caddy key belongs to the user**: it is added, or replaces the generated value.
  `explainLabels` traces it as `user` or `user-override`; generated labels are `generated`.
- **Checked by the edge before the deployment starts** (NTA-119): caddy-docker-proxy drops a site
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
  owns 80 and 443), the Docker socket read-only and the `caddy_data` and `caddy_config` volumes.
  `CADDY_INGRESS_NETWORKS` stays unset (NTA-80).
- DNS-01: add `-f deploy/edge/compose.cloudflare.yaml` with `ACORN_EDGE_WILDCARD_ZONE` and
  `ACORN_EDGE_CLOUDFLARE_TOKEN_FILE`; the entrypoint exports the token from the secret file.
- Local test: `curl --resolve web-production-shop.ntacorn.localhost:18444:127.0.0.1 -k https://web-production-shop.ntacorn.localhost:18444/`.

## Tests

`bun run test:unit` covers the validation of manual certificates (on a test CA made with openssl),
every strategy, site grouping, redirects, basic auth, user labels and
`caddy_ingress_network`. `bun run test:integration` builds the image (or uses
`ACORN_CADDY_TEST_IMAGE`), starts a test `acorn-caddy` on random loopback ports and whoami
containers, then removes everything carrying its random instance label. It is skipped without
Docker or curl. Like the real edge, the test Caddy reads the labels of every container of the
daemon; its hosts are unique to the run. `manual-certificates.test.ts` serves a certificate of an
openssl test CA (`curl --resolve` with that CA only), replaces it without restarting Caddy, checks
that a pair Caddy refuses leaves the previous one served, then removes it.
`TEST_EDGE_CONTAINER`, `TEST_EDGE_HTTP_PORT` and `TEST_EDGE_HTTPS_PORT` fix its name and ports.
