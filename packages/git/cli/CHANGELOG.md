# Changelog

## 0.1.0 (2026-12-28)


### ✨ Features

* **core:** Add the registry, event bus, deployment pipeline and API skeleton (socle S3) ([245f743](https://github.com/NeoTamia/NTAcorn/commit/245f74325174eb6c4ae5133a2f4c8430eb1eefb3))
* **core:** Clone linked repositories with a short-lived credential ([865ff12](https://github.com/NeoTamia/NTAcorn/commit/865ff1209fbc719232906cfe90175641320984a0))
* **git-cli:** Add the git CLI source fetcher ([13f2dee](https://github.com/NeoTamia/NTAcorn/commit/13f2deeefb48ae39a804172cb50701388e4b298e))


### 🐛 Bug Fixes

* **core:** Refuse a manual deploy of an unapproved fork commit ([579745f](https://github.com/NeoTamia/NTAcorn/commit/579745f6ecdfd115bb903c91c5e3068c7709056b))
* **git-cli:** Fetch a pull request head the clone did not bring ([85fd261](https://github.com/NeoTamia/NTAcorn/commit/85fd261d7c6db65f4368136581990fb6240ac2a2))


### ♻️ Code Refactoring

* **process:** Share the command runner of the builders and git ([a84cad7](https://github.com/NeoTamia/NTAcorn/commit/a84cad7137135418b742316974a0880cebab928b))


### 🔧 Build System

* Prepare the NTAcorn workspaces (socle S0) ([3d01311](https://github.com/NeoTamia/NTAcorn/commit/3d013115b034b0be9b2d42b6613a2be281dfe81f))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @neotamia/ntacorn-contracts bumped to 0.1.0
    * @neotamia/ntacorn-process bumped to 0.1.0
