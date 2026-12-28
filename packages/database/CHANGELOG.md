# Changelog

## 0.1.0 (2026-12-28)


### ✨ Features

* **api:** Restrict repository links to the project's installations ([d09fe5e](https://github.com/NeoTamia/NTAcorn/commit/d09fe5e6886d34dd18ea08897edd4fdea388e572))
* **api:** Run backups, restores, schedules and preview seeds ([2e70c8d](https://github.com/NeoTamia/NTAcorn/commit/2e70c8d10882c5da92a9f07df7e3d330cb9e5915))
* **api:** Spend the join token only once the join succeeds ([2a150a5](https://github.com/NeoTamia/NTAcorn/commit/2a150a5a1dfc8cb35117498316c96813b73c6666))
* **database:** Accept installations on enterprise accounts ([9697fae](https://github.com/NeoTamia/NTAcorn/commit/9697faece876895e527294953d4b90a79e93fcc2))
* **database:** Add organizations, roles, API tokens and the auth tables ([26a8810](https://github.com/NeoTamia/NTAcorn/commit/26a88103c65cb7011b5b65a31b66433da547c61f))
* **database:** Add projects.tags and API tokens by id ([e36d8f0](https://github.com/NeoTamia/NTAcorn/commit/e36d8f0a3fa0e35b4992222d768bf9e1ae714594))
* **database:** Add servers, join tokens and environment servers ([5d03841](https://github.com/NeoTamia/NTAcorn/commit/5d03841efa7564d127001c01a286a29ee621d887))
* **database:** Add the Git tables, variable profiles and webhook deliveries ([b786cb2](https://github.com/NeoTamia/NTAcorn/commit/b786cb2e4ca5fb3a6567e2130118e7f641a0fabc))
* **database:** Add the initial NTAcorn schema and the deployment store (socle S2) ([a0be4dc](https://github.com/NeoTamia/NTAcorn/commit/a0be4dc07d1fd3284ab2cb4d224bcdca8b60b49d))
* **database:** Add the M5 production schema ([91c2861](https://github.com/NeoTamia/NTAcorn/commit/91c286117c4ed2782b6ce7f7d1cd46176398a785))
* **database:** Add the seed state of preview environments ([c1269c7](https://github.com/NeoTamia/NTAcorn/commit/c1269c746c2d9798f5be8c269c34594d71724695))
* **database:** Implement the API repositories and encrypt secret variables ([4bdab51](https://github.com/NeoTamia/NTAcorn/commit/4bdab519f8fa2be51c75f8d375f045fe8aaab255))
* **database:** Implement the audit event repository ([46fdd71](https://github.com/NeoTamia/NTAcorn/commit/46fdd7182e92ac5a7216ae27d5e71c9b04eba307))
* **database:** Implement the auth repositories ([f92bad9](https://github.com/NeoTamia/NTAcorn/commit/f92bad9af240ac3442b86a94a19696126b256444))
* **database:** Implement the backup and seed repositories ([ccdf8e9](https://github.com/NeoTamia/NTAcorn/commit/ccdf8e966424038bf2faa48f126074e3de88e22e))
* **database:** Implement the Git repositories of M3 ([4ccf4cd](https://github.com/NeoTamia/NTAcorn/commit/4ccf4cdc161a965e3f632736a4d52e7ffd51af5f))
* **database:** Implement the secret provider repository ([226a93e](https://github.com/NeoTamia/NTAcorn/commit/226a93ea0b5ad824a0ee7c9fe38b353c2c5b8334))
* **database:** Implement the server repositories of M2 ([0745aed](https://github.com/NeoTamia/NTAcorn/commit/0745aed45a4943b4b67af0f7213469d833690868))
* **database:** Read the desired runtime state of the instance ([27ab856](https://github.com/NeoTamia/NTAcorn/commit/27ab8567b6c98252831f0f14a3e7b22dbd43d34e))
* **database:** Store manual certificates and their expiry alerts ([06c0348](https://github.com/NeoTamia/NTAcorn/commit/06c0348286c41fbc48655e2965f1787b75c5c94b))
* **database:** Store notification channels and rules ([1db3cb3](https://github.com/NeoTamia/NTAcorn/commit/1db3cb3e4337841d8654f6014aab739a76449799))
* **database:** Store the hourly edge statistics ([5acbd64](https://github.com/NeoTamia/NTAcorn/commit/5acbd64f32b675692061351188ac12040e38280f))


### 🐛 Bug Fixes

* **api:** Compare the agent endpoint with the host declared for it ([1081f7d](https://github.com/NeoTamia/NTAcorn/commit/1081f7dd73ca714164e9e398303fb164730717ba))
* **api:** Deduplicate GitHub webhooks on a SHA-256 of their body ([69aa429](https://github.com/NeoTamia/NTAcorn/commit/69aa4291195d35a4b593e7af391a0cf900ef5df6))
* **api:** Keep the active specHash during a recreate deployment ([517026f](https://github.com/NeoTamia/NTAcorn/commit/517026f3d4b3dabddf171e9c874c8e215d501991))
* **core:** Refuse a manual deploy of an unapproved fork commit ([579745f](https://github.com/NeoTamia/NTAcorn/commit/579745f6ecdfd115bb903c91c5e3068c7709056b))
* **database:** Map ON DELETE RESTRICT violations to their codes ([5cf818a](https://github.com/NeoTamia/NTAcorn/commit/5cf818af94d6104263fea6c1ea888cfbe58168f7))
* **web:** Have the device page ask for the code and name the client ([d95fd7e](https://github.com/NeoTamia/NTAcorn/commit/d95fd7e5d608cd9e40d5a201a7f584274ea6a5f0))


### ♻️ Code Refactoring

* **api:** Leave the expiry alerts to the notifications of lot AC ([0efb1c8](https://github.com/NeoTamia/NTAcorn/commit/0efb1c8503b7fd1a3f16d9eadbe674e48668d485))
* **database:** Split the M5 repositories per lot ([624ca86](https://github.com/NeoTamia/NTAcorn/commit/624ca8619380314048ec1c1fa50a955f81e0ad87))


### 🔧 Build System

* Prepare the NTAcorn workspaces (socle S0) ([3d01311](https://github.com/NeoTamia/NTAcorn/commit/3d013115b034b0be9b2d42b6613a2be281dfe81f))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @neotamia/ntacorn-contracts bumped to 0.1.0
