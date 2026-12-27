# Installing NTAcorn on a server

`install.sh` (NTA-35) installs a single-host NTAcorn instance with Docker and Compose v2, upgrades it
and removes it. It runs `compose.production.yaml`, which holds the whole instance:

| Service              | Role                                                                                                                     |
| -------------------- | ------------------------------------------------------------------------------------------------------------------------ |
| `api`                | The API, its deployment worker and the in-process LocalAgent that drives this host's Docker engine (server `local`)      |
| `web`                | The web app                                                                                                              |
| `postgres`           | PostgreSQL 18, the source of truth (volume `ntacorn-production_postgres-data`)                                           |
| `redis`              | The deployment queue, without persistence                                                                                |
| `acorn-caddy`        | The edge: Caddy with caddy-docker-proxy, on ports 80 and 443, ACME certificates; it creates the `acorn-platform` network |
| `acorn-docker-proxy` | The edge's read-only view of Docker: `acorn-caddy` reads its routes through it and mounts no Docker socket (see below)   |

**The edge mounts no Docker socket.** caddy-docker-proxy only needs to read the containers, their
networks and the engine's events. `acorn-docker-proxy`
([wollomatic/socket-proxy](https://github.com/wollomatic/socket-proxy), pinned by digest) mounts the
socket read-only, runs as nobody in the socket's group (`DOCKER_GID`, written to the `.env`), and
answers `acorn-caddy` alone, over an internal network of the two, with GET requests on those
endpoints only; anything else, writes, container files and logs included, answers 403. A routing
bug in the edge therefore no longer gives the Docker engine, so root on the host. The API keeps the
real socket: it attaches the edge to the apps' networks and writes the manual certificates into it.

**Only the edge is a trusted proxy.** The API reads the client address of its rate limits and of
the audit log from `X-Forwarded-For` only when the request comes from `acorn-caddy`. The edge has a
fixed address on `acorn-platform`, the `.2` of `ACORN_PLATFORM_SUBNET` (`172.30.250.2` by default),
and `ACORN_TRUSTED_PROXIES` holds that address alone: the web app shares the network, and trusting
the whole subnet would let a compromised web container choose its own rate-limit bucket and audit
address. Docker hands out the other addresses of the network from its upper half (`.128/25`), so no
container can take the edge's.

**Why the LocalAgent and not an agent container.** The local server is driven by the API itself
(`ACORN_LOCAL_AGENT=true`), as in M1 and M2. An `acorn-agent` container on the same host would need
the join flow (`acorn server add`, a join token, mutual TLS) before the first deployment, so an
authenticated user, which does not exist yet at install time. It would also mount the same Docker
socket a second time and add one more image to pin. Remote servers still run
[`deploy/agent/compose.yaml`](../deploy/agent/compose.yaml) ([multi-node](multi-node.md)); a control
plane that should run no workload sets `ACORN_LOCAL_AGENT=false`.

## Requirements

- Linux on x86_64 or arm64, with root access (`sudo`).
- Docker Engine 24 or later and the Compose v2 plugin, 2.24 or later (`docker compose version`).
  Install them from [Docker's repositories](https://docs.docker.com/engine/install/).
- Ports 80 and 443 (TCP, and UDP 443 for HTTP/3) free on the host and open to the internet: Let's
  Encrypt validates through port 80 or 443. Docker publishes them past `ufw`; filter with your
  provider's firewall if needed.
- Git, to fetch the installer.

## DNS

Choose three names and point them at the server's public address (A, and AAAA if it has IPv6):

| Record                     | Example                    | Serves                                                        |
| -------------------------- | -------------------------- | ------------------------------------------------------------- |
| the web app                | `acorn.example.com`        | the UI; also the origin of the bootstrap and invitation links |
| the API                    | `api.acorn.example.com`    | the API, the CLI and the join URL of remote agents            |
| a wildcard for deployments | `*.apps.acorn.example.com` | `<resource>-<environment>-<project>.apps.acorn.example.com`   |

The installer derives the API and app names from the web app's: `api.<host>` and `apps.<host>`.
Check the records with `dig +short acorn.example.com` before installing: Caddy asks for each
certificate on the first request, and Let's Encrypt limits failed validations.

## Install

The installer is not piped from the network: fetch a release with Git, check what you run, then run
it from the checkout, where it finds `compose.production.yaml`.

```sh
git clone --depth 1 --branch <release tag> https://github.com/NeoTamia/NTAcorn.git
cd NTAcorn
less install.sh
sudo ./install.sh
```

It checks the prerequisites, then asks for the public URL of the web app, the API URL, the base
domain of the apps, the ACME email and the version. Every answer can also be given beforehand, for a
non-interactive install:

```sh
sudo ACORN_URL=https://acorn.example.com ACORN_ACME_EMAIL=ops@example.com \
  ./install.sh --yes --version 1.0.0
```

The version is the tag of the `ntacorn-api`, `ntacorn-web` and `ntacorn-caddy` images (registry
`ghcr.io/neotamia`, or `ACORN_IMAGE_REGISTRY`). `latest` is refused: an instance always runs pinned
images. `ACORN_API_IMAGE`, `ACORN_WEB_IMAGE` and `ACORN_CADDY_IMAGE` take a full reference, a digest
(`...@sha256:...`) included. Without `--version` in a Git checkout, the default is `sha-<commit>`, the
tag the OCI workflow gives to the images of every commit on `dev` and `main`.

At the end, the installer prints the owner bootstrap link, once:

```text
==> Create the owner account (this link is shown once and works once):

    https://acorn.example.com/auth/bootstrap#token=<64 hexadecimal characters>
```

Open it and create the owner account. The token sits in the URL fragment, so it never reaches a
server log; the API refuses it once an owner exists, and public registration stays disabled until
the owner enables it. If the link is lost before the owner exists, `sudo ./install.sh
rotate-bootstrap` issues a new one.

Running `install.sh` again is safe: it keeps the secrets, the settings and the data, and recreates
only the containers whose configuration changed. To change a setting, give its new value (or edit
the `.env`) and run it again.

## What it writes

Everything lives under `/opt/acorn` (`--dir` or `ACORN_INSTALL_DIR`):

| Path                                                             | Content                                                                                                       | Mode |
| ---------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------- | ---- |
| `compose.yaml`                                                   | A copy of `compose.production.yaml`                                                                           | 0644 |
| `.env`                                                           | The settings below; Compose reads it, no secret inside                                                        | 0600 |
| `secrets/` (`ACORN_SECRETS_DIR`)                                 | One file per secret, owned by uid 1000 (the images' `bun` user)                                               | 0700 |
| `secrets/admin_token`                                            | Static administrator token (`ACORN_ADMIN_TOKEN_FILE`), for bootstrap and CLI                                  | 0600 |
| `secrets/secret_key`                                             | `ACORN_SECRET_KEY`, the AES-256-GCM key of secret variables                                                   | 0600 |
| `secrets/better_auth_secret`                                     | Signing secret of the sessions (`BETTER_AUTH_SECRET_FILE`)                                                    | 0600 |
| `secrets/backup_key`                                             | Client-side key of encrypted backups (`ACORN_BACKUP_KEY_FILE`): keep a copy off the host to restore elsewhere | 0600 |
| `secrets/bootstrap_token`                                        | One-time token of the owner bootstrap link (`ACORN_BOOTSTRAP_TOKEN_FILE`)                                     | 0600 |
| `secrets/postgres_password`                                      | PostgreSQL password                                                                                           | 0600 |
| `secrets/database_url`                                           | The API's database URL, built from that password                                                              | 0600 |
| `secrets/auth_<provider>_client_secret`, `secrets/smtp_password` | Only when given: copies of the sign-in and SMTP secret files ([below](#sign-in-providers-and-mail))           | 0600 |
| `backups/`                                                       | Database dumps taken by `upgrade`                                                                             | 0700 |
| `state/`                                                         | Installer state (whether the bootstrap link was shown)                                                        | 0750 |

Each generated secret is 32 random bytes in hexadecimal, from `/dev/urandom`. Keep `secrets/` with
the database backups: `secret_key` decrypts the secret variables and the instance CA lives on the
`acorn-state` volume.

```sh
cd /opt/acorn
sudo docker compose ps
sudo docker compose logs --tail=100 api
```

## Sign-in providers and mail

Without any setting, the owner signs in with a password (and a second factor) and invitations are
links the inviter copies. GitHub, Google, Microsoft and a generic OIDC provider such as NTAuth are
enabled by their client id and their client secret together; SMTP sends the invitation mails. The
secrets are files: give the path of a file that holds the value, never the value itself.

```sh
sudo ACORN_AUTH_GITHUB_CLIENT_ID=Iv23liExample \
  ACORN_AUTH_GITHUB_CLIENT_SECRET_FILE=/root/github-client-secret \
  ACORN_SMTP_HOST=smtp.example.com ACORN_SMTP_FROM='NTAcorn <acorn@example.com>' \
  ACORN_SMTP_USER=acorn ACORN_SMTP_PASSWORD_FILE=/root/smtp-password \
  ./install.sh --yes
```

| Variable                                   | Provider or use                                                                                                                 |
| ------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------- |
| `ACORN_AUTH_GITHUB_CLIENT_ID`              | GitHub sign-in: a dedicated OAuth App, callback `<API URL>/api/v1/auth/callback/github`                                         |
| `ACORN_AUTH_GOOGLE_CLIENT_ID`              | Google                                                                                                                          |
| `ACORN_AUTH_MICROSOFT_CLIENT_ID`           | Microsoft Entra ID, with `ACORN_AUTH_MICROSOFT_TENANT_ID` (default `common`)                                                    |
| `ACORN_AUTH_OIDC_CLIENT_ID`                | A generic OIDC provider, with `ACORN_AUTH_OIDC_ISSUER` and `ACORN_AUTH_OIDC_NAME`                                               |
| `ACORN_AUTH_<PROVIDER>_CLIENT_SECRET_FILE` | The file of that provider's client secret (`GITHUB`, `GOOGLE`, `MICROSOFT`, `OIDC`)                                             |
| `ACORN_SMTP_HOST`, `ACORN_SMTP_FROM`       | The SMTP server and the sender; `ACORN_SMTP_PORT` (587), `ACORN_SMTP_SECURITY` (`starttls`, `tls` or `none`), `ACORN_SMTP_USER` |
| `ACORN_SMTP_PASSWORD_FILE`                 | The file of the SMTP password                                                                                                   |

The installer refuses a client id without its secret file and the reverse, an OIDC client without
its issuer, and SMTP without a sender. It copies each secret file into `secrets/` (mode 0600, uid 1000) and records the copy's path in the `.env`, with the other settings; `compose.yaml` mounts the
copies as Compose secrets, and `/dev/null` (read as no value) for those not given, so an instance
without them is unchanged. The settings are kept: later runs need none of them again.

- **To change a secret**, give the variable again with the new file: the copy is replaced and the
  API restarted to read it.
- **To remove one**, delete its copy in `secrets/` and the matching client id from the `.env`, then
  run `install.sh` again.

The values of these settings go to the `.env` as they are: quotes, `$`, `\`, `#` and backquotes are
refused there.

## Status

```sh
sudo ./install.sh status
```

It lists the services, checks that the six are running and healthy, and tells whether the owner
exists yet. It exits with a non-zero status otherwise.

## Upgrade

```sh
git fetch --tags && git checkout <new release tag>
sudo ./install.sh upgrade --version 1.1.0
```

The upgrade pulls the new images first (a missing image leaves the running version untouched),
dumps the database to `backups/acorn-<previous version>-<time>.dump`, installs the release's
`compose.yaml`, then recreates the containers whose image changed. The API applies the pending
migrations under an advisory lock before it serves traffic; PostgreSQL, its volume and the deployed
apps are not touched. `--no-backup` skips the dump.

Upgrading to the release of lot J7 adds `acorn-docker-proxy` and recreates `acorn-caddy` once (its
socket mount goes): the edge is down for a few seconds, its certificates stay in their volume. The
same release restricts repository links: only owners and admins link new repositories until they
allow installations of the GitHub App per project (`acorn project installations allow`); the
existing links keep working.

Upgrading to the release of lot J8 gives `acorn-caddy` its fixed address on `acorn-platform`:
Compose recreates the network once, with the API, the web app and the edge (a few seconds of
downtime); the API then attaches the edge to the apps' networks again when it starts.

Migrations stay compatible with the previous release, so going back is the same command with the
previous version. They are not reversed: restore a dump with `pg_restore` only to undo the data.

## Uninstall

```sh
sudo ./install.sh uninstall
```

It removes the NTAcorn containers and networks and keeps the volumes (database, state, certificates),
the secrets and the `.env`: `install.sh` starts the same instance again. The apps NTAcorn deployed
keep running but are unreachable without the edge.

```sh
sudo ./install.sh uninstall --purge
```

`--purge` asks to type `purge` (or takes `--yes`), then deletes the apps NTAcorn deployed (containers,
networks and volumes labelled with the instance id), the NTAcorn containers, volumes and images, the
secrets and the install directory. Nothing can be recovered afterwards.

## Settings

| Variable                       | Default                            | Meaning                                                                 |
| ------------------------------ | ---------------------------------- | ----------------------------------------------------------------------- |
| `ACORN_URL`                    | asked                              | Public URL of the web app (`https://`, no path)                         |
| `ACORN_API_URL`                | `https://api.<ACORN_URL host>`     | Public URL of the API, also the join URL of remote agents               |
| `ACORN_BASE_DOMAIN`            | `apps.<ACORN_URL host>`            | Base domain of the apps' platform hostnames                             |
| `ACORN_ACME_EMAIL`             | asked                              | Email of the ACME account                                               |
| `ACORN_VERSION`                | `sha-<commit>` in a Git checkout   | Image tag                                                               |
| `ACORN_IMAGE_REGISTRY`         | `ghcr.io/neotamia`                 | Registry of the `ntacorn-*` images                                      |
| `ACORN_API_IMAGE` ...          | `<registry>/ntacorn-api:<version>` | Full image references (also `WEB` and `CADDY`)                          |
| `ACORN_INSTALL_DIR`            | `/opt/acorn`                       | Install directory                                                       |
| `ACORN_SECRETS_DIR`            | `<install dir>/secrets`            | Secret files                                                            |
| `ACORN_EDGE_BIND_ADDRESS`      | `0.0.0.0`                          | Address the edge listens on                                             |
| `ACORN_EDGE_HTTP_PORT`         | `80`                               | HTTP port of the edge                                                   |
| `ACORN_EDGE_HTTPS_PORT`        | `443`                              | HTTPS port of the edge, kept in the URLs sent to GitHub                 |
| `ACORN_PLATFORM_SUBNET`        | `172.30.250.0/24`                  | `/24` of `acorn-platform`; the edge is its `.2`, the only proxy trusted |
| `ACORN_LOCAL_AGENT`            | `true`                             | `false`: this host runs no app, only remote servers do                  |
| `ACORN_DEPLOY_CONCURRENCY`     | `2`                                | Deployments run at the same time                                        |
| `ACORN_AUTH_*`, `ACORN_SMTP_*` | empty (off)                        | Sign-in providers and mail, [above](#sign-in-providers-and-mail)        |

Hostnames under `.localhost` get certificates from Caddy's own CA (`tls internal`) instead of ACME,
which is how the install test runs.

## Manual certificates

A domain whose TLS strategy is `manual` serves a certificate you upload instead of an ACME one:

```sh
acorn domain certificate web shop.example.com --cert shop.crt --key shop.key [--chain chain.crt]
acorn domain certificate web shop.example.com          # what is uploaded
acorn domain certificate web shop.example.com --remove # once the domain left the manual strategy
```

The API checks that the key matches, that the certificate covers the host (a wildcard covers one
label), that it is valid now and that the chain is coherent, then stores the key encrypted with
`secret_key`. The agent of the domain's server writes the pair into the `acorn-certificates` volume
of `acorn-caddy` (mode 0600). A replacement is served at once, without restarting Caddy; the first
certificate of a domain needs a deployment. A daily job alerts 30, 14, 7 and 1 days before any
certificate expires (`certificate.expiring`), manual or ACME. An owner runs it at once with
`acorn domain certificates check` (`POST /api/v1/certificates/expiry-check`), which lists the alerts
it sent; a threshold already alerted is not sent again.

## Testing the installer

`sh deploy/install/tests/run.sh` builds the images from `docker/Dockerfile` and `deploy/caddy`
(tagged `ntacorn-loty.local/ntacorn-*:t1`, plus a `t2` derived from them), loads them into a
throwaway Docker-in-Docker host (Compose project `ntacorn-loty`), and runs the installer there as on
a fresh server, with the edge published on `127.0.0.1:18670` and `18671`. It checks the refusals,
the non-interactive install, the secret files, `status`, the API and the web app through the edge in
`tls internal`, the edge as the only trusted proxy (its fixed address, and a forged
`X-Forwarded-For` from the web container that still lands in that container's rate-limit bucket),
the edge's read-only Docker proxy (no socket in `acorn-caddy`, writes and files refused), the owner bootstrap (the route answers 501 until sign-in is implemented), an app
deployed by the LocalAgent, a second run, `rotate-bootstrap`, the GitHub sign-in and SMTP password
files (refusal of half a provider, copies and modes, what the API reads, a replaced secret, the
provider on the login page), `upgrade` to `t2`, `uninstall`, a reinstall on the kept data and
`uninstall --purge`. `--keep` leaves the throwaway host running; `LOTY_SKIP_BUILD=1` reuses existing
`t1` images. `LOTY_PROJECT`, `LOTY_HTTP_PORT` and `LOTY_HTTPS_PORT` move the project (and the image
tags, `<project>.local/...`) and the ports, so that two runs share a Docker engine. The `Install` CI
job runs it.
