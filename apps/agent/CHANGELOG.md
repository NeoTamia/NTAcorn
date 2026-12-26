# Changelog

## 0.1.0 (2026-12-26)


### ✨ Features

* **agent:** Add the M5 agent routes, answering 501 ([bc1db7b](https://github.com/NeoTamia/NTAcorn/commit/bc1db7bfa935a7671f2dca5b96dc0518c3cb8df8))
* **agent:** Add the node compose file and the agent guide ([0dcbb40](https://github.com/NeoTamia/NTAcorn/commit/0dcbb40bb270090ea5a5e45536e3990ab030af9c))
* **agent:** Install manual certificates in the node's edge ([3b8b92a](https://github.com/NeoTamia/NTAcorn/commit/3b8b92a81c366952ddeb3b35e8eac47e990bca07))
* **agent:** Open interactive terminals in containers ([50bdbc0](https://github.com/NeoTamia/NTAcorn/commit/50bdbc01ea3303073f9669331d418e4e1b8d3e2d))
* **agent:** Read the join token from ACORN_JOIN_TOKEN_FILE first ([0f92c6b](https://github.com/NeoTamia/NTAcorn/commit/0f92c6bb95aff61fda3955b45f8cd57b9f58afbf))
* **agent:** Redact the node logs with lot AA's redactor ([db40206](https://github.com/NeoTamia/NTAcorn/commit/db402068806b0db19c54b7868e9139d79e7e69f3))
* **agent:** Run the backup transfers on the node ([02952af](https://github.com/NeoTamia/NTAcorn/commit/02952af255a2b5a864fb225cccabb363d06a3764))
* **agent:** Scaffold acorn-agent and its v1 routes ([205ee0a](https://github.com/NeoTamia/NTAcorn/commit/205ee0aa64e7c1c485bab486a8b5d53b7c82a036))
* **agent:** Serve the agent protocol over mutual TLS ([957dfa1](https://github.com/NeoTamia/NTAcorn/commit/957dfa1ff16312e5e00cec43aac03e47fbe6940f))
* **agent:** Serve the node's file logs and edge statistics ([45658f2](https://github.com/NeoTamia/NTAcorn/commit/45658f21688951acf3901ee38c85972c9b96a38c))
* **agent:** Write delivered secrets to a per-deployment tmpfs ([d8b91b3](https://github.com/NeoTamia/NTAcorn/commit/d8b91b3b1c86e89d69fee1040a903c1fbd77cbbb))


### ♻️ Code Refactoring

* **agent:** Resolve terminal exits with Promise.withResolvers ([84669f1](https://github.com/NeoTamia/NTAcorn/commit/84669f1d44a8525b0cd04f8c7eaba056d58a6b4f))
* **agent:** Use the mTLS transport of lot L ([9ac84d4](https://github.com/NeoTamia/NTAcorn/commit/9ac84d4ab9b6368ef607f8ceee382cdccc922bcc))


### 🧪 Tests

* **agent:** Drive a whoami on real Docker over mTLS ([fe23b98](https://github.com/NeoTamia/NTAcorn/commit/fe23b9897aa1ee9a0b00665e68b96fb357a19899))


### 🔧 Build System

* Register the M5 workspaces ([3c11065](https://github.com/NeoTamia/NTAcorn/commit/3c11065adb7504326259d83910b1e1c5818b8599))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @neotamia/ntacorn-backup bumped to 0.1.0
    * @neotamia/ntacorn-build-dockerfile bumped to 0.1.0
    * @neotamia/ntacorn-build-image bumped to 0.1.0
    * @neotamia/ntacorn-contracts bumped to 0.1.0
    * @neotamia/ntacorn-edge-caddy bumped to 0.1.0
    * @neotamia/ntacorn-git-cli bumped to 0.1.0
    * @neotamia/ntacorn-logs bumped to 0.1.0
    * @neotamia/ntacorn-runtime-docker bumped to 0.1.0
    * @neotamia/ntacorn-secrets bumped to 0.1.0
    * @neotamia/ntacorn-transport-mtls bumped to 0.1.0
