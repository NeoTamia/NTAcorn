# Changelog

## 0.1.0 (2026-12-28)


### ✨ Features

* **core:** Add the registry, event bus, deployment pipeline and API skeleton (socle S3) ([245f743](https://github.com/NeoTamia/NTAcorn/commit/245f74325174eb6c4ae5133a2f4c8430eb1eefb3))
* **core:** Add the secrets and seed steps to the pipeline ([eecd9f2](https://github.com/NeoTamia/NTAcorn/commit/eecd9f27fab194ae27312ae1ef06c2578794b078))
* **core:** Build and deploy through the environment's agent ([6f33e7c](https://github.com/NeoTamia/NTAcorn/commit/6f33e7ceb4155b7e0a8d339ce41d25784c541247))
* **core:** Clone linked repositories with a short-lived credential ([865ff12](https://github.com/NeoTamia/NTAcorn/commit/865ff1209fbc719232906cfe90175641320984a0))
* **core:** Give the builtin provider the variables of the deployment ([65f60c8](https://github.com/NeoTamia/NTAcorn/commit/65f60c8cd35c038b6e50df875dc7bd723e82c6cf))


### 🐛 Bug Fixes

* **api:** Report pending changes against what the active deployment ran ([db1f438](https://github.com/NeoTamia/NTAcorn/commit/db1f438b5595549aec02367d512f8ef395650ab9))
* **core:** Fetch the exact commit of a Git trigger's deployment ([4e8ca92](https://github.com/NeoTamia/NTAcorn/commit/4e8ca92e8bb7eb2c807c2ad39cd19a641b5e2465))
* **core:** Give a bound database's URL its value at apply time ([e25eb21](https://github.com/NeoTamia/NTAcorn/commit/e25eb21d86d4da7d32d6d42b59c37ece26699785))
* **core:** Give secret variables their value at apply time ([4f971ef](https://github.com/NeoTamia/NTAcorn/commit/4f971efd19feeaffaa79d9f1b16577b3b8939f99))
* **core:** Refuse a manual deploy of an unapproved fork commit ([579745f](https://github.com/NeoTamia/NTAcorn/commit/579745f6ecdfd115bb903c91c5e3068c7709056b))


### 🔧 Build System

* Prepare the NTAcorn workspaces (socle S0) ([3d01311](https://github.com/NeoTamia/NTAcorn/commit/3d013115b034b0be9b2d42b6613a2be281dfe81f))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @neotamia/ntacorn-contracts bumped to 0.1.0
    * @neotamia/ntacorn-project-config bumped to 0.1.0
