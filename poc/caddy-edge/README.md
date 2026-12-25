# POC caddy-edge (NTA-17)

acorn-caddy in front of two whoami containers, without NTAcorn: a shared site, a redirect and a
plain HTTP host, all on `*.poc.localhost` with Caddy's internal CA.

```sh
docker compose -f poc/caddy-edge/compose.yaml up -d --build
curl -k --resolve web.poc.localhost:18445:127.0.0.1 https://web.poc.localhost:18445/   # Name: web
curl -k --resolve www.poc.localhost:18445:127.0.0.1 https://www.poc.localhost:18445/   # Name: web
curl -k --resolve api.poc.localhost:18445:127.0.0.1 https://api.poc.localhost:18445/   # Name: api
curl -kI --resolve old.poc.localhost:18445:127.0.0.1 https://old.poc.localhost:18445/  # 301 to web
curl --resolve plain.poc.localhost:18482:127.0.0.1 http://plain.poc.localhost:18482/   # Name: api
docker compose -f poc/caddy-edge/compose.yaml up -d --scale api=0                        # route gone, no restart
docker compose -f poc/caddy-edge/compose.yaml down --volumes
```

Ports: `POC_EDGE_HTTP_PORT` (18482) and `POC_EDGE_HTTPS_PORT` (18445), on loopback only. The
automated version of these checks lives in `packages/edge/caddy/tests/integration`.
