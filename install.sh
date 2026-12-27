#!/bin/sh
# NTAcorn installer (NTA-35): installs, upgrades and removes a single-host NTAcorn instance on
# Docker and Compose v2. Run it as root from a checkout of a release (docs/install.md):
#
#   ./install.sh [install] [--yes] [--version <tag>]   install, or apply the settings again
#   ./install.sh upgrade --version <tag> [--yes]       pull the images of <tag>, back up, restart
#   ./install.sh status                                services, health and owner bootstrap
#   ./install.sh rotate-bootstrap                      issue a new owner bootstrap link
#   ./install.sh uninstall [--purge] [--yes]           stop; --purge also deletes every datum
#
# Every setting comes from a flag, then the environment, then the .env of a previous run, then a
# question (skipped with --yes). The script is idempotent: a second run keeps the secrets, the data
# and the running containers whose configuration did not change.
set -eu

# --- Constants ---------------------------------------------------------------------------------

DEFAULT_REGISTRY="ghcr.io/neotamia"
# The images' bun user, which reads the secret files mounted by Compose.
APP_UID=1000
APP_GID=1000
# Compose v2.24 or later: `up --wait`, `pull --policy` and nested secrets paths.
MIN_COMPOSE_MINOR=24
DOCKER_SOCKET=/var/run/docker.sock
WAIT_TIMEOUT=${ACORN_WAIT_TIMEOUT:-300}

SCRIPT_DIR=$(CDPATH='' cd -- "$(dirname -- "$0")" && pwd -P)

# --- Output ------------------------------------------------------------------------------------

log() { printf '==> %s\n' "$*"; }
info() { printf '    %s\n' "$*"; }
warn() { printf 'warning: %s\n' "$*" >&2; }
die() {
  printf 'error: %s\n' "$*" >&2
  exit 1
}

usage() {
  cat <<'EOF'
Usage: install.sh [command] [options]

Commands:
  install            Install NTAcorn, or apply the settings again (default)
  upgrade            Pull the images of --version, back up the database and restart
  status             Show the services, their health and the owner bootstrap state
  rotate-bootstrap   Issue a new one-time owner bootstrap link (before the owner exists)
  uninstall          Stop and remove the containers; data, secrets and settings are kept

Options:
  -y, --yes          Non-interactive: never ask, use the environment and the defaults
  --version <tag>    Image tag of the api, web and caddy images (never `latest`)
  --dir <path>       Install directory (ACORN_INSTALL_DIR, default /opt/acorn)
  --purge            With uninstall: also delete the volumes, the secrets and the settings
  --no-backup        With upgrade: skip the database dump taken before the restart
  -h, --help         Show this help

Settings (environment variables, kept in <install dir>/.env):
  ACORN_URL              Public URL of the web app, e.g. https://acorn.example.com
  ACORN_API_URL          Public URL of the API (default: https://api.<ACORN_URL host>)
  ACORN_BASE_DOMAIN      Base domain of the deployed apps (default: apps.<ACORN_URL host>)
  ACORN_ACME_EMAIL       Email of the ACME (Let's Encrypt) account
  ACORN_VERSION          Image tag; ACORN_IMAGE_REGISTRY (default ghcr.io/neotamia)
  ACORN_API_IMAGE, ACORN_WEB_IMAGE, ACORN_CADDY_IMAGE   Full references, override the tag
  ACORN_SECRETS_DIR      Secret files (default <install dir>/secrets)
  ACORN_EDGE_BIND_ADDRESS, ACORN_EDGE_HTTP_PORT, ACORN_EDGE_HTTPS_PORT   Edge (0.0.0.0, 80, 443)
  ACORN_PLATFORM_SUBNET  /24 of the acorn-platform network (172.30.250.0/24); the edge is its .2
  ACORN_LOCAL_AGENT      false for a control plane that runs no workload (default true)

Sign-in providers and invitation mail (optional, kept in the .env; see docs/install.md):
  ACORN_AUTH_GITHUB_CLIENT_ID, ACORN_AUTH_GOOGLE_CLIENT_ID, ACORN_AUTH_MICROSOFT_CLIENT_ID,
  ACORN_AUTH_MICROSOFT_TENANT_ID, ACORN_AUTH_OIDC_ISSUER, ACORN_AUTH_OIDC_CLIENT_ID, ACORN_AUTH_OIDC_NAME
  ACORN_AUTH_<PROVIDER>_CLIENT_SECRET_FILE   File holding the client secret (GITHUB, GOOGLE, MICROSOFT, OIDC)
  ACORN_SMTP_HOST, ACORN_SMTP_PORT, ACORN_SMTP_SECURITY, ACORN_SMTP_FROM, ACORN_SMTP_USER
  ACORN_SMTP_PASSWORD_FILE                   File holding the SMTP password
  A secret file is copied into ACORN_SECRETS_DIR; delete the copy and run again to remove it.
EOF
}

# --- Arguments ---------------------------------------------------------------------------------

COMMAND=install
case "${1:-}" in
  install | upgrade | status | uninstall | rotate-bootstrap)
    COMMAND=$1
    shift
    ;;
  help)
    usage
    exit 0
    ;;
esac

ASSUME_YES=${ACORN_ASSUME_YES:-0}
PURGE=0
BACKUP=1
while [ $# -gt 0 ]; do
  case "$1" in
    -y | --yes) ASSUME_YES=1 ;;
    --purge) PURGE=1 ;;
    --no-backup) BACKUP=0 ;;
    --version)
      [ $# -ge 2 ] || die "--version needs a value"
      ACORN_VERSION=$2
      shift
      ;;
    --version=*) ACORN_VERSION=${1#--version=} ;;
    --dir)
      [ $# -ge 2 ] || die "--dir needs a value"
      ACORN_INSTALL_DIR=$2
      shift
      ;;
    --dir=*) ACORN_INSTALL_DIR=${1#--dir=} ;;
    -h | --help)
      usage
      exit 0
      ;;
    *) die "unknown argument: $1 (see install.sh --help)" ;;
  esac
  shift
done
[ "$PURGE" = 0 ] || [ "$COMMAND" = uninstall ] || die "--purge only applies to uninstall"

INSTALL_DIR=${ACORN_INSTALL_DIR:-/opt/acorn}
case "$INSTALL_DIR" in
  /*) ;;
  *) die "ACORN_INSTALL_DIR must be an absolute path" ;;
esac
INSTALL_DIR=${INSTALL_DIR%/}
[ -n "$INSTALL_DIR" ] || die "ACORN_INSTALL_DIR cannot be /"
ENV_FILE="$INSTALL_DIR/.env"
COMPOSE_FILE="$INSTALL_DIR/compose.yaml"
STATE_DIR="$INSTALL_DIR/state"
BOOTSTRAP_SHOWN="$STATE_DIR/bootstrap-link-shown"

# Image references given by a flag or the environment win over the .env of a previous run.
EXPLICIT_API_IMAGE=${ACORN_API_IMAGE:-}
EXPLICIT_WEB_IMAGE=${ACORN_WEB_IMAGE:-}
EXPLICIT_CADDY_IMAGE=${ACORN_CADDY_IMAGE:-}
EXPLICIT_VERSION=${ACORN_VERSION:-}

# --- Helpers -----------------------------------------------------------------------------------

matches() { printf '%s' "$1" | grep -Eq "$2"; }

# Lowercase hostname of two labels or more.
is_hostname() {
  [ ${#1} -le 253 ] && matches "$1" '^([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$'
}
# https://<host>[:port], no path, query nor credentials.
is_origin() { matches "$1" '^https://[a-z0-9.-]+(:[0-9]{1,5})?$' && is_hostname "$(url_host "$1")"; }
is_email() { matches "$1" '^[^@[:space:]]+@[^@[:space:]]+\.[^@[:space:]]+$'; }
is_port() { matches "$1" '^[0-9]{1,5}$' && [ "$1" -ge 1 ] && [ "$1" -le 65535 ]; }
is_tag() { matches "$1" '^[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}$' && [ "$1" != latest ]; }
is_bool() { [ "$1" = true ] || [ "$1" = false ]; }
# A pinned image reference: a digest, or a tag other than `latest`.
is_pinned_image() {
  matches "$1" '^[^[:space:]]+$' || return 1
  case "$1" in
    *@sha256:*) matches "${1#*@sha256:}" '^[0-9a-f]{64}$' ;;
    *)
      last=${1##*/}
      case "$last" in
        *:*) is_tag "${last##*:}" ;;
        *) return 1 ;;
      esac
      ;;
  esac
}

url_host() {
  rest=${1#*://}
  printf '%s' "${rest%%:*}"
}
url_port_suffix() {
  rest=${1#*://}
  case "$rest" in
    *:*) printf ':%s' "${rest#*:}" ;;
  esac
}

random_hex() { od -An -N32 -tx1 /dev/urandom | tr -d ' \n'; }

NL='
'
# The value of the variable named $1.
value_of() { eval "printf '%s' \"\${$1:-}\""; }

# A terminal can be opened: without a controlling terminal /dev/tty exists but cannot be opened.
interactive() { [ "$ASSUME_YES" != 1 ] && (: </dev/tty >/dev/tty) 2>/dev/null; }

# ask VAR "question" "default" validator "hint": keeps a set value, else asks (or takes the default).
ask() {
  var=$1 question=$2 default=$3 check=$4 hint=$5
  eval "value=\${$var:-}"
  value=${value%/}
  if [ -n "$value" ]; then
    eval "$var=\$value"
    "$check" "$value" || die "$var is invalid: $hint"
    return 0
  fi
  if ! interactive; then
    [ -n "$default" ] || die "$var is required with --yes or without a terminal: $hint"
    "$check" "$default" || die "the default of $var is invalid: $hint"
    eval "$var=\$default"
    return 0
  fi
  while :; do
    if [ -n "$default" ]; then
      printf '%s [%s]: ' "$question" "$default" >/dev/tty
    else
      printf '%s: ' "$question" >/dev/tty
    fi
    IFS= read -r value </dev/tty || die "no answer for $var"
    [ -n "$value" ] || value=$default
    value=${value%/}
    if [ -n "$value" ] && "$check" "$value"; then
      eval "$var=\$value"
      return 0
    fi
    printf '%s\n' "  $hint" >/dev/tty
  done
}

confirm() {
  [ "$ASSUME_YES" = 1 ] && return 0
  interactive || die "$1: confirm with --yes"
  printf '%s [y/N]: ' "$1" >/dev/tty
  IFS= read -r answer </dev/tty || return 1
  case "$answer" in
    y | Y | yes | YES) return 0 ;;
    *) return 1 ;;
  esac
}

# Settings kept in the .env, in the order they are written.
SETTINGS="ACORN_VERSION ACORN_IMAGE_REGISTRY ACORN_API_IMAGE ACORN_WEB_IMAGE ACORN_CADDY_IMAGE
ACORN_URL ACORN_API_URL ACORN_WEB_HOST ACORN_API_HOST ACORN_BASE_DOMAIN ACORN_ACME_EMAIL
ACORN_SECRETS_DIR DOCKER_GID ACORN_EDGE_BIND_ADDRESS ACORN_EDGE_HTTP_PORT ACORN_EDGE_HTTPS_PORT
ACORN_PLATFORM_SUBNET ACORN_PLATFORM_GATEWAY ACORN_PLATFORM_IP_RANGE ACORN_EDGE_ADDRESS
ACORN_LOCAL_AGENT ACORN_DEPLOY_CONCURRENCY
ACORN_AUTH_GITHUB_CLIENT_ID ACORN_AUTH_GITHUB_CLIENT_SECRET_FILE
ACORN_AUTH_GOOGLE_CLIENT_ID ACORN_AUTH_GOOGLE_CLIENT_SECRET_FILE
ACORN_AUTH_MICROSOFT_CLIENT_ID ACORN_AUTH_MICROSOFT_TENANT_ID ACORN_AUTH_MICROSOFT_CLIENT_SECRET_FILE
ACORN_AUTH_OIDC_ISSUER ACORN_AUTH_OIDC_CLIENT_ID ACORN_AUTH_OIDC_NAME ACORN_AUTH_OIDC_CLIENT_SECRET_FILE
ACORN_SMTP_HOST ACORN_SMTP_PORT ACORN_SMTP_SECURITY ACORN_SMTP_FROM ACORN_SMTP_USER ACORN_SMTP_PASSWORD_FILE"

# Optional secrets (NTA-95): `<setting>:<file in ACORN_SECRETS_DIR>`. The operator gives the setting
# as the path of a file holding the value; the installer copies it into the secrets directory and
# records the copy's path in the .env, which compose.production.yaml mounts as a Compose secret
# (/dev/null, read as unset, when the setting is empty). A copy is created only when given.
OPTIONAL_SECRETS="ACORN_AUTH_GITHUB_CLIENT_SECRET_FILE:auth_github_client_secret
ACORN_AUTH_GOOGLE_CLIENT_SECRET_FILE:auth_google_client_secret
ACORN_AUTH_MICROSOFT_CLIENT_SECRET_FILE:auth_microsoft_client_secret
ACORN_AUTH_OIDC_CLIENT_SECRET_FILE:auth_oidc_client_secret
ACORN_SMTP_PASSWORD_FILE:smtp_password"
# Files copied by install_files: `<file in ACORN_SECRETS_DIR>=<source path>`, one per line.
OPTIONAL_COPIES=""

is_setting() {
  for known in $SETTINGS; do
    [ "$known" = "$1" ] && return 0
  done
  return 1
}

# Reads the .env this script wrote, without executing it: known keys only, and only those that no
# flag nor environment variable set. With $1 = skip-images, the image references are not read.
load_env_file() {
  [ -f "$ENV_FILE" ] || return 0
  while IFS= read -r line || [ -n "$line" ]; do
    case "$line" in
      '' | '#'*) continue ;;
    esac
    key=${line%%=*}
    value=${line#*=}
    is_setting "$key" || continue
    if [ "${1:-}" = skip-images ]; then
      case "$key" in
        ACORN_API_IMAGE | ACORN_WEB_IMAGE | ACORN_CADDY_IMAGE) continue ;;
      esac
    fi
    eval "current=\${$key:-}"
    [ -n "$current" ] || eval "$key=\$value"
  done <"$ENV_FILE"
}

stored_setting() {
  [ -f "$ENV_FILE" ] || return 0
  sed -n "s/^$1=//p" "$ENV_FILE" | tail -n 1
}

write_env_file() {
  tmp="$ENV_FILE.tmp.$$"
  (
    umask 077
    {
      printf '# NTAcorn settings, written by install.sh and read by docker compose in this directory.\n'
      printf '# Edit a value, then run install.sh again. Secrets are files under ACORN_SECRETS_DIR.\n'
      for key in $SETTINGS; do
        eval "value=\${$key:-}"
        printf '%s=%s\n' "$key" "$value"
      done
    } >"$tmp"
  )
  chmod 600 "$tmp"
  if cmp -s "$tmp" "$ENV_FILE" 2>/dev/null; then
    rm -f "$tmp"
  else
    mv -f "$tmp" "$ENV_FILE"
    info "wrote $ENV_FILE"
  fi
}

compose() {
  docker compose --project-directory "$INSTALL_DIR" -f "$COMPOSE_FILE" --env-file "$ENV_FILE" "$@"
}

require_installed() {
  { [ -f "$ENV_FILE" ] && [ -f "$COMPOSE_FILE" ]; } || die "no NTAcorn installation in $INSTALL_DIR (run install.sh first)"
}

# --- Prerequisites -----------------------------------------------------------------------------

check_prerequisites() {
  log "Checking prerequisites"
  case "$(uname -s)" in
    Linux) ;;
    *) die "NTAcorn installs on Linux only (found $(uname -s))" ;;
  esac
  arch=$(uname -m)
  case "$arch" in
    x86_64 | amd64 | aarch64 | arm64) info "architecture: $arch" ;;
    *) die "unsupported architecture $arch: the images exist for amd64 and arm64 only" ;;
  esac
  command -v docker >/dev/null 2>&1 \
    || die "Docker is not installed: see https://docs.docker.com/engine/install/ (Docker Engine 24 or later)"
  docker info >/dev/null 2>&1 \
    || die "the Docker daemon is not reachable: start it, and run install.sh as root or as a member of the docker group"
  info "docker engine: $(docker version --format '{{.Server.Version}}' 2>/dev/null || echo unknown)"
  compose_version=$(docker compose version --short 2>/dev/null) \
    || die "Docker Compose v2 is missing: install the docker-compose-plugin package (docker compose, not docker-compose)"
  compose_version=${compose_version#v}
  major=${compose_version%%.*}
  minor=${compose_version#*.}
  minor=${minor%%.*}
  { matches "$major" '^[0-9]+$' && matches "$minor" '^[0-9]+$'; } || die "unexpected Compose version: $compose_version"
  if [ "$major" -lt 2 ] || { [ "$major" -eq 2 ] && [ "$minor" -lt "$MIN_COMPOSE_MINOR" ]; }; then
    die "Docker Compose $compose_version is too old: 2.$MIN_COMPOSE_MINOR or later is required"
  fi
  info "docker compose: $compose_version"
  [ -S "$DOCKER_SOCKET" ] || die "$DOCKER_SOCKET is missing: the API and the edge's read-only proxy mount the local Docker socket"
  [ -r /dev/urandom ] || die "/dev/urandom is not readable"
  uid=$(id -u)
  if [ "$uid" != 0 ] && [ "$uid" != "$APP_UID" ]; then
    die "run install.sh as root: the secret files must belong to uid $APP_UID, the user of the images"
  fi
}

# --- Settings ----------------------------------------------------------------------------------

default_version() {
  # A checkout of a commit whose images the OCI workflow published (tag sha-<commit>).
  if command -v git >/dev/null 2>&1 && commit=$(git -C "$SCRIPT_DIR" rev-parse HEAD 2>/dev/null); then
    printf 'sha-%s' "$commit"
  fi
}

resolve_images() {
  ask ACORN_VERSION "Version (image tag)" "$(default_version)" is_tag "a tag such as 1.2.0 or sha-<commit>, never latest"
  ACORN_IMAGE_REGISTRY=${ACORN_IMAGE_REGISTRY:-$DEFAULT_REGISTRY}
  matches "$ACORN_IMAGE_REGISTRY" '^[a-z0-9][a-z0-9.:/_-]*[a-z0-9]$' || die "ACORN_IMAGE_REGISTRY is invalid"
  ACORN_API_IMAGE=${ACORN_API_IMAGE:-$ACORN_IMAGE_REGISTRY/ntacorn-api:$ACORN_VERSION}
  ACORN_WEB_IMAGE=${ACORN_WEB_IMAGE:-$ACORN_IMAGE_REGISTRY/ntacorn-web:$ACORN_VERSION}
  ACORN_CADDY_IMAGE=${ACORN_CADDY_IMAGE:-$ACORN_IMAGE_REGISTRY/ntacorn-caddy:$ACORN_VERSION}
  for ref in "$ACORN_API_IMAGE" "$ACORN_WEB_IMAGE" "$ACORN_CADDY_IMAGE"; do
    is_pinned_image "$ref" || die "image $ref is not pinned: give a tag other than latest, or a digest"
  done
}

resolve_settings() {
  ask ACORN_URL "Public URL of NTAcorn" "" is_origin \
    "an https URL without path, such as https://acorn.example.com"
  web_host=$(url_host "$ACORN_URL")
  port=$(url_port_suffix "$ACORN_URL")
  ask ACORN_API_URL "Public URL of the API" "https://api.$web_host$port" is_origin \
    "an https URL without path, such as https://api.acorn.example.com"
  ask ACORN_BASE_DOMAIN "Base domain of the deployed apps (wildcard DNS)" "apps.$web_host" is_hostname \
    "a lowercase hostname such as apps.example.com"
  ask ACORN_ACME_EMAIL "Email for Let's Encrypt (ACME)" "" is_email "an email address such as ops@example.com"
  ACORN_WEB_HOST=$web_host
  ACORN_API_HOST=$(url_host "$ACORN_API_URL")
  [ "$ACORN_WEB_HOST" != "$ACORN_API_HOST" ] || die "ACORN_URL and ACORN_API_URL need different hostnames"
  ACORN_SECRETS_DIR=${ACORN_SECRETS_DIR:-$INSTALL_DIR/secrets}
  case "$ACORN_SECRETS_DIR" in
    /*) ;;
    *) die "ACORN_SECRETS_DIR must be an absolute path" ;;
  esac
  ACORN_SECRETS_DIR=${ACORN_SECRETS_DIR%/}
  ACORN_EDGE_BIND_ADDRESS=${ACORN_EDGE_BIND_ADDRESS:-0.0.0.0}
  matches "$ACORN_EDGE_BIND_ADDRESS" '^[0-9a-fA-F.:]+$' || die "ACORN_EDGE_BIND_ADDRESS must be an IP address"
  ACORN_EDGE_HTTP_PORT=${ACORN_EDGE_HTTP_PORT:-80}
  ACORN_EDGE_HTTPS_PORT=${ACORN_EDGE_HTTPS_PORT:-443}
  is_port "$ACORN_EDGE_HTTP_PORT" || die "ACORN_EDGE_HTTP_PORT must be a port"
  is_port "$ACORN_EDGE_HTTPS_PORT" || die "ACORN_EDGE_HTTPS_PORT must be a port"
  resolve_platform_network
  ACORN_LOCAL_AGENT=${ACORN_LOCAL_AGENT:-true}
  is_bool "$ACORN_LOCAL_AGENT" || die "ACORN_LOCAL_AGENT must be true or false"
  ACORN_DEPLOY_CONCURRENCY=${ACORN_DEPLOY_CONCURRENCY:-2}
  matches "$ACORN_DEPLOY_CONCURRENCY" '^[0-9]{1,2}$' || die "ACORN_DEPLOY_CONCURRENCY must be an integer"
  # The group of the socket on this host, which the API's bun user joins (written to the .env).
  # shellcheck disable=SC2034 # read through eval by write_env_file
  DOCKER_GID=$(stat -c %g "$DOCKER_SOCKET")
  resolve_sign_in
  resolve_images
}

# The acorn-platform network (security review L2): a /24 whose .2 is the edge's fixed address, the
# only one the API trusts with X-Forwarded-For, and whose dynamic addresses come from the upper
# half, so that the API and the web app never take it. The derived values are recomputed from the
# subnet on every run. An existing network without them is recreated by Compose on the next start.
resolve_platform_network() {
  ACORN_PLATFORM_SUBNET=${ACORN_PLATFORM_SUBNET:-172.30.250.0/24}
  matches "$ACORN_PLATFORM_SUBNET" '^([0-9]{1,3}\.){3}0/24$' \
    || die "ACORN_PLATFORM_SUBNET must be an IPv4 /24 such as 172.30.250.0/24"
  prefix=${ACORN_PLATFORM_SUBNET%.0/24}
  old_ifs=$IFS
  IFS=.
  # shellcheck disable=SC2086 # split on the dots
  set -- $prefix
  IFS=$old_ifs
  for octet in "$@"; do
    [ "$octet" -le 255 ] || die "ACORN_PLATFORM_SUBNET must be an IPv4 /24 such as 172.30.250.0/24"
  done
  # shellcheck disable=SC2034 # read through eval by write_env_file
  ACORN_PLATFORM_GATEWAY=$prefix.1
  # shellcheck disable=SC2034
  ACORN_PLATFORM_IP_RANGE=$prefix.128/25
  # shellcheck disable=SC2034
  ACORN_EDGE_ADDRESS=$prefix.2
}

# --- Sign-in providers and mail (NTA-95) -------------------------------------------------------

SIGN_IN_PROVIDERS="GITHUB GOOGLE MICROSOFT OIDC"
# Written as given to the .env: Compose's dotenv format reads quotes, `$`, `\`, a backquote and ` #`.
PLAIN_SETTINGS="ACORN_AUTH_GITHUB_CLIENT_ID ACORN_AUTH_GOOGLE_CLIENT_ID ACORN_AUTH_MICROSOFT_CLIENT_ID
ACORN_AUTH_MICROSOFT_TENANT_ID ACORN_AUTH_OIDC_ISSUER ACORN_AUTH_OIDC_CLIENT_ID ACORN_AUTH_OIDC_NAME
ACORN_SMTP_HOST ACORN_SMTP_PORT ACORN_SMTP_SECURITY ACORN_SMTP_FROM ACORN_SMTP_USER"

check_plain_setting() {
  value=$(value_of "$1")
  case "$value" in
    *"$NL"* | *[\"\'\$\`\\#]*) die "$1 cannot hold a line break, quotes, \$, \\, # nor a backquote" ;;
  esac
}

# Each optional secret is the copy in ACORN_SECRETS_DIR: given as another path, that file is copied
# by install_files; left empty, an existing copy is kept; without a copy, the setting stays empty.
resolve_optional_secrets() {
  OPTIONAL_COPIES=""
  for entry in $OPTIONAL_SECRETS; do
    var=${entry%%:*}
    copy="$ACORN_SECRETS_DIR/${entry#*:}"
    source=$(value_of "$var")
    if [ -n "$source" ] && [ "$source" != "$copy" ]; then
      case "$source" in
        /*) ;;
        *) die "$var must be an absolute path" ;;
      esac
      { [ -f "$source" ] && [ -r "$source" ]; } || die "$var: $source is not a readable file"
      [ -s "$source" ] || die "$var: $source is empty"
      OPTIONAL_COPIES="$OPTIONAL_COPIES${entry#*:}=$source$NL"
      eval "$var=\$copy"
    elif [ -s "$copy" ]; then
      eval "$var=\$copy"
    else
      eval "$var="
    fi
  done
}

# A provider is enabled by its client id and its client secret together, as the API requires.
resolve_sign_in() {
  for key in $PLAIN_SETTINGS; do check_plain_setting "$key"; done
  resolve_optional_secrets
  for provider in $SIGN_IN_PROVIDERS; do
    id=$(value_of "ACORN_AUTH_${provider}_CLIENT_ID")
    secret=$(value_of "ACORN_AUTH_${provider}_CLIENT_SECRET_FILE")
    [ -n "$id" ] || [ -z "$secret" ] || die "ACORN_AUTH_${provider}_CLIENT_SECRET_FILE needs ACORN_AUTH_${provider}_CLIENT_ID"
    [ -z "$id" ] || [ -n "$secret" ] \
      || die "ACORN_AUTH_${provider}_CLIENT_ID needs ACORN_AUTH_${provider}_CLIENT_SECRET_FILE, the file of its client secret"
  done
  if [ -n "${ACORN_AUTH_OIDC_CLIENT_ID:-}" ] || [ -n "${ACORN_AUTH_OIDC_ISSUER:-}" ]; then
    [ -n "${ACORN_AUTH_OIDC_CLIENT_ID:-}" ] || die "ACORN_AUTH_OIDC_ISSUER needs ACORN_AUTH_OIDC_CLIENT_ID"
    matches "${ACORN_AUTH_OIDC_ISSUER:-}" '^https?://[^[:space:]]+$' \
      || die "ACORN_AUTH_OIDC_ISSUER must be the issuer URL of the OIDC provider"
  fi
  if [ -n "${ACORN_SMTP_HOST:-}" ]; then
    matches "$ACORN_SMTP_HOST" '^[A-Za-z0-9.:[-]+[]A-Za-z0-9]$' || die "ACORN_SMTP_HOST must be a host name or address"
    [ -n "${ACORN_SMTP_FROM:-}" ] || die "ACORN_SMTP_FROM, the sender of the mails, is required with ACORN_SMTP_HOST"
  else
    [ -z "${ACORN_SMTP_PASSWORD_FILE:-}" ] || die "ACORN_SMTP_PASSWORD_FILE needs ACORN_SMTP_HOST"
  fi
  [ -z "${ACORN_SMTP_PORT:-}" ] || is_port "$ACORN_SMTP_PORT" || die "ACORN_SMTP_PORT must be a port"
  case "${ACORN_SMTP_SECURITY:-starttls}" in
    tls | starttls | none) ;;
    *) die "ACORN_SMTP_SECURITY must be tls, starttls or none" ;;
  esac
}

sign_in_summary() {
  enabled=""
  for provider in $SIGN_IN_PROVIDERS; do
    [ -z "$(value_of "ACORN_AUTH_${provider}_CLIENT_ID")" ] || enabled="$enabled $(printf '%s' "$provider" | tr '[:upper:]' '[:lower:]')"
  done
  printf '%s' "${enabled# }"
}

print_summary() {
  info "install directory: $INSTALL_DIR"
  info "web app:           $ACORN_URL"
  info "API:               $ACORN_API_URL"
  info "apps:              *.$ACORN_BASE_DOMAIN"
  info "ACME email:        $ACORN_ACME_EMAIL"
  info "edge:              $ACORN_EDGE_BIND_ADDRESS ports $ACORN_EDGE_HTTP_PORT and $ACORN_EDGE_HTTPS_PORT"
  providers=$(sign_in_summary)
  info "sign-in providers: ${providers:-none}"
  info "mail (SMTP):       ${ACORN_SMTP_HOST:-off}"
  info "images:            $ACORN_API_IMAGE"
  info "                   $ACORN_WEB_IMAGE"
  info "                   $ACORN_CADDY_IMAGE"
}

# --- Files -------------------------------------------------------------------------------------

# Writes a secret file once, in mode 0600 for the images' user; an existing one is kept.
write_secret() {
  name=$1 value=$2
  file="$ACORN_SECRETS_DIR/$name"
  [ -s "$file" ] && return 0
  tmp="$file.tmp.$$"
  (
    umask 077
    printf '%s' "$value" >"$tmp"
  )
  chmod 600 "$tmp"
  if [ "$(id -u)" = 0 ]; then chown "$APP_UID:$APP_GID" "$tmp"; fi
  mv -f "$tmp" "$file"
  info "created secret $name"
}

# Deployment secret files (M5-A) live on a tmpfs the API writes and the Docker engine bind-mounts
# into the services, so the path is the same on the host and in the API container. /run is wiped at
# boot: a tmpfiles.d entry recreates the directory when systemd is there.
DEPLOYMENT_SECRETS_DIR=/run/acorn/secrets
ensure_deployment_secrets_dir() {
  if [ "$(id -u)" = 0 ] && [ -d /etc/tmpfiles.d ]; then
    printf 'd %s 0700 %s %s -\n' "$DEPLOYMENT_SECRETS_DIR" "$APP_UID" "$APP_GID" >/etc/tmpfiles.d/acorn.conf
  fi
  (umask 077 && mkdir -p "$DEPLOYMENT_SECRETS_DIR")
  chmod 700 "$DEPLOYMENT_SECRETS_DIR"
  if [ "$(id -u)" = 0 ]; then chown "$APP_UID:$APP_GID" "$DEPLOYMENT_SECRETS_DIR"; fi
}

ensure_secrets_dir() {
  (umask 077 && mkdir -p "$ACORN_SECRETS_DIR")
  chmod 700 "$ACORN_SECRETS_DIR"
}

# Set when install_files creates, replaces or drops an optional secret: the running API read the
# previous value at its start, and a replaced file is a new inode its bind mount does not see.
SECRETS_CHANGED=0

# Copies an operator's secret file in mode 0600 for the images' user; an identical copy is kept.
copy_secret() {
  name=$1 source=$2
  file="$ACORN_SECRETS_DIR/$name"
  cmp -s "$source" "$file" 2>/dev/null && return 0
  tmp="$file.tmp.$$"
  (umask 077 && cat "$source" >"$tmp") || die "cannot read $source"
  chmod 600 "$tmp"
  if [ "$(id -u)" = 0 ]; then chown "$APP_UID:$APP_GID" "$tmp"; fi
  if [ -e "$file" ]; then verb=replaced; else verb=created; fi
  mv -f "$tmp" "$file"
  SECRETS_CHANGED=1
  info "$verb secret $name"
}

install_optional_secrets() {
  for entry in $OPTIONAL_SECRETS; do
    [ "$(stored_setting "${entry%%:*}")" = "$(value_of "${entry%%:*}")" ] || SECRETS_CHANGED=1
  done
  [ -n "$OPTIONAL_COPIES" ] || return 0
  ensure_secrets_dir
  while IFS= read -r line; do
    [ -n "$line" ] || continue
    copy_secret "${line%%=*}" "${line#*=}"
  done <<EOF
$OPTIONAL_COPIES
EOF
}

ensure_secrets() {
  ensure_deployment_secrets_dir
  log "Secrets in $ACORN_SECRETS_DIR"
  ensure_secrets_dir
  write_secret admin_token "$(random_hex)"
  write_secret secret_key "$(random_hex)"
  write_secret better_auth_secret "$(random_hex)"
  # Encrypts backups client side (M5-I); keep a copy outside the host to restore elsewhere.
  write_secret backup_key "$(random_hex)"
  write_secret postgres_password "$(random_hex)"
  # Hexadecimal, so the password needs no URL encoding. Rebuilt from the password when missing.
  write_secret database_url "postgres://app:$(cat "$ACORN_SECRETS_DIR/postgres_password")@postgres:5432/app"
  if [ ! -s "$ACORN_SECRETS_DIR/bootstrap_token" ]; then
    rm -f "$BOOTSTRAP_SHOWN"
    write_secret bootstrap_token "$(random_hex)"
  fi
  # Keep the owner and mode of files restored from a backup in line.
  for file in "$ACORN_SECRETS_DIR"/*; do
    chmod 600 "$file"
    if [ "$(id -u)" = 0 ]; then chown "$APP_UID:$APP_GID" "$file"; fi
  done
}

install_files() {
  [ -f "$SCRIPT_DIR/compose.production.yaml" ] \
    || die "compose.production.yaml is missing next to install.sh: run it from a checkout of an NTAcorn release"
  (umask 027 && mkdir -p "$INSTALL_DIR" "$STATE_DIR" "$INSTALL_DIR/backups")
  chmod 750 "$INSTALL_DIR"
  chmod 700 "$INSTALL_DIR/backups"
  if ! cmp -s "$SCRIPT_DIR/compose.production.yaml" "$COMPOSE_FILE" 2>/dev/null; then
    cp "$SCRIPT_DIR/compose.production.yaml" "$COMPOSE_FILE.tmp.$$"
    chmod 644 "$COMPOSE_FILE.tmp.$$"
    mv -f "$COMPOSE_FILE.tmp.$$" "$COMPOSE_FILE"
    info "wrote $COMPOSE_FILE"
  fi
  install_optional_secrets
  write_env_file
  compose config --quiet || die "the Compose configuration is invalid"
}

start_stack() {
  log "Pulling the images (only those missing locally)"
  compose pull --quiet --policy missing
  log "Starting NTAcorn (the API applies the database migrations before serving)"
  api_before=$(compose ps -q api 2>/dev/null || true)
  if ! compose up -d --wait --wait-timeout "$WAIT_TIMEOUT" --remove-orphans; then
    compose ps >&2 || true
    die "NTAcorn did not become healthy: see docker compose logs in $INSTALL_DIR"
  fi
  # Compose recreates a container when its configuration changes, not when a secret file does.
  if [ "$SECRETS_CHANGED" = 1 ] && [ -n "$api_before" ] && [ "$(compose ps -q api 2>/dev/null)" = "$api_before" ]; then
    log "Restarting the API to read the changed secrets"
    compose up -d --wait --wait-timeout "$WAIT_TIMEOUT" --force-recreate --no-deps api \
      || die "the API did not become healthy: see docker compose logs api in $INSTALL_DIR"
  fi
}

# Pulls the references absent from the engine; a tag is never pulled again once present.
pull_missing() {
  for ref in "$@"; do
    docker image inspect "$ref" >/dev/null 2>&1 || docker pull --quiet "$ref" >/dev/null || die "cannot pull $ref"
  done
}

bootstrap_link() {
  printf '%s/auth/bootstrap#token=%s' "$ACORN_URL" "$(cat "$ACORN_SECRETS_DIR/bootstrap_token")"
}

# Prints the owner bootstrap link once: after the first successful start, or after rotate-bootstrap.
show_bootstrap_link() {
  if [ -f "$BOOTSTRAP_SHOWN" ]; then
    info "the owner bootstrap link was already shown; install.sh rotate-bootstrap issues a new one"
    return 0
  fi
  printf '\n'
  log "Create the owner account (this link is shown once and works once):"
  printf '\n    %s\n\n' "$(bootstrap_link)"
  : >"$BOOTSTRAP_SHOWN"
  chmod 600 "$BOOTSTRAP_SHOWN"
}

# auth-config as the API answers it inside its container: "<HTTP status> <body>".
auth_config() {
  compose exec -T api curl --silent --max-time 10 --write-out ' %{http_code}' \
    http://localhost:8080/api/v1/auth-config 2>/dev/null || true
}

# --- Commands ----------------------------------------------------------------------------------

cmd_install() {
  check_prerequisites
  stored=$(stored_setting ACORN_VERSION)
  if [ -n "$stored" ] && [ -n "$EXPLICIT_VERSION" ] && [ "$stored" != "$EXPLICIT_VERSION" ]; then
    die "installed version is $stored: use install.sh upgrade --version $EXPLICIT_VERSION to change it"
  fi
  load_env_file
  resolve_settings
  log "Settings"
  print_summary
  confirm "Install NTAcorn with these settings?" || die "cancelled"
  install_files
  ensure_secrets
  start_stack
  log "NTAcorn $ACORN_VERSION is running"
  info "web app: $ACORN_URL"
  info "API:     $ACORN_API_URL"
  show_bootstrap_link
}

cmd_upgrade() {
  check_prerequisites
  require_installed
  [ -n "$EXPLICIT_VERSION" ] || die "give the target version: install.sh upgrade --version <tag>"
  from=$(stored_setting ACORN_VERSION)
  # Image references follow the new version unless given explicitly.
  load_env_file skip-images
  ACORN_API_IMAGE=$EXPLICIT_API_IMAGE
  ACORN_WEB_IMAGE=$EXPLICIT_WEB_IMAGE
  ACORN_CADDY_IMAGE=$EXPLICIT_CADDY_IMAGE
  ASSUME_YES_SAVED=$ASSUME_YES
  ASSUME_YES=1
  resolve_settings
  ASSUME_YES=$ASSUME_YES_SAVED
  log "Upgrading NTAcorn from ${from:-unknown} to $ACORN_VERSION"
  print_summary
  confirm "Upgrade NTAcorn?" || die "cancelled"
  log "Pulling the images of $ACORN_VERSION"
  # Pull before stopping anything: a missing image leaves the running version untouched.
  pull_missing "$ACORN_API_IMAGE" "$ACORN_WEB_IMAGE" "$ACORN_CADDY_IMAGE"
  if [ "$BACKUP" = 1 ] && [ -n "$(compose ps --status running --quiet postgres 2>/dev/null)" ]; then
    backup="$INSTALL_DIR/backups/acorn-${from:-unknown}-$(date -u +%Y%m%dT%H%M%SZ).dump"
    log "Backing up the database to $backup"
    (umask 077 && compose exec -T postgres pg_dump -U app -d app --format=custom >"$backup") \
      || die "the database backup failed; nothing was changed (--no-backup skips it)"
  fi
  install_files
  ensure_secrets
  start_stack
  log "NTAcorn $ACORN_VERSION is running"
  info "to go back, run install.sh upgrade --version ${from:-<previous>}: migrations are not reversed,"
  info "the schema stays compatible with the previous release; restore a backup with pg_restore if needed"
}

cmd_status() {
  require_installed
  load_env_file
  printf 'NTAcorn %s in %s\n' "${ACORN_VERSION:-unknown}" "$INSTALL_DIR"
  printf '  web app %s\n  API     %s\n  apps    *.%s\n\n' "${ACORN_URL:-}" "${ACORN_API_URL:-}" "${ACORN_BASE_DOMAIN:-}"
  compose ps --all --format 'table {{.Service}}\t{{.Image}}\t{{.Status}}'
  failed=0
  for service in postgres redis api web acorn-docker-proxy acorn-caddy; do
    state=$(compose ps --all --format '{{.State}} {{.Health}}' "$service" 2>/dev/null || true)
    case "$state" in
      'running healthy') ;;
      *)
        failed=1
        warn "$service is ${state:-absent}"
        ;;
    esac
  done
  if [ "$failed" = 0 ]; then
    answer=$(auth_config)
    code=${answer##* }
    case "$code" in
      200)
        case "$answer" in
          *'"bootstrapRequired":true'*) printf '\nowner: not created yet (bootstrap link pending)\n' ;;
          *) printf '\nowner: created\n' ;;
        esac
        ;;
      501) printf '\nowner: sign-in is not implemented by this API version (auth-config answers 501)\n' ;;
      *)
        failed=1
        warn "auth-config answered ${code:-nothing}"
        ;;
    esac
  fi
  [ "$failed" = 0 ] || exit 1
  printf 'status: healthy\n'
}

cmd_rotate_bootstrap() {
  require_installed
  load_env_file
  answer=$(auth_config)
  case "$answer" in
    *'"bootstrapRequired":false'*) die "the owner already exists: invite users from the web app instead" ;;
  esac
  log "Issuing a new owner bootstrap token"
  rm -f "$ACORN_SECRETS_DIR/bootstrap_token" "$BOOTSTRAP_SHOWN"
  write_secret bootstrap_token "$(random_hex)"
  # Compose mounts the file itself: the API needs a new container to see the new file.
  compose up -d --wait --wait-timeout "$WAIT_TIMEOUT" --force-recreate --no-deps api
  show_bootstrap_link
}

# Workloads deployed by NTAcorn carry the instance id label; removed only by --purge.
instance_id() {
  # shellcheck disable=SC2016 # expanded inside the container, so the token never leaves it
  compose exec -T api sh -c \
    'curl --silent --fail --max-time 10 -H "authorization: Bearer $(cat /run/secrets/admin_token)" http://localhost:8080/api/v1/instance/settings' \
    2>/dev/null | sed -n 's/.*"instanceId":"\([0-9a-f-]*\)".*/\1/p' || true
}

# remove_workloads containers|networks-and-volumes <instance id>: the networks go once the edge,
# which the runtime attaches to them, is gone.
remove_workloads() {
  label="re.neotamia.acorn.instance=$2"
  if [ "$1" = containers ]; then
    containers=$(docker ps -aq --filter "label=$label")
    # shellcheck disable=SC2086 # one id per word
    [ -z "$containers" ] || docker rm -f $containers >/dev/null
    return 0
  fi
  networks=$(docker network ls -q --filter "label=$label")
  # shellcheck disable=SC2086
  [ -z "$networks" ] || docker network rm $networks >/dev/null
  volumes=$(docker volume ls -q --filter "label=$label")
  # shellcheck disable=SC2086
  [ -z "$volumes" ] || docker volume rm $volumes >/dev/null
  info "removed the apps of instance $2"
}

cmd_uninstall() {
  require_installed
  load_env_file
  if [ "$PURGE" = 0 ]; then
    confirm "Stop and remove the NTAcorn containers (data, secrets and settings are kept)?" || die "cancelled"
    log "Removing the NTAcorn containers"
    compose down --remove-orphans
    log "NTAcorn is stopped; kept:"
    info "the volumes (database, state, certificates), $ACORN_SECRETS_DIR and $ENV_FILE"
    info "the apps NTAcorn deployed, unreachable without the edge"
    info "install.sh starts it again; install.sh uninstall --purge deletes everything"
    return 0
  fi
  printf 'This deletes the NTAcorn database, its secrets, its settings in %s and every app it deployed.\n' \
    "$INSTALL_DIR" >&2
  if [ "$ASSUME_YES" != 1 ]; then
    interactive || die "uninstall --purge: confirm with --yes"
    printf 'Type "purge" to confirm: ' >/dev/tty
    IFS= read -r answer </dev/tty || die "cancelled"
    [ "$answer" = purge ] || die "cancelled"
  fi
  log "Purging NTAcorn"
  id=$(instance_id)
  if [ -n "$id" ]; then
    remove_workloads containers "$id"
  else
    warn "the API is not running: the apps it deployed are left (docker ps --filter label=re.neotamia.acorn.managed)"
  fi
  compose down --volumes --remove-orphans --rmi all
  [ -z "$id" ] || remove_workloads networks-and-volumes "$id"
  # Only what install.sh created: a directory given by mistake (such as /home) keeps its other files.
  for name in admin_token secret_key better_auth_secret backup_key postgres_password database_url bootstrap_token \
    auth_github_client_secret auth_google_client_secret auth_microsoft_client_secret auth_oidc_client_secret \
    smtp_password; do
    rm -f "$ACORN_SECRETS_DIR/$name"
  done
  rmdir "$ACORN_SECRETS_DIR" 2>/dev/null || warn "$ACORN_SECRETS_DIR is not empty: left in place"
  rm -rf "$STATE_DIR" "$INSTALL_DIR/backups"
  # The tmpfs of the deployment secret files holds nothing once the workloads are gone.
  rm -rf "$DEPLOYMENT_SECRETS_DIR"
  rmdir "$(dirname "$DEPLOYMENT_SECRETS_DIR")" 2>/dev/null || true
  rm -f /etc/tmpfiles.d/acorn.conf
  rm -f "$ENV_FILE" "$COMPOSE_FILE"
  rmdir "$INSTALL_DIR" 2>/dev/null || warn "$INSTALL_DIR is not empty: left in place"
  log "NTAcorn is removed"
}

case "$COMMAND" in
  install) cmd_install ;;
  upgrade) cmd_upgrade ;;
  status) cmd_status ;;
  rotate-bootstrap) cmd_rotate_bootstrap ;;
  uninstall) cmd_uninstall ;;
esac
