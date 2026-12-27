#!/bin/sh
# Install test of lot Y (NTA-35, spec M4 4.3): runs install.sh on a throwaway Docker host
# (Docker-in-Docker, Compose project ntacorn-loty) and checks the whole life cycle through the edge
# of the installed instance, in `tls internal` on *.localhost, published on 127.0.0.1:18670/18671:
#
#   refusals (missing setting, unpinned image), non-interactive install, secret files and modes,
#   bootstrap link printed once, status, API and web through the edge, the edge's read-only Docker
#   API proxy (lot J7), owner bootstrap (once lot U
#   implements it; until then the route must answer 501), idempotent second run, rotate-bootstrap,
#   the optional sign-in provider and SMTP secrets (NTA-95), upgrade to a second local tag without
#   data loss, uninstall keeping the volumes, reinstall on the kept data, and uninstall --purge.
#
#   sh deploy/install/tests/run.sh [--keep]
#
# LOTY_PROJECT (default ntacorn-loty), LOTY_HTTP_PORT and LOTY_HTTPS_PORT (18670, 18671) move the
# throwaway host, so that two runs can share a Docker engine; the image tags follow the project.
#
# The images are not published: the test builds ntacorn-loty.local/ntacorn-{api,web,caddy}:t1 from
# docker/Dockerfile and deploy/caddy, derives :t2 from them (one label more), and loads both tags into
# the throwaway host. LOTY_SKIP_BUILD=1 reuses existing t1 images. Only what the test created is
# removed: the ntacorn-loty project with its anonymous volume, and the images it built.
set -eu

ROOT=$(CDPATH='' cd -- "$(dirname -- "$0")/../../.." && pwd -P)
TEST_COMPOSE="$ROOT/deploy/install/tests/compose.yaml"
PROJECT=${LOTY_PROJECT:-ntacorn-loty}
REGISTRY=$PROJECT.local
HTTP_PORT=${LOTY_HTTP_PORT:-18670}
HTTPS_PORT=${LOTY_HTTPS_PORT:-18671}
# The throwaway host's compose.yaml publishes these ports.
export LOTY_HTTP_PORT="$HTTP_PORT" LOTY_HTTPS_PORT="$HTTPS_PORT"
WEB_HOST=acorn.loty.localhost
API_HOST=api.$WEB_HOST
URL=https://$WEB_HOST:$HTTPS_PORT
# <resource>-<environment>-<project>.<base domain>, the base domain being apps.<web host> by default.
APP_HOST=whoami-production-loty-kept.apps.$WEB_HOST
INSTANCE_PROJECT=ntacorn-production
KEEP=0
[ "${1:-}" = --keep ] && KEEP=1

SCRATCH=$(mktemp -d "${TMPDIR:-/tmp}/ntacorn-loty.XXXXXX")
CA="$SCRATCH/root.crt"
BUILT=""
FAILURES=0
PASSES=0

log() { printf '\n==> %s\n' "$*"; }
pass() {
  PASSES=$((PASSES + 1))
  printf 'PASS  %s\n' "$*"
}
fail() {
  FAILURES=$((FAILURES + 1))
  printf 'FAIL  %s\n' "$*"
}
# check "description" command...: records the outcome, never stops the run.
check() {
  what=$1
  shift
  if "$@"; then pass "$what"; else fail "$what"; fi
}
abort() {
  printf 'ABORT %s\n' "$*"
  exit 1
}

cleanup() {
  status=$?
  if [ "$KEEP" = 1 ]; then
    printf '\nKept: docker compose -p %s -f %s exec host sh, scratch %s\n' "$PROJECT" "$TEST_COMPOSE" "$SCRATCH"
    exit "$status"
  fi
  docker compose -p "$PROJECT" -f "$TEST_COMPOSE" down --volumes --remove-orphans >/dev/null 2>&1 || true
  # shellcheck disable=SC2086 # one reference per word
  [ -z "$BUILT" ] || docker image rm $BUILT >/dev/null 2>&1 || true
  rm -rf "$SCRATCH"
  exit "$status"
}
trap cleanup EXIT
trap 'exit 130' INT TERM

dc() { docker compose -p "$PROJECT" -f "$TEST_COMPOSE" "$@"; }
# A command on the throwaway host, as root.
on_host() { dc exec -T host "$@"; }
# The installed instance's Compose objects, seen from the throwaway host.
instance_ids() { on_host docker ps -aq --no-trunc --filter "label=com.docker.compose.project=$INSTANCE_PROJECT" | sort; }
instance_volumes() { on_host docker volume ls -q --filter "label=com.docker.compose.project=$INSTANCE_PROJECT" | sort; }
container_of() { on_host docker ps -q --no-trunc --filter "label=com.docker.compose.project=$INSTANCE_PROJECT" --filter "label=com.docker.compose.service=$1"; }

# install.sh with the test settings; its output goes to $SCRATCH/<name>.out, shown with the token masked.
installer() {
  name=$1
  shift
  set +e
  dc exec -T \
    -e ACORN_URL="$URL" \
    -e ACORN_ACME_EMAIL=ops@example.com \
    -e ACORN_IMAGE_REGISTRY="$REGISTRY" \
    -e ACORN_EDGE_HTTP_PORT="$HTTP_PORT" \
    -e ACORN_EDGE_HTTPS_PORT="$HTTPS_PORT" \
    "$@" >"$SCRATCH/$name.out" 2>&1
  code=$?
  set -e
  sed 's/token=[0-9a-f]*/token=<redacted>/g' "$SCRATCH/$name.out" | sed 's/^/    | /'
  return "$code"
}
# install.sh with no setting at all: everything comes from the .env of the previous run.
bare_installer() {
  name=$1
  shift
  set +e
  dc exec -T "$@" >"$SCRATCH/$name.out" 2>&1
  code=$?
  set -e
  sed 's/token=[0-9a-f]*/token=<redacted>/g' "$SCRATCH/$name.out" | sed 's/^/    | /'
  return "$code"
}

# edge <host> <path> [curl options]: HTTP status of a request through the installed edge, body in $SCRATCH/body.
edge() {
  host=$1 path=$2
  shift 2
  curl --silent --max-time 15 --cacert "$CA" --resolve "$host:$HTTPS_PORT:127.0.0.1" \
    --output "$SCRATCH/body" --write-out '%{http_code}' "$@" "https://$host:$HTTPS_PORT$path" || printf '000'
}
eventually_edge() {
  host=$1 path=$2 expected=$3
  i=0
  while [ $i -lt 60 ]; do
    [ "$(edge "$host" "$path")" = "$expected" ] && return 0
    i=$((i + 1))
    sleep 2
  done
  return 1
}
body_has() { grep -q "$1" "$SCRATCH/body"; }
output_has() { grep -Eq "$2" "$SCRATCH/$1.out"; }
output_lacks() { ! grep -Eq "$2" "$SCRATCH/$1.out"; }
bootstrap_token_of() { sed -n 's/.*\/auth\/bootstrap#token=\([0-9a-f]\{64\}\).*/\1/p' "$SCRATCH/$1.out" | head -n 1; }
fails() { ! "$@"; }
same_file() { cmp -s "$1" "$2"; }
nonempty() { [ -n "$1" ]; }
empty() { [ -z "$1" ]; }

admin() { on_host cat /opt/acorn/secrets/admin_token; }
project_kept() {
  [ "$(edge "$API_HOST" /api/v1/projects -H "authorization: Bearer $(admin)")" = 200 ] && body_has '"slug":"loty-kept"'
}
fetch_ca() {
  i=0
  while [ $i -lt 60 ]; do
    if on_host docker exec acorn-caddy cat /data/caddy/pki/authorities/local/root.crt >"$CA" 2>/dev/null && [ -s "$CA" ]; then
      return 0
    fi
    i=$((i + 1))
    sleep 2
  done
  return 1
}
# The edge reads Docker through its read-only proxy (lot J7): no socket in acorn-caddy, GET only.
edge_without_socket() { ! on_host docker inspect --format '{{range .Mounts}}{{.Source}} {{end}}' acorn-caddy | grep -q docker.sock; }
# edge_proxy_answers <status> <method> <path>: first status line of a request acorn-caddy makes to the proxy.
edge_proxy_answers() {
  data=""
  [ "$2" = POST ] && data="--post-data={}"
  # shellcheck disable=SC2016 # expanded inside acorn-caddy
  on_host docker exec acorn-caddy sh -c 'wget -S -q -O /dev/null $1 "http://acorn-docker-proxy:2375$2" 2>&1 | head -n 1' \
    sh "$data" "$3" | grep -q " $1 "
}
# Security review L2: acorn-caddy has the fixed address of acorn-platform, the only proxy the API trusts.
edge_platform_address_is() {
  [ "$(on_host docker inspect --format '{{(index .NetworkSettings.Networks "acorn-platform").IPAddress}}' acorn-caddy)" = "$1" ]
}
api_trusts_only() { [ "$(on_host docker exec "$(container_of api)" printenv ACORN_TRUSTED_PROXIES)" = "$1" ]; }
# The web app shares acorn-platform: 21 device-code requests from it, each with another forged
# X-Forwarded-For, all land in its own bucket of 20 (POST /tokens/device), so the last one is limited.
forged_forwarded_for_limited() {
  # shellcheck disable=SC2016 # expanded on the throwaway host
  last=$(on_host sh -c 'i=0; while [ $i -le 20 ]; do
      code=$(docker exec "$1" curl --silent --max-time 10 --output /dev/null --write-out "%{http_code}" \
        -X POST -H "content-type: application/json" -H "x-forwarded-for: 203.0.113.$i" --data "{}" \
        http://api:8080/api/v1/tokens/device)
      i=$((i + 1))
    done; printf "%s" "$code"' sh "$(container_of web)")
  [ "$last" = 429 ]
}
api_image() { on_host docker inspect --format '{{.Config.Image}}' "$(container_of api)"; }
# secret_modes_ok [count]: that many secret files (7 by default), each 0600 and owned by uid 1000.
secret_modes_ok() {
  modes=$(on_host sh -c 'stat -c "%a %u %n" /opt/acorn/secrets/*')
  [ "$(printf '%s\n' "$modes" | wc -l)" -eq "${1:-7}" ] && ! printf '%s\n' "$modes" | grep -v '^600 1000 '
}
# api_secret_is <name> <file on the host>: what the API container reads at /run/secrets/<name>.
api_secret_is() {
  # shellcheck disable=SC2016 # expanded on the throwaway host
  on_host sh -c 'docker exec "$1" cat "/run/secrets/$2" | cmp -s - "$3"' sh "$(container_of api)" "$1" "$2"
}
api_secret_empty() {
  # shellcheck disable=SC2016 # expanded on the throwaway host
  [ "$(on_host sh -c 'docker exec "$1" cat "/run/secrets/$2" | wc -c' sh "$(container_of api)" "$1" | tr -d ' ')" = 0 ]
}
signs_in_with() {
  [ "$(edge "$API_HOST" /api/v1/auth-config)" = 200 ] && body_has "\"id\":\"$1\""
}
mode_is() { [ "$(on_host stat -c %a "$1")" = "$2" ]; }
# The .env holds settings only: no secret value appears in it.
env_without_secrets() {
  # shellcheck disable=SC2016 # expanded on the throwaway host
  on_host sh -c 'for f in /opt/acorn/secrets/*; do grep -qF "$(cat "$f")" /opt/acorn/.env && exit 1; done; exit 0'
}
code_is() {
  expected=$1
  shift
  [ "$(edge "$@")" = "$expected" ]
}
admin_code_is() {
  expected=$1 path=$2
  [ "$(edge "$API_HOST" "$path" -H "authorization: Bearer $(admin)")" = "$expected" ]
}
token_file_is() { [ "$(on_host cat /opt/acorn/secrets/bootstrap_token)" = "$1" ]; }
differs() { [ -n "$1" ] && [ "$1" != "$2" ]; }
env_records() { on_host grep -qx "$1" /opt/acorn/.env; }
backup_taken() {
  # shellcheck disable=SC2016
  on_host sh -c 'for f in /opt/acorn/backups/acorn-t1-*.dump; do test -s "$f" && exit 0; done; exit 1'
}
kept_postgres_volume() { instance_volumes | grep -q '_postgres-data$'; }
first_id() { grep -o '"id":"[0-9a-f-]*"' "$SCRATCH/body" | head -n 1 | sed 's/"id":"\(.*\)"/\1/'; }
admin_request() {
  method=$1 path=$2 data=$3
  edge "$API_HOST" "$path" -X "$method" -H "authorization: Bearer $(admin)" -H 'content-type: application/json' --data "$data"
}
deployment_active() {
  i=0
  while [ $i -lt 150 ]; do
    edge "$API_HOST" "/api/v1/deployments/$1" -H "authorization: Bearer $(admin)" >/dev/null
    body_has '"status":"active"' && return 0
    if body_has '"status":"failed"'; then
      sed 's/^/    | /' "$SCRATCH/body"
      return 1
    fi
    i=$((i + 1))
    sleep 2
  done
  return 1
}
managed_objects() {
  on_host sh -c 'docker ps -aq --filter label=re.neotamia.acorn.managed
    docker network ls -q --filter label=re.neotamia.acorn.managed
    docker volume ls -q --filter label=re.neotamia.acorn.managed'
}

# --- Images ------------------------------------------------------------------------------------

log "Images (not published: built locally)"
if [ "${LOTY_SKIP_BUILD:-0}" != 1 ]; then
  docker build --quiet -f "$ROOT/docker/Dockerfile" --target api -t "$REGISTRY/ntacorn-api:t1" "$ROOT" >/dev/null
  docker build --quiet -f "$ROOT/docker/Dockerfile" --target web -t "$REGISTRY/ntacorn-web:t1" "$ROOT" >/dev/null
  docker build --quiet -t "$REGISTRY/ntacorn-caddy:t1" "$ROOT/deploy/caddy" >/dev/null
  BUILT="$REGISTRY/ntacorn-api:t1 $REGISTRY/ntacorn-web:t1 $REGISTRY/ntacorn-caddy:t1"
fi
IMAGES=""
for app in api web caddy; do
  printf 'FROM %s\nLABEL org.opencontainers.image.version=t2\n' "$REGISTRY/ntacorn-$app:t1" \
    | docker build --quiet -t "$REGISTRY/ntacorn-$app:t2" - >/dev/null
  BUILT="$BUILT $REGISTRY/ntacorn-$app:t2"
  IMAGES="$IMAGES $REGISTRY/ntacorn-$app:t1 $REGISTRY/ntacorn-$app:t2"
done
# shellcheck disable=SC2086 # one reference per word
printf '    %s\n' $IMAGES

log "Throwaway Docker host ($PROJECT)"
dc up -d --wait --wait-timeout 120 >/dev/null
# shellcheck disable=SC2086
docker save $IMAGES | on_host docker load >/dev/null
pass "images loaded into the throwaway host"

# --- Refusals ----------------------------------------------------------------------------------

log "Refusals"
check "a missing setting fails with --yes" \
  fails bare_installer missing-url host sh /src/install.sh --yes --version t1
check "  and names it" output_has missing-url 'ACORN_URL is required'
check "an unpinned image (latest) is refused" fails installer latest host sh /src/install.sh --yes --version latest
check "nothing was installed by the refusals" fails on_host test -e /opt/acorn

# --- Install -----------------------------------------------------------------------------------

log "Non-interactive install"
installer install host sh /src/install.sh --yes --version t1 || abort "install.sh failed"
pass "install.sh --yes succeeds"
check "the owner bootstrap link is printed" \
  output_has install "^ +$URL/auth/bootstrap#token=[0-9a-f]{64}\$"
TOKEN=$(bootstrap_token_of install)
check "the seven secret files are 0600, owned by uid 1000" secret_modes_ok
check "the secrets directory is 0700" mode_is /opt/acorn/secrets 700
check "the .env is 0600" mode_is /opt/acorn/.env 600
check "  and holds no secret" env_without_secrets

log "Status"
check "install.sh status reports healthy" bare_installer status host sh /src/install.sh status
check "  for the six services" output_has status 'status: healthy'

log "Through the edge (tls internal)"
check "the edge serves Caddy's local CA" fetch_ca
check "API /ready answers 200 over HTTPS" eventually_edge "$API_HOST" /ready 200
check "web app answers 200 over HTTPS" eventually_edge "$WEB_HOST" / 200
check "the API refuses /api/v1 without a token (401)" code_is 401 "$API_HOST" /api/v1/projects
check "the administrator token is accepted" admin_code_is 200 /api/v1/projects

log "Only the edge is a trusted proxy (L2)"
check "acorn-caddy has the fixed address 172.30.250.2 on acorn-platform" edge_platform_address_is 172.30.250.2
check "  which is the only proxy the API trusts" api_trusts_only 172.30.250.2
check "  and the .env records it" env_records ACORN_EDGE_ADDRESS=172.30.250.2
check "a forged X-Forwarded-For from the web container chooses no rate-limit bucket" forged_forwarded_for_limited

log "The edge's Docker API proxy (read-only)"
check "acorn-caddy mounts no Docker socket" edge_without_socket
check "  reads Docker through the proxy (GET /_ping)" edge_proxy_answers 200 GET /_ping
check "  which refuses a container creation (POST)" edge_proxy_answers 405 POST /v1.47/containers/create
check "  and the files of a container" edge_proxy_answers 403 GET "/v1.47/containers/$(container_of api)/archive?path=/run/secrets"

log "Owner bootstrap"
BOOTSTRAPPED=0
config_code=$(edge "$API_HOST" /api/v1/auth-config)
case "$config_code" in
  200)
    check "auth-config says the bootstrap is pending" body_has '"bootstrapRequired":true'
    code=$(edge "$API_HOST" /api/v1/bootstrap -X POST -H 'content-type: application/json' \
      --data "{\"token\":\"$TOKEN\",\"email\":\"owner@example.com\",\"name\":\"Owner\",\"password\":\"loty-owner-password\"}")
    check "POST /bootstrap with the printed token creates the owner (201)" [ "$code" = 201 ]
    edge "$API_HOST" /api/v1/auth-config >/dev/null
    check "the bootstrap is no longer required" body_has '"bootstrapRequired":false'
    check "public registration is disabled by default" body_has '"registrationEnabled":false'
    code=$(edge "$API_HOST" /api/v1/bootstrap -X POST -H 'content-type: application/json' \
      --data "{\"token\":\"$TOKEN\",\"email\":\"second@example.com\",\"name\":\"Second\",\"password\":\"loty-owner-password\"}")
    check "the bootstrap link works once" [ "$code" != 201 ]
    BOOTSTRAPPED=1
    ;;
  501)
    pass "auth-config answers 501: sign-in is pending lot U"
    code=$(edge "$API_HOST" /api/v1/bootstrap -X POST -H 'content-type: application/json' \
      --data "{\"token\":\"$TOKEN\",\"email\":\"owner@example.com\",\"name\":\"Owner\",\"password\":\"loty-owner-password\"}")
    check "POST /bootstrap is routed through the edge (501 until lot U)" [ "$code" = 501 ]
    ;;
  *) fail "auth-config answered $config_code" ;;
esac

log "Data to keep"
code=$(edge "$API_HOST" /api/v1/projects -X POST -H "authorization: Bearer $(admin)" \
  -H 'content-type: application/json' --data '{"slug":"loty-kept","name":"Kept across upgrades"}')
check "a project is created (201)" [ "$code" = 201 ]
PROJECT_ID=$(first_id)
check "  and listed" project_kept

log "An app deployed by the LocalAgent"
edge "$API_HOST" "/api/v1/projects/$PROJECT_ID/environments" -H "authorization: Bearer $(admin)" >/dev/null
ENVIRONMENT_ID=$(first_id)
code=$(admin_request POST "/api/v1/environments/$ENVIRONMENT_ID/resources" \
  '{"slug":"whoami","name":"whoami","spec":{"type":"container","source":{"kind":"image","image":"traefik/whoami:v1.11"},"exposure":{"http":{"port":80}}}}')
check "a resource is created in production (201)" [ "$code" = 201 ]
RESOURCE_ID=$(first_id)
code=$(admin_request POST "/api/v1/resources/$RESOURCE_ID/deployments" '{}')
check "its deployment is accepted (202)" [ "$code" = 202 ]
DEPLOYMENT_ID=$(first_id)
check "  and becomes active on the local server" deployment_active "$DEPLOYMENT_ID"
check "the app answers on its platform hostname through the edge" \
  eventually_edge "$APP_HOST" / 200

# --- Idempotence -------------------------------------------------------------------------------

log "Second run (settings from the .env only)"
on_host sh -c 'cat /opt/acorn/.env /opt/acorn/secrets/*' | cksum >"$SCRATCH/files.before"
instance_ids >"$SCRATCH/ids.before"
check "install.sh --yes succeeds again" bare_installer rerun host sh /src/install.sh --yes
check "  without printing the bootstrap link again" output_lacks rerun 'bootstrap#token='
on_host sh -c 'cat /opt/acorn/.env /opt/acorn/secrets/*' | cksum >"$SCRATCH/files.after"
instance_ids >"$SCRATCH/ids.after"
check "  keeping the settings and secrets byte for byte" same_file "$SCRATCH/files.before" "$SCRATCH/files.after"
check "  without recreating any container" same_file "$SCRATCH/ids.before" "$SCRATCH/ids.after"
check "  and the data" project_kept
check "a version change outside upgrade is refused" fails bare_installer change host sh /src/install.sh --yes --version t2

log "Rotate the bootstrap link"
if [ "$BOOTSTRAPPED" = 1 ]; then
  check "rotate-bootstrap is refused once the owner exists" \
    fails bare_installer rotate host sh /src/install.sh rotate-bootstrap
else
  check "rotate-bootstrap succeeds" bare_installer rotate host sh /src/install.sh rotate-bootstrap
  ROTATED=$(bootstrap_token_of rotate)
  check "  with a new link" differs "$ROTATED" "$TOKEN"
  check "  stored in the token file" token_file_is "$ROTATED"
  check "  and the API still ready" eventually_edge "$API_HOST" /ready 200
fi

# --- Optional secrets (NTA-95) -----------------------------------------------------------------

log "Sign-in provider and SMTP secrets"
# The operator's files, outside the install directory; random values, never printed.
on_host sh -c 'umask 077 && mkdir -p /root/acorn-input &&
  od -An -N24 -tx1 /dev/urandom | tr -d " \n" >/root/acorn-input/github-client-secret &&
  od -An -N24 -tx1 /dev/urandom | tr -d " \n" >/root/acorn-input/smtp-password'
GITHUB_SECRET=$(on_host cat /root/acorn-input/github-client-secret)
check "the first install mounted none of them" api_secret_empty auth_github_client_secret
check "a client secret without its client id is refused" \
  fails bare_installer half-provider host env ACORN_AUTH_GITHUB_CLIENT_SECRET_FILE=/root/acorn-input/github-client-secret \
  sh /src/install.sh --yes
check "  and names the missing setting" output_has half-provider 'needs ACORN_AUTH_GITHUB_CLIENT_ID'
check "  copying nothing" fails on_host test -e /opt/acorn/secrets/auth_github_client_secret
with_secrets() {
  name=$1
  shift
  bare_installer "$name" host env ACORN_AUTH_GITHUB_CLIENT_ID=loty-github-client \
    ACORN_AUTH_GITHUB_CLIENT_SECRET_FILE=/root/acorn-input/github-client-secret \
    ACORN_SMTP_HOST=smtp.example.com ACORN_SMTP_FROM='NTAcorn <acorn@example.com>' ACORN_SMTP_USER=acorn \
    ACORN_SMTP_PASSWORD_FILE=/root/acorn-input/smtp-password "$@" sh /src/install.sh --yes
}
check "install.sh takes the GitHub sign-in and the SMTP password files" with_secrets secrets
check "  without printing them" output_lacks secrets "$GITHUB_SECRET"
check "  copied as two more secret files, 0600 and owned by uid 1000" secret_modes_ok 9
check "  the .env records the client id" env_records ACORN_AUTH_GITHUB_CLIENT_ID=loty-github-client
check "  and the copy of the secret" \
  env_records ACORN_AUTH_GITHUB_CLIENT_SECRET_FILE=/opt/acorn/secrets/auth_github_client_secret
check "  and still holds no secret" env_without_secrets
check "the API reads the client secret" api_secret_is auth_github_client_secret /root/acorn-input/github-client-secret
check "  and the SMTP password" api_secret_is smtp_password /root/acorn-input/smtp-password
check "  and an empty file for the providers left out" api_secret_empty auth_google_client_secret
check "the login page offers GitHub" signs_in_with github
check "status is healthy with the secrets" bare_installer status-secrets host sh /src/install.sh status
on_host sh -c 'od -An -N24 -tx1 /dev/urandom | tr -d " \n" >/root/acorn-input/github-client-secret'
check "a new client secret file replaces the copy" with_secrets rotated-secret
check "  which the API reads after its restart" \
  api_secret_is auth_github_client_secret /root/acorn-input/github-client-secret
check "  still offering GitHub" signs_in_with github
check "a run without them keeps them" bare_installer secrets-kept host sh /src/install.sh --yes
check "  mounted" api_secret_is smtp_password /root/acorn-input/smtp-password

# --- Upgrade -----------------------------------------------------------------------------------

log "Upgrade to t2"
postgres_before=$(container_of postgres)
check "install.sh upgrade --version t2 succeeds" bare_installer upgrade host sh /src/install.sh upgrade --version t2 --yes
check "the API runs the t2 image" [ "$(api_image)" = "$REGISTRY/ntacorn-api:t2" ]
check "the .env records t2" env_records ACORN_VERSION=t2
check "PostgreSQL was not restarted" [ "$(container_of postgres)" = "$postgres_before" ]
check "a database backup was taken" backup_taken
check "the data survived the upgrade" project_kept
check "the web app still answers through the edge" eventually_edge "$WEB_HOST" / 200
check "status is healthy after the upgrade" bare_installer status-upgraded host sh /src/install.sh status
check "the app still answers after the upgrade" eventually_edge "$APP_HOST" / 200
check "the sign-in secrets survived the upgrade" signs_in_with github

# --- Uninstall ---------------------------------------------------------------------------------

log "Uninstall"
check "uninstall --purge without --yes nor a terminal is refused" \
  fails bare_installer purge-refused host sh /src/install.sh uninstall --purge
check "install.sh uninstall --yes succeeds" bare_installer uninstall host sh /src/install.sh uninstall --yes
check "  removing every container" empty "$(instance_ids)"
check "  keeping the volumes" kept_postgres_volume
check "  keeping the secrets" on_host test -s /opt/acorn/secrets/admin_token

log "Reinstall on the kept data"
check "install.sh --yes starts it again" bare_installer reinstall host sh /src/install.sh --yes
check "  with the data" project_kept
check "  and the app answers again" eventually_edge "$APP_HOST" / 200

log "Purge"
check "install.sh uninstall --purge --yes succeeds" bare_installer purge host sh /src/install.sh uninstall --purge --yes
check "  removing every container" empty "$(instance_ids)"
check "  and every volume" empty "$(instance_volumes)"
check "  and the install directory" fails on_host test -e /opt/acorn
check "  and the apps NTAcorn deployed, with their networks and volumes" empty "$(managed_objects)"

printf '\n%s passed, %s failed\n' "$PASSES" "$FAILURES"
[ "$FAILURES" = 0 ]
