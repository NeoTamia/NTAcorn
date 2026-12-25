# sample-app fixture

A small Bun server used by the NTAcorn integration tests: `GET /health` answers `ok`, any other
path answers a JSON document. It builds from its `Dockerfile` (base image pinned by digest) and
declares its build and health check in `paas.yaml` v1.

Tests copy this directory into a temporary folder and run `git init` there, so that the git fetcher
clones it from a local `file://` repository.
