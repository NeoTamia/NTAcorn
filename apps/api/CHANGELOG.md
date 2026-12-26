# Changelog

## 0.1.0 (2026-12-26)


### ✨ Features

* **api:** Add the browser terminal behind the terminal capability ([649e9a8](https://github.com/NeoTamia/NTAcorn/commit/649e9a8efbbc7e310c355aab6d2a43b2817b7c6c))
* **api:** Add the M3 route skeleton and the GitHub webhook route ([b205819](https://github.com/NeoTamia/NTAcorn/commit/b20581976a79d751be1e58fffd75a9dd2ae9f4bc))
* **api:** Add the M4 route skeleton and the composed authenticator ([a36d4cd](https://github.com/NeoTamia/NTAcorn/commit/a36d4cd009830e4e825846a23e1be2c1dbaf2b91))
* **api:** Add the M5 routes, answering 501 ([023c17f](https://github.com/NeoTamia/NTAcorn/commit/023c17f84297db0f9e1b38c44ba7fda78380c501))
* **api:** Add the multi-server control plane ([3531e78](https://github.com/NeoTamia/NTAcorn/commit/3531e7823459b24e3c822e15f20e20527f9d1c0e))
* **api:** Answer UNAUTHENTICATED from the 401 guard ([cf8c44f](https://github.com/NeoTamia/NTAcorn/commit/cf8c44f3d5086e67f35fcf3999f05d408aa1b48a))
* **api:** Audit sign-ins and trust only configured proxies ([fc06837](https://github.com/NeoTamia/NTAcorn/commit/fc06837e760a5edcdca98391971f1d1e3e121536))
* **api:** Authenticate with Better Auth and API tokens ([e051bc9](https://github.com/NeoTamia/NTAcorn/commit/e051bc94f408d2c526c48a2cdd4cc4dd8025a2f5))
* **api:** Build on the local agent and add the server route skeleton ([57e314a](https://github.com/NeoTamia/NTAcorn/commit/57e314ab97427e3c880ee58c3fc1b206e830bf04))
* **api:** Clone linked repositories from their GitHub clone_url ([f5fe457](https://github.com/NeoTamia/NTAcorn/commit/f5fe45762e45628dae473f20066b1922339aa99b))
* **api:** Deploy postgres databases and copy them into previews ([67feb10](https://github.com/NeoTamia/NTAcorn/commit/67feb10d9c3de4b56ec1d8e25dc054c88d75d71d))
* **api:** Guard every v1 route with CASL and audit sensitive actions ([f147627](https://github.com/NeoTamia/NTAcorn/commit/f147627bb9f38d550fffa7ffb2ec098cbe7b345f))
* **api:** Guard the terminal session with lot V's rules ([d10cf07](https://github.com/NeoTamia/NTAcorn/commit/d10cf07b397eb700e0f63ac1e853144fd287042c))
* **api:** Implement the Git integration of M3 ([8ece4f4](https://github.com/NeoTamia/NTAcorn/commit/8ece4f484ee84fd54598e028e1ae8f668a241dff))
* **api:** Implement the v1 control plane, the Redis queue and the deployment worker ([e3f771a](https://github.com/NeoTamia/NTAcorn/commit/e3f771aa8cb7f1c79be557876737be50cf041140))
* **api:** Load the targets of resource bindings ([dc6cb9d](https://github.com/NeoTamia/NTAcorn/commit/dc6cb9da89c083ef884ddf6f9c6111bd83a23f13))
* **api:** Log the M3 bus events ([34d7b8a](https://github.com/NeoTamia/NTAcorn/commit/34d7b8a96f5bbd3ec97b13f0618221d3ba242ae2))
* **api:** Manual certificates and daily expiry alerts ([e04e1f2](https://github.com/NeoTamia/NTAcorn/commit/e04e1f224e079c069d94375fed33d1e64511bc98))
* **api:** Notify channels from the bus through a Redis queue ([8e9166d](https://github.com/NeoTamia/NTAcorn/commit/8e9166d96c2f23b16e17c64a92ad71a42f23ca1f))
* **api:** Pass the edge container and a test-only file:// flag to bootstrap ([8d051c3](https://github.com/NeoTamia/NTAcorn/commit/8d051c39d846d2ca2454509ed61953471a0d5d3e))
* **api:** Publish server status changes on the bus ([8d18352](https://github.com/NeoTamia/NTAcorn/commit/8d18352b3ed98bc1d6ce872a91c0ec9c7f7cde91))
* **api:** Read past revisions and collect edge statistics ([ceb9100](https://github.com/NeoTamia/NTAcorn/commit/ceb9100b75748ccfbdecf338d6d797d144f96ea4))
* **api:** Reconcile the runtime at start ([bae47c0](https://github.com/NeoTamia/NTAcorn/commit/bae47c01ad2d746cebdcf4ce8f64a04d7fd07ce3))
* **api:** Record the ref a Git trigger matched ([c33a5e0](https://github.com/NeoTamia/NTAcorn/commit/c33a5e02fc79b883d654aecd55490a592b70aff4))
* **api:** Redact build logs with the frozen secrets ([5e89214](https://github.com/NeoTamia/NTAcorn/commit/5e89214fb19a069887883cc7facda038bc3bc809))
* **api:** Report a preview as deploying until it serves ([bc72041](https://github.com/NeoTamia/NTAcorn/commit/bc72041e6140759997b6ce7ac0ec65e72be711e9))
* **api:** Resolve the URL of a bound database in the builtin provider ([224a63f](https://github.com/NeoTamia/NTAcorn/commit/224a63fc2ac3410e88baf5944ec0677e21f1615e))
* **api:** Run backup transfers in the local agent ([5476222](https://github.com/NeoTamia/NTAcorn/commit/5476222ebe523679be6dad018fcbef1f6a64900b))
* **api:** Run backups, restores, schedules and preview seeds ([2e70c8d](https://github.com/NeoTamia/NTAcorn/commit/2e70c8d10882c5da92a9f07df7e3d330cb9e5915))
* **api:** Spend the join token only once the join succeeds ([2a150a5](https://github.com/NeoTamia/NTAcorn/commit/2a150a5a1dfc8cb35117498316c96813b73c6666))
* **api:** Wire the RemoteAgent and mTLS transport of lot L ([542ff3f](https://github.com/NeoTamia/NTAcorn/commit/542ff3fca39a82c5a80f66f723b2b4cc7644b68b))
* **api:** Wire the secret providers into the pipeline ([3f63fe2](https://github.com/NeoTamia/NTAcorn/commit/3f63fe29d1a0e190caa629fef0a866fc071b2131))
* **api:** Wire the server label and the edge prober of lot K ([6d0a0b6](https://github.com/NeoTamia/NTAcorn/commit/6d0a0b6bb65edf3ad8e61c19f9acab5641584147))
* **core:** Add the registry, event bus, deployment pipeline and API skeleton (socle S3) ([245f743](https://github.com/NeoTamia/NTAcorn/commit/245f74325174eb6c4ae5133a2f4c8430eb1eefb3))


### 🐛 Bug Fixes

* **api:** Answer 202 when detaching a domain ([882dce8](https://github.com/NeoTamia/NTAcorn/commit/882dce887773f0c357b07e677203dd6b38a08c19))
* **api:** Document ACORN_TRUSTED_PROXIES and skip unknown addresses ([c728cc6](https://github.com/NeoTamia/NTAcorn/commit/c728cc643ceec3796d7ffb1e3bb15ed0625f14f5))
* **api:** Keep the active specHash during a recreate deployment ([517026f](https://github.com/NeoTamia/NTAcorn/commit/517026f3d4b3dabddf171e9c874c8e215d501991))
* **api:** Keep the Better Auth origin and CSRF checks on in every environment ([1631ee5](https://github.com/NeoTamia/NTAcorn/commit/1631ee53a0cc5fe472f2ca260ab3bf866955946b))
* **api:** Report pending changes against what the active deployment ran ([db1f438](https://github.com/NeoTamia/NTAcorn/commit/db1f438b5595549aec02367d512f8ef395650ab9))
* **api:** Type problem codes as strings to keep the App declarations serializable ([e9abe42](https://github.com/NeoTamia/NTAcorn/commit/e9abe421726fc48c429fca8731dbbeee6fffb5d8))


### ♻️ Code Refactoring

* **api:** Leave the expiry alerts to the notifications of lot AC ([0efb1c8](https://github.com/NeoTamia/NTAcorn/commit/0efb1c8503b7fd1a3f16d9eadbe674e48668d485))
* **api:** Take the renewal of RemoteAgentConnection from the port ([fb176b9](https://github.com/NeoTamia/NTAcorn/commit/fb176b9a782fb9888f59898165bb0c0ceb3c9231))


### 🧪 Tests

* **api:** Cover the backups, restores, schedules and preview seeds ([ecc2f00](https://github.com/NeoTamia/NTAcorn/commit/ecc2f00dc76a5c5108421b52f29a4ff41b03d2e3))
* **api:** Deliver the database secrets through lot AA ([cb0741b](https://github.com/NeoTamia/NTAcorn/commit/cb0741bbb7845be218af35bbab56fd696a5a8f6f))
* **api:** Expect the profile of returned variables ([eb6e6a9](https://github.com/NeoTamia/NTAcorn/commit/eb6e6a94de377ee6b5bfb967c4c84963a5c6686f))
* **api:** Let the join check end before counting missed heartbeats ([5d14ddb](https://github.com/NeoTamia/NTAcorn/commit/5d14ddbd62c82599e763de965ec7b05127da5bd9))
* **api:** Mask the frozen secrets of a served build log ([116c0a3](https://github.com/NeoTamia/NTAcorn/commit/116c0a38f7ac9745590d39961aa1fa9f1a3a4a00))
* **api:** Remove the runtime state of the secrets test ([16f37dc](https://github.com/NeoTamia/NTAcorn/commit/16f37dc97e9ee842b5817263fede403b66eed089))
* **api:** Start a postgres database and its bound app on Docker ([3256916](https://github.com/NeoTamia/NTAcorn/commit/3256916698707daa9ade9cdc4a874def33925cad))
* **api:** Use a permanent environment in the terminal test ([1ed6b6b](https://github.com/NeoTamia/NTAcorn/commit/1ed6b6b89814fbc69f5daf63ea7c3c65db3fe1d6))
* **api:** Wait for the preview's GitHub status before reading it ([9a7050b](https://github.com/NeoTamia/NTAcorn/commit/9a7050b4ee05f6d02621840c19f339a0e340b3e4))
* **api:** Wait for the running resource after an activation ([9814c61](https://github.com/NeoTamia/NTAcorn/commit/9814c61fa1c60e8c9d7314159f85a5cf6c049728))
* **api:** Wait for verifying in the NTA-85 deployment test ([3c7de3b](https://github.com/NeoTamia/NTAcorn/commit/3c7de3b5ff5a06e15cb324da535b3b57ace56c0b))


### 🔧 Build System

* **deps:** Reference the M4 packages from their workspaces ([22f4572](https://github.com/NeoTamia/NTAcorn/commit/22f45728c10f2725f747d7a87dc00d663aec4526))
* Prepare the NTAcorn workspaces (socle S0) ([3d01311](https://github.com/NeoTamia/NTAcorn/commit/3d013115b034b0be9b2d42b6613a2be281dfe81f))
* Register the M5 workspaces ([3c11065](https://github.com/NeoTamia/NTAcorn/commit/3c11065adb7504326259d83910b1e1c5818b8599))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @neotamia/ntacorn-agent-client bumped to 0.1.0
    * @neotamia/ntacorn-backup bumped to 0.1.0
    * @neotamia/ntacorn-build-dockerfile bumped to 0.1.0
    * @neotamia/ntacorn-build-image bumped to 0.1.0
    * @neotamia/ntacorn-contracts bumped to 0.1.0
    * @neotamia/ntacorn-core bumped to 0.1.0
    * @neotamia/ntacorn-database bumped to 0.1.0
    * @neotamia/ntacorn-edge-caddy bumped to 0.1.0
    * @neotamia/ntacorn-git-cli bumped to 0.1.0
    * @neotamia/ntacorn-git-github bumped to 0.1.0
    * @neotamia/ntacorn-logs bumped to 0.1.0
    * @neotamia/ntacorn-notify bumped to 0.1.0
    * @neotamia/ntacorn-permissions bumped to 0.1.0
    * @neotamia/ntacorn-project-config bumped to 0.1.0
    * @neotamia/ntacorn-runtime-docker bumped to 0.1.0
    * @neotamia/ntacorn-secrets bumped to 0.1.0
    * @neotamia/ntacorn-transport-mtls bumped to 0.1.0
