#!/bin/sh
# Reads the Cloudflare token from a secret file so that it never sits in the Compose file or in
# `docker inspect`. Labels reference it as {env.CLOUDFLARE_API_TOKEN}.
set -eu

if [ -n "${CLOUDFLARE_API_TOKEN_FILE:-}" ]; then
  if [ ! -r "$CLOUDFLARE_API_TOKEN_FILE" ]; then
    echo "acorn-caddy: CLOUDFLARE_API_TOKEN_FILE is not readable" >&2
    exit 1
  fi
  CLOUDFLARE_API_TOKEN="$(cat "$CLOUDFLARE_API_TOKEN_FILE")"
  export CLOUDFLARE_API_TOKEN
fi

exec "$@"
