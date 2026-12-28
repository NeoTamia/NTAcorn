# Changelog

## 0.1.0 (2026-12-28)


### ✨ Features

* **api:** Answer UNAUTHENTICATED from the 401 guard ([cf8c44f](https://github.com/NeoTamia/NTAcorn/commit/cf8c44f3d5086e67f35fcf3999f05d408aa1b48a))
* **api:** Authenticate with Better Auth and API tokens ([e051bc9](https://github.com/NeoTamia/NTAcorn/commit/e051bc94f408d2c526c48a2cdd4cc4dd8025a2f5))
* **api:** Restrict repository links to the project's installations ([d09fe5e](https://github.com/NeoTamia/NTAcorn/commit/d09fe5e6886d34dd18ea08897edd4fdea388e572))
* **cli:** Add acorn backup run, list and restore ([ea14a47](https://github.com/NeoTamia/NTAcorn/commit/ea14a4753196904e05bc2072a8762108b779df03))
* **cli:** Add acorn domain certificate ([b97660c](https://github.com/NeoTamia/NTAcorn/commit/b97660ce9f210ed94803f225c32814abe94fbf86))
* **cli:** Add acorn domain certificates check ([576aeb1](https://github.com/NeoTamia/NTAcorn/commit/576aeb14834e4257466642063cd2067072fbc536))
* **cli:** Add acorn notify channel and rule commands ([89233ff](https://github.com/NeoTamia/NTAcorn/commit/89233ff274f9c2fa99c21f288591d9a76a248b12))
* **cli:** Add project update, resource delete, config and --volume ([7c2635e](https://github.com/NeoTamia/NTAcorn/commit/7c2635e8c7258d73815eafc039213f9812ed17ab))
* **cli:** Add resource restart and resource stop ([db4aa60](https://github.com/NeoTamia/NTAcorn/commit/db4aa60532b8fe59e772842dcdcb15b48a9f4d27))
* **cli:** Add the acorn commands on the API client ([072f405](https://github.com/NeoTamia/NTAcorn/commit/072f405cb784dbce493819e5ad13082df2159ab8))
* **cli:** Add the git, trigger and preview commands of M3 ([37fbd45](https://github.com/NeoTamia/NTAcorn/commit/37fbd45173cf7cab7508b95de61f277ebf7ae04f))
* **cli:** Add the secret provider commands ([91f68f9](https://github.com/NeoTamia/NTAcorn/commit/91f68f940230b2af0031cea6e37c399004769401))
* **cli:** Add the server commands and --server on environments ([3ff5307](https://github.com/NeoTamia/NTAcorn/commit/3ff53073b982d872214af250b27eaee2853ce90d))
* **cli:** Describe the deploying state of a preview ([0eaf00e](https://github.com/NeoTamia/NTAcorn/commit/0eaf00ee0b8d43cc78ac667b4cca356134e829de))
* **cli:** Manage databases, backup settings and the preview seed ([551da75](https://github.com/NeoTamia/NTAcorn/commit/551da75a5cb53ed7a378a467c339f0378ebd7164))
* **cli:** Read the logs of a past revision ([a705a95](https://github.com/NeoTamia/NTAcorn/commit/a705a95c07f03958b4e4ed5dbd9e5207f54eeb46))
* **cli:** Show the source of each deployment in acorn status ([6fe92ee](https://github.com/NeoTamia/NTAcorn/commit/6fe92ee680cbad1b99c2d7dee69fcd1abb208b81))


### 🐛 Bug Fixes

* **api:** Bind a fork preview approval to the reviewed head commit ([5d1ad46](https://github.com/NeoTamia/NTAcorn/commit/5d1ad463824a4ea8697abfb54eb57da3a7ea0ea4))
* **api:** Compare the agent endpoint with the host declared for it ([1081f7d](https://github.com/NeoTamia/NTAcorn/commit/1081f7dd73ca714164e9e398303fb164730717ba))
* **cli:** Keep the plain log body fallback once the route is typed ([3a1cad9](https://github.com/NeoTamia/NTAcorn/commit/3a1cad9b6eaaa72565c53c2687e0e981276c5285))
* **web:** Have the device page ask for the code and name the client ([d95fd7e](https://github.com/NeoTamia/NTAcorn/commit/d95fd7e5d608cd9e40d5a201a7f584274ea6a5f0))


### ♻️ Code Refactoring

* **cli:** Build the git repos rows without spreading in map ([5dc0b65](https://github.com/NeoTamia/NTAcorn/commit/5dc0b650c2314936659f069b3181a957f03b84e8))


### 🧪 Tests

* **cli:** Drop the M3 skeleton case ([314833c](https://github.com/NeoTamia/NTAcorn/commit/314833c61bc5ff2630d509f91635c2d4ac7baa56))
* **cli:** Give the in-memory API the guard services ([58c5b57](https://github.com/NeoTamia/NTAcorn/commit/58c5b57ecde624779c79b7c5f9deb0d77f74437a))
* **cli:** Hoist the Git source helper of the status test ([b9c90a1](https://github.com/NeoTamia/NTAcorn/commit/b9c90a11e5ea1233a5ae20a9bdc31370817397e8))


### 🔧 Build System

* Prepare the NTAcorn workspaces (socle S0) ([3d01311](https://github.com/NeoTamia/NTAcorn/commit/3d013115b034b0be9b2d42b6613a2be281dfe81f))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @neotamia/ntacorn-api-client bumped to 0.1.0
    * @neotamia/ntacorn-contracts bumped to 0.1.0
    * @neotamia/ntacorn-project-config bumped to 0.1.0
