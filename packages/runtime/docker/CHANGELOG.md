# Changelog

## 0.1.0 (2026-12-28)


### ✨ Features

* **core:** Add the registry, event bus, deployment pipeline and API skeleton (socle S3) ([245f743](https://github.com/NeoTamia/NTAcorn/commit/245f74325174eb6c4ae5133a2f4c8430eb1eefb3))
* **runtime-docker:** Add the Engine API client over the Unix socket ([43c44a1](https://github.com/NeoTamia/NTAcorn/commit/43c44a113b827940316158c59d0102eb62bc9c08))
* **runtime-docker:** Emit and deliver the secrets of a deployment ([6b38ca2](https://github.com/NeoTamia/NTAcorn/commit/6b38ca2720d031ff3749cd86c66ac9449e82eb37))
* **runtime-docker:** Emit Compose files from deployment specs (lot A) ([a89ec15](https://github.com/NeoTamia/NTAcorn/commit/a89ec15d58303ea4e89def4119df52a35e0b01df))
* **runtime-docker:** Implement the Docker RuntimeAdapter ([7913183](https://github.com/NeoTamia/NTAcorn/commit/7913183b9303cab1bf7e8f2b00482d59ed3f0ea1))
* **runtime-docker:** Manage labelled networks and the edge attachment ([8acc075](https://github.com/NeoTamia/NTAcorn/commit/8acc07592f957c0ac5b74e36c89e9936ddb88c27))
* **runtime-docker:** Remove nothing when the desired state is partial ([f47dbf1](https://github.com/NeoTamia/NTAcorn/commit/f47dbf10bda2c99c3e492110fe2842d85e4d39bf))
* **runtime-docker:** Scope a runtime to one server ([55dcf4a](https://github.com/NeoTamia/NTAcorn/commit/55dcf4a9e02f45aa8e1c8ae849a6e9149a7acb69))
* **runtime-docker:** Wrap docker compose up and add the health probes ([b4358a8](https://github.com/NeoTamia/NTAcorn/commit/b4358a85ed49607d2e95dfa9306a6c24d22ad712))


### 🐛 Bug Fixes

* **edge-caddy:** Validate custom labels with the edge's Caddy first ([c54737c](https://github.com/NeoTamia/NTAcorn/commit/c54737c01fb6163f4780515be5a4d8166051d32b))
* **runtime-docker:** Apply the Compose file serialized by serializeCompose ([8350470](https://github.com/NeoTamia/NTAcorn/commit/83504708e03ae4ca553c707a7a43a5ee95cdc5d3))
* **runtime-docker:** Escape $ in emitted Compose values ([e4fd93f](https://github.com/NeoTamia/NTAcorn/commit/e4fd93f0a6f087801f99d295f2e9b786fc05d244))
* **runtime-docker:** Keep env-only secrets in the tmpfs for redaction ([22e36b3](https://github.com/NeoTamia/NTAcorn/commit/22e36b39f792b63e5ff0878e4b330ac4dcd9240b))
* **runtime-docker:** Refuse edge labels inherited from an image ([91550eb](https://github.com/NeoTamia/NTAcorn/commit/91550eb3166719d21ed97b7ba041f49fb3740ba2))
* **runtime-docker:** Write the tmpfs only for file secrets ([a64dc33](https://github.com/NeoTamia/NTAcorn/commit/a64dc33110a99df0bfab07f20fcffe04cdb6b8a9))


### ♻️ Code Refactoring

* **runtime-docker:** Share the terminal docker exec client ([de527de](https://github.com/NeoTamia/NTAcorn/commit/de527de559338fb9c071f09cbb9a5e345b4e0bc7))


### 🧪 Tests

* **runtime-docker:** Cover the runtime against a real Docker daemon ([7423586](https://github.com/NeoTamia/NTAcorn/commit/74235866c469351a0c5cc5ab2bfa121ebe227dbf))
* **runtime-docker:** Stop the emitter tests leaking into the golden files ([479266a](https://github.com/NeoTamia/NTAcorn/commit/479266a68d6be1b476a9df3a432855da0c457c8e))


### 🔧 Build System

* Prepare the NTAcorn workspaces (socle S0) ([3d01311](https://github.com/NeoTamia/NTAcorn/commit/3d013115b034b0be9b2d42b6613a2be281dfe81f))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @neotamia/ntacorn-contracts bumped to 0.1.0
