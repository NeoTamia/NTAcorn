# Changelog

## 0.1.0 (2026-12-26)


### ✨ Features

* **core:** Add the registry, event bus, deployment pipeline and API skeleton (socle S3) ([245f743](https://github.com/NeoTamia/NTAcorn/commit/245f74325174eb6c4ae5133a2f4c8430eb1eefb3))
* **edge-caddy:** Generate caddy-docker-proxy labels per TLS strategy ([eb3184a](https://github.com/NeoTamia/NTAcorn/commit/eb3184a49b2815b6545eea20ac1291d6b5c45bf3))
* **edge-caddy:** Let ACORN_PLATFORM_NETWORK rename the edge network ([af1cb0d](https://github.com/NeoTamia/NTAcorn/commit/af1cb0dbe85f794154323f5df426953b994d1991))
* **edge-caddy:** Probe edge certificates over TLS ([2edf39f](https://github.com/NeoTamia/NTAcorn/commit/2edf39f0e3c3c1e8c3daf0e99c37afa6eeb3b451))
* **edge-caddy:** Serve manual certificates ([3104cb9](https://github.com/NeoTamia/NTAcorn/commit/3104cb9b39c24cece13036ffef412c536c54fe28))


### 🐛 Bug Fixes

* **edge-caddy:** Keep wildcard matcher names whole in caddy-docker-proxy ([64aad9d](https://github.com/NeoTamia/NTAcorn/commit/64aad9de7c6a66a48f95364ad61b4219a143d4ee))


### 📚 Documentation

* **edge-caddy:** Document the labels, user label rules, wildcard spike and caddy-edge POC ([291c7a3](https://github.com/NeoTamia/NTAcorn/commit/291c7a3ebdef711121964bd3dec87e5cdc2705d2))


### 🧪 Tests

* **edge-caddy:** Give the Docker edge tests room on a slow runner ([e2436a1](https://github.com/NeoTamia/NTAcorn/commit/e2436a1dfc9ab6dd1e5da707160aa25f83e27c48))
* **edge-caddy:** Run acorn-caddy in front of whoami containers ([43ddaa0](https://github.com/NeoTamia/NTAcorn/commit/43ddaa01ead6e5ce33df39ec09697e31e77e2d77))


### 🔧 Build System

* Prepare the NTAcorn workspaces (socle S0) ([3d01311](https://github.com/NeoTamia/NTAcorn/commit/3d013115b034b0be9b2d42b6613a2be281dfe81f))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @neotamia/ntacorn-contracts bumped to 0.1.0
