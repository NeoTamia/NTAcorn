# Changelog

## 0.1.0 (2026-12-26)


### ✨ Features

* **agent-client:** Add RemoteAgent.openTerminal ([a0139fc](https://github.com/NeoTamia/NTAcorn/commit/a0139fc5c5827243e215ec67b2a2f9c63c7db338))
* **agent-client:** Implement RemoteAgent over Eden Treaty and mTLS ([4fb64ed](https://github.com/NeoTamia/NTAcorn/commit/4fb64ed2b5d9f5522c9dc4741fb97c1dcfa96ee4))
* **agent-client:** Read deployment logs and edge statistics ([ddbd848](https://github.com/NeoTamia/NTAcorn/commit/ddbd848f62064fe70f061d2d2423264716595b10))
* **agent-client:** Scaffold the RemoteAgent on the agent's app type ([f5dc3c8](https://github.com/NeoTamia/NTAcorn/commit/f5dc3c8aa3e62c6d561afa976420338655c72947))
* **agent-client:** Send manual certificates to the agent ([fc9b581](https://github.com/NeoTamia/NTAcorn/commit/fc9b58100ced59ae76ecede335fe178af2adbaee))
* **agent-client:** Send the frozen secrets in the deploy operation ([57d50cd](https://github.com/NeoTamia/NTAcorn/commit/57d50cd0a1673d4853cbdc44d112b7d44febba48))
* **agent-client:** Start the backup operation of a remote agent ([d3afa27](https://github.com/NeoTamia/NTAcorn/commit/d3afa273925729d0439a0cc56559dfc0e93e939c))


### ♻️ Code Refactoring

* **agent:** Resolve terminal exits with Promise.withResolvers ([84669f1](https://github.com/NeoTamia/NTAcorn/commit/84669f1d44a8525b0cd04f8c7eaba056d58a6b4f))


### 🧪 Tests

* **agent-client:** Check the secrets sent with a deploy operation ([3cb1d3e](https://github.com/NeoTamia/NTAcorn/commit/3cb1d3e911d475c3422829a95cb03042cc399852))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @neotamia/ntacorn-contracts bumped to 0.1.0
  * devDependencies
    * @neotamia/ntacorn-agent bumped to 0.1.0
    * @neotamia/ntacorn-transport-mtls bumped to 0.1.0
