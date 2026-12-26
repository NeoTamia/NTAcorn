# acorn-caddy (NTA-4): Caddy with caddy-docker-proxy and the Cloudflare DNS module.
# Build from this directory: docker build -t acorn-caddy deploy/caddy
# Every version is pinned; bump the base image digests and the module versions together.
FROM caddy:2.11.9-builder-alpine@sha256:9b3b78b3c3217d80a9c3b1ed0bef225f88a08b13b6ab49d2acb9c25236ce2d8b AS builder

ARG CADDY_VERSION=v2.11.9
ARG CADDY_DOCKER_PROXY_VERSION=v2.13.1
ARG CADDY_DNS_CLOUDFLARE_VERSION=v0.2.4
# Optional extra modules, each a pinned `--with` argument, for example the Tailscale module:
#   --build-arg EXTRA_MODULES="--with github.com/tailscale/caddy-tailscale@<commit>"
ARG EXTRA_MODULES=""
# Dependencies raised above what the modules require, to clear fixed HIGH vulnerabilities that the
# image scan rejects. Drop an entry once the modules require that version themselves.
ARG KLAUSPOST_COMPRESS_VERSION=v1.20.2
ARG GOLANG_X_NET_VERSION=v0.64.0

# basic_auth is built into Caddy: no extra security module is needed.
# EXTRA_MODULES is split on purpose: it holds zero or more `--with <module>` pairs.
# hadolint ignore=SC2086
RUN xcaddy build "${CADDY_VERSION}" \
      --output /usr/bin/caddy \
      --with "github.com/lucaslorentz/caddy-docker-proxy/v2@${CADDY_DOCKER_PROXY_VERSION}" \
      --with "github.com/caddy-dns/cloudflare@${CADDY_DNS_CLOUDFLARE_VERSION}" \
      --replace "github.com/klauspost/compress=github.com/klauspost/compress@${KLAUSPOST_COMPRESS_VERSION}" \
      --replace "golang.org/x/net=golang.org/x/net@${GOLANG_X_NET_VERSION}" \
      ${EXTRA_MODULES} \
  && /usr/bin/caddy list-modules | grep -q '^docker_proxy$' \
  && /usr/bin/caddy list-modules | grep -q '^dns.providers.cloudflare$'

FROM caddy:2.11.9-alpine@sha256:003a97808e781aa9f7e75cc2f43d34d461099031faf5e20faefb9f61126836f0

# Alpine fixes (busybox and others) land before the next caddy image: take them at build time.
RUN apk upgrade --no-cache

COPY --from=builder /usr/bin/caddy /usr/bin/caddy
COPY --chmod=0755 entrypoint.sh /usr/local/bin/acorn-caddy-entrypoint
# M5-G: JSON access logs on stdout, merged with the labels by caddy-docker-proxy.
COPY Caddyfile /etc/caddy/acorn.Caddyfile
ENV CADDY_DOCKER_CADDYFILE_PATH=/etc/caddy/acorn.Caddyfile

LABEL org.opencontainers.image.title="acorn-caddy" \
      org.opencontainers.image.description="NTAcorn edge: Caddy with caddy-docker-proxy and Cloudflare DNS"

EXPOSE 80 443 443/udp
ENTRYPOINT ["/usr/local/bin/acorn-caddy-entrypoint"]
CMD ["caddy", "docker-proxy"]
