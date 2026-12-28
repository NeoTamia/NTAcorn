# Changelog

## 0.1.0 (2026-12-28)


### ✨ Features

* **transport-mtls:** Add the openssl CA and mutual TLS for Bun ([1825ee9](https://github.com/NeoTamia/NTAcorn/commit/1825ee9560ab4bd63f1c493fa89992c5d4f9c45a))
* **transport-mtls:** Scaffold the CA, join and mTLS helpers ([b2f0db7](https://github.com/NeoTamia/NTAcorn/commit/b2f0db708e49ef321eaee46ac9ce16143abac4bc))


### 🐛 Bug Fixes

* **transport-mtls:** Backdate issued certificates by 5 minutes ([b283e1e](https://github.com/NeoTamia/NTAcorn/commit/b283e1eaf41d3fdad2c2ef328570ce0b5ba060c7))
* **transport-mtls:** Never follow a redirect of an agent ([6ec5c15](https://github.com/NeoTamia/NTAcorn/commit/6ec5c158b02a70aaf8c0a4d1293cbdb31eba5b6b))
* **transport-mtls:** Sign ECDSA P-256 agent keys only ([2d301e1](https://github.com/NeoTamia/NTAcorn/commit/2d301e1414babb24dc172f27b9c0e0184653a220))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @neotamia/ntacorn-contracts bumped to 0.1.0
