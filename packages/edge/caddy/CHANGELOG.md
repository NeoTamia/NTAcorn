# Changelog

## 0.1.0 (2026-12-28)


### ✨ Features

* **contracts:** Allow only safe directives in custom edge labels ([2715141](https://github.com/NeoTamia/NTAcorn/commit/27151413ff0575b2ec4661668abcf1166f5adfa1))
* **core:** Add the registry, event bus, deployment pipeline and API skeleton (socle S3) ([245f743](https://github.com/NeoTamia/NTAcorn/commit/245f74325174eb6c4ae5133a2f4c8430eb1eefb3))
* **deploy:** Read Docker through a read-only proxy in acorn-caddy ([536a717](https://github.com/NeoTamia/NTAcorn/commit/536a717ba4a689038bf14df298cc71209208b908))
* **edge-caddy:** Generate caddy-docker-proxy labels per TLS strategy ([eb3184a](https://github.com/NeoTamia/NTAcorn/commit/eb3184a49b2815b6545eea20ac1291d6b5c45bf3))
* **edge-caddy:** Let ACORN_PLATFORM_NETWORK rename the edge network ([af1cb0d](https://github.com/NeoTamia/NTAcorn/commit/af1cb0dbe85f794154323f5df426953b994d1991))
* **edge-caddy:** Probe edge certificates over TLS ([2edf39f](https://github.com/NeoTamia/NTAcorn/commit/2edf39f0e3c3c1e8c3daf0e99c37afa6eeb3b451))
* **edge-caddy:** Serve manual certificates ([3104cb9](https://github.com/NeoTamia/NTAcorn/commit/3104cb9b39c24cece13036ffef412c536c54fe28))


### 🐛 Bug Fixes

* **deploy:** Trust X-Forwarded-For from acorn-caddy's address only ([62b90dd](https://github.com/NeoTamia/NTAcorn/commit/62b90ddfe7ca610b56b68eab53b48e3c3976e0fe))
* **edge-caddy:** Drop ordering prefixes in the caddy validate render ([7fa5a21](https://github.com/NeoTamia/NTAcorn/commit/7fa5a21eaa8804e6ccd5c0d1704d02cc984210ca))
* **edge-caddy:** Keep wildcard matcher names whole in caddy-docker-proxy ([64aad9d](https://github.com/NeoTamia/NTAcorn/commit/64aad9de7c6a66a48f95364ad61b4219a143d4ee))
* **edge-caddy:** Look only at managed tls labels in servedBy ([3eed1ff](https://github.com/NeoTamia/NTAcorn/commit/3eed1ff7adfaa25979d8b109bb48b32f28624ef9))
* **edge-caddy:** Name wildcard matchers with a full SHA-256 of the host ([a4645ab](https://github.com/NeoTamia/NTAcorn/commit/a4645ab95b0024a793ec7c3b7c4767b6f145f4cc))
* **edge-caddy:** Refuse custom labels that reach past the route ([fe627da](https://github.com/NeoTamia/NTAcorn/commit/fe627dac1a15b07fa314ee26ca9bb40dc2cf644d))
* **edge-caddy:** Validate custom labels with the edge's Caddy first ([c54737c](https://github.com/NeoTamia/NTAcorn/commit/c54737c01fb6163f4780515be5a4d8166051d32b))


### 📚 Documentation

* **edge-caddy:** Document the labels, user label rules, wildcard spike and caddy-edge POC ([291c7a3](https://github.com/NeoTamia/NTAcorn/commit/291c7a3ebdef711121964bd3dec87e5cdc2705d2))
* Record the edge hardening of lot J7 ([c2235ba](https://github.com/NeoTamia/NTAcorn/commit/c2235ba5bb4dc2324d7434d29a63f78c519dc803))


### 🧪 Tests

* **edge-caddy:** Give the Docker edge tests room on a slow runner ([e2436a1](https://github.com/NeoTamia/NTAcorn/commit/e2436a1dfc9ab6dd1e5da707160aa25f83e27c48))
* **edge-caddy:** Run acorn-caddy in front of whoami containers ([43ddaa0](https://github.com/NeoTamia/NTAcorn/commit/43ddaa01ead6e5ce33df39ec09697e31e77e2d77))


### 🔧 Build System

* Prepare the NTAcorn workspaces (socle S0) ([3d01311](https://github.com/NeoTamia/NTAcorn/commit/3d013115b034b0be9b2d42b6613a2be281dfe81f))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @neotamia/ntacorn-contracts bumped to 0.1.0
