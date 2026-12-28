:robot: I have created a release *beep* *boop*
---


<details><summary>agent: 0.1.0</summary>

## 0.1.0 (2026-12-28)


### ( Features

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
* **deploy:** Read Docker through a read-only proxy in acorn-caddy ([536a717](https://github.com/NeoTamia/NTAcorn/commit/536a717ba4a689038bf14df298cc71209208b908))


### = Bug Fixes

* **agent:** Check the instance CA fingerprint before the first join ([e40b799](https://github.com/NeoTamia/NTAcorn/commit/e40b799ed960ec4c2db160fbfd4aaa3dea363fda))
* **agent:** Require https for the first join outside loopback ([60fa200](https://github.com/NeoTamia/NTAcorn/commit/60fa200862b0a4139f6b1362927d47991658ea71))
* **edge-caddy:** Look only at managed tls labels in servedBy ([3eed1ff](https://github.com/NeoTamia/NTAcorn/commit/3eed1ff7adfaa25979d8b109bb48b32f28624ef9))
* **edge-caddy:** Validate custom labels with the edge's Caddy first ([c54737c](https://github.com/NeoTamia/NTAcorn/commit/c54737c01fb6163f4780515be5a4d8166051d32b))


### { Code Refactoring

* **agent:** Resolve terminal exits with Promise.withResolvers ([84669f1](https://github.com/NeoTamia/NTAcorn/commit/84669f1d44a8525b0cd04f8c7eaba056d58a6b4f))
* **agent:** Use the mTLS transport of lot L ([9ac84d4](https://github.com/NeoTamia/NTAcorn/commit/9ac84d4ab9b6368ef607f8ceee382cdccc922bcc))
* **runtime-docker:** Share the terminal docker exec client ([de527de](https://github.com/NeoTamia/NTAcorn/commit/de527de559338fb9c071f09cbb9a5e345b4e0bc7))


### >ê Tests

* **agent:** Drive a whoami on real Docker over mTLS ([fe23b98](https://github.com/NeoTamia/NTAcorn/commit/fe23b9897aa1ee9a0b00665e68b96fb357a19899))
* **agent:** Read the agent version from its package in the join tests ([06802c3](https://github.com/NeoTamia/NTAcorn/commit/06802c386edca56489705c34b44ff6e8f05612a5))


### =' Build System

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
</details>

<details><summary>agent-client: 0.1.0</summary>

## 0.1.0 (2026-12-28)


### ( Features

* **agent-client:** Add RemoteAgent.openTerminal ([a0139fc](https://github.com/NeoTamia/NTAcorn/commit/a0139fc5c5827243e215ec67b2a2f9c63c7db338))
* **agent-client:** Implement RemoteAgent over Eden Treaty and mTLS ([4fb64ed](https://github.com/NeoTamia/NTAcorn/commit/4fb64ed2b5d9f5522c9dc4741fb97c1dcfa96ee4))
* **agent-client:** Read deployment logs and edge statistics ([ddbd848](https://github.com/NeoTamia/NTAcorn/commit/ddbd848f62064fe70f061d2d2423264716595b10))
* **agent-client:** Scaffold the RemoteAgent on the agent's app type ([f5dc3c8](https://github.com/NeoTamia/NTAcorn/commit/f5dc3c8aa3e62c6d561afa976420338655c72947))
* **agent-client:** Send manual certificates to the agent ([fc9b581](https://github.com/NeoTamia/NTAcorn/commit/fc9b58100ced59ae76ecede335fe178af2adbaee))
* **agent-client:** Send the frozen secrets in the deploy operation ([57d50cd](https://github.com/NeoTamia/NTAcorn/commit/57d50cd0a1673d4853cbdc44d112b7d44febba48))
* **agent-client:** Start the backup operation of a remote agent ([d3afa27](https://github.com/NeoTamia/NTAcorn/commit/d3afa273925729d0439a0cc56559dfc0e93e939c))


### { Code Refactoring

* **agent:** Resolve terminal exits with Promise.withResolvers ([84669f1](https://github.com/NeoTamia/NTAcorn/commit/84669f1d44a8525b0cd04f8c7eaba056d58a6b4f))


### >ê Tests

* **agent-client:** Check the secrets sent with a deploy operation ([3cb1d3e](https://github.com/NeoTamia/NTAcorn/commit/3cb1d3e911d475c3422829a95cb03042cc399852))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @neotamia/ntacorn-contracts bumped to 0.1.0
  * devDependencies
    * @neotamia/ntacorn-agent bumped to 0.1.0
    * @neotamia/ntacorn-transport-mtls bumped to 0.1.0
</details>

<details><summary>api: 0.1.0</summary>

## 0.1.0 (2026-12-28)


### ( Features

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
* **api:** Restrict repository links to the project's installations ([d09fe5e](https://github.com/NeoTamia/NTAcorn/commit/d09fe5e6886d34dd18ea08897edd4fdea388e572))
* **api:** Run backup transfers in the local agent ([5476222](https://github.com/NeoTamia/NTAcorn/commit/5476222ebe523679be6dad018fcbef1f6a64900b))
* **api:** Run backups, restores, schedules and preview seeds ([2e70c8d](https://github.com/NeoTamia/NTAcorn/commit/2e70c8d10882c5da92a9f07df7e3d330cb9e5915))
* **api:** Run the certificate expiry job on demand ([c6d0c02](https://github.com/NeoTamia/NTAcorn/commit/c6d0c0298286af61944d18daa619533be0ce723c))
* **api:** Spend the join token only once the join succeeds ([2a150a5](https://github.com/NeoTamia/NTAcorn/commit/2a150a5a1dfc8cb35117498316c96813b73c6666))
* **api:** Wire the RemoteAgent and mTLS transport of lot L ([542ff3f](https://github.com/NeoTamia/NTAcorn/commit/542ff3fca39a82c5a80f66f723b2b4cc7644b68b))
* **api:** Wire the secret providers into the pipeline ([3f63fe2](https://github.com/NeoTamia/NTAcorn/commit/3f63fe29d1a0e190caa629fef0a866fc071b2131))
* **api:** Wire the server label and the edge prober of lot K ([6d0a0b6](https://github.com/NeoTamia/NTAcorn/commit/6d0a0b6bb65edf3ad8e61c19f9acab5641584147))
* **core:** Add the registry, event bus, deployment pipeline and API skeleton (socle S3) ([245f743](https://github.com/NeoTamia/NTAcorn/commit/245f74325174eb6c4ae5133a2f4c8430eb1eefb3))


### = Bug Fixes

* **agent:** Check the instance CA fingerprint before the first join ([e40b799](https://github.com/NeoTamia/NTAcorn/commit/e40b799ed960ec4c2db160fbfd4aaa3dea363fda))
* **api:** Answer 202 when detaching a domain ([882dce8](https://github.com/NeoTamia/NTAcorn/commit/882dce887773f0c357b07e677203dd6b38a08c19))
* **api:** Ask the second factor after a provider sign-in ([0573197](https://github.com/NeoTamia/NTAcorn/commit/05731973419e625a05fd8dfe94d13fc7b74be1a9))
* **api:** Authorize restores on the projects of the run and target ([ebd2360](https://github.com/NeoTamia/NTAcorn/commit/ebd236011198025c3725a669054fdba50e67e96e))
* **api:** Bind a fork preview approval to the reviewed head commit ([5d1ad46](https://github.com/NeoTamia/NTAcorn/commit/5d1ad463824a4ea8697abfb54eb57da3a7ea0ea4))
* **api:** Compare the agent endpoint with the host declared for it ([1081f7d](https://github.com/NeoTamia/NTAcorn/commit/1081f7dd73ca714164e9e398303fb164730717ba))
* **api:** Deduplicate GitHub webhooks on a SHA-256 of their body ([69aa429](https://github.com/NeoTamia/NTAcorn/commit/69aa4291195d35a4b593e7af391a0cf900ef5df6))
* **api:** Document ACORN_TRUSTED_PROXIES and skip unknown addresses ([c728cc6](https://github.com/NeoTamia/NTAcorn/commit/c728cc643ceec3796d7ffb1e3bb15ed0625f14f5))
* **api:** Keep narrowed API tokens off mutating signed-in routes ([b2220c1](https://github.com/NeoTamia/NTAcorn/commit/b2220c191057633b4b3e5897b7695c7aa1288805))
* **api:** Keep secret providers inside their organization ([fed6dee](https://github.com/NeoTamia/NTAcorn/commit/fed6deef82cc86996760584297fd991adf255b3a))
* **api:** Keep the active specHash during a recreate deployment ([517026f](https://github.com/NeoTamia/NTAcorn/commit/517026f3d4b3dabddf171e9c874c8e215d501991))
* **api:** Keep the Better Auth origin and CSRF checks on in every environment ([1631ee5](https://github.com/NeoTamia/NTAcorn/commit/1631ee53a0cc5fe472f2ca260ab3bf866955946b))
* **api:** Keep the edge port in the URLs sent to GitHub ([b96e1f9](https://github.com/NeoTamia/NTAcorn/commit/b96e1f9fcb216b02092302b6d723636840629a25))
* **api:** Keep the repository link of a resource out of its spec ([b9f7a17](https://github.com/NeoTamia/NTAcorn/commit/b9f7a174a397b16448c565f8bc95f3d04395178c))
* **api:** Let only an owner demote or remove an owner ([372ad16](https://github.com/NeoTamia/NTAcorn/commit/372ad16e4c8516ef52e85a09029db0456bd89d87))
* **api:** Never replace a configured GitHub App through the manifest ([e7955b2](https://github.com/NeoTamia/NTAcorn/commit/e7955b2c9c640e9be8a2d81e36c44b966e20349e))
* **api:** Pin the renewed agent certificate the CA signed ([286d410](https://github.com/NeoTamia/NTAcorn/commit/286d410ff888022f97cfdc9090a66c3f24a29ead))
* **api:** Prune the control plane's build logs ([f55f22f](https://github.com/NeoTamia/NTAcorn/commit/f55f22f33bda5bebae293d5f9cdc18db81a3f448))
* **api:** Read paas.yaml only from inside the checkout ([77eaf2c](https://github.com/NeoTamia/NTAcorn/commit/77eaf2ce7c5fa76804fe0b3c1751334938f2d8d4))
* **api:** Refuse custom domains on the instance's own hosts ([1c0e7f7](https://github.com/NeoTamia/NTAcorn/commit/1c0e7f76644d27f14cdc28b8bbd9ad525b1a3607))
* **api:** Report pending changes against what the active deployment ran ([db1f438](https://github.com/NeoTamia/NTAcorn/commit/db1f438b5595549aec02367d512f8ef395650ab9))
* **api:** Require the admin second factor for API tokens too ([7a3948a](https://github.com/NeoTamia/NTAcorn/commit/7a3948a526d4067355e5dc2db1e994e0be59aea0))
* **api:** Require the passkey of passkey-only admins at sign-in ([12c17d1](https://github.com/NeoTamia/NTAcorn/commit/12c17d1ec60f1824048c2282f88ba7f61e4bac87))
* **api:** Resume the certificate probes after a restart ([531f27a](https://github.com/NeoTamia/NTAcorn/commit/531f27a1807d9176e93579a2d9cb3a3f4176c1e6))
* **api:** Seed previews only from the project's own backups ([4199a95](https://github.com/NeoTamia/NTAcorn/commit/4199a95e608624a0466ac5c8594c3f31e2288983))
* **api:** Show secret provider endpoints and bindings to owners only ([0c452ef](https://github.com/NeoTamia/NTAcorn/commit/0c452ef4face1d9796b0305bd46a9fde729c4e69))
* **api:** Type problem codes as strings to keep the App declarations serializable ([e9abe42](https://github.com/NeoTamia/NTAcorn/commit/e9abe421726fc48c429fca8731dbbeee6fffb5d8))
* **core:** Refuse a manual deploy of an unapproved fork commit ([579745f](https://github.com/NeoTamia/NTAcorn/commit/579745f6ecdfd115bb903c91c5e3068c7709056b))
* **edge-caddy:** Validate custom labels with the edge's Caddy first ([c54737c](https://github.com/NeoTamia/NTAcorn/commit/c54737c01fb6163f4780515be5a4d8166051d32b))
* **transport-mtls:** Sign ECDSA P-256 agent keys only ([2d301e1](https://github.com/NeoTamia/NTAcorn/commit/2d301e1414babb24dc172f27b9c0e0184653a220))
* **web:** Have the device page ask for the code and name the client ([d95fd7e](https://github.com/NeoTamia/NTAcorn/commit/d95fd7e5d608cd9e40d5a201a7f584274ea6a5f0))


### { Code Refactoring

* **api:** Leave the expiry alerts to the notifications of lot AC ([0efb1c8](https://github.com/NeoTamia/NTAcorn/commit/0efb1c8503b7fd1a3f16d9eadbe674e48668d485))
* **api:** Take the renewal of RemoteAgentConnection from the port ([fb176b9](https://github.com/NeoTamia/NTAcorn/commit/fb176b9a782fb9888f59898165bb0c0ceb3c9231))
* **runtime-docker:** Share the terminal docker exec client ([de527de](https://github.com/NeoTamia/NTAcorn/commit/de527de559338fb9c071f09cbb9a5e345b4e0bc7))


### >ê Tests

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


### =' Build System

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
</details>

<details><summary>api-client: 0.1.0</summary>

## 0.1.0 (2026-12-28)


### ( Features

* **core:** Add the registry, event bus, deployment pipeline and API skeleton (socle S3) ([245f743](https://github.com/NeoTamia/NTAcorn/commit/245f74325174eb6c4ae5133a2f4c8430eb1eefb3))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @neotamia/ntacorn-contracts bumped to 0.1.0
  * devDependencies
    * @neotamia/ntacorn-api bumped to 0.1.0
</details>

<details><summary>backup: 0.1.0</summary>

## 0.1.0 (2026-12-28)


### ( Features

* **backup:** Add the backups workspace ([680e193](https://github.com/NeoTamia/NTAcorn/commit/680e1930c8883a905e1da634a159164faa972e95))
* **backup:** Implement the sources, destinations, encryption and seeder ([88d2355](https://github.com/NeoTamia/NTAcorn/commit/88d2355ae90e8c82f59ac1c178199963fc9dabd6))


### >ê Tests

* **backup:** Stop checking a 1-byte plaintext against random ciphertext ([a1eb55a](https://github.com/NeoTamia/NTAcorn/commit/a1eb55a4f6a325b03a1638df4d2ffcc65da327c9))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @neotamia/ntacorn-contracts bumped to 0.1.0
</details>

<details><summary>build-dockerfile: 0.1.0</summary>

## 0.1.0 (2026-12-28)


### ( Features

* **build-dockerfile:** Add the BuildKit dockerfile builder ([6af35a8](https://github.com/NeoTamia/NTAcorn/commit/6af35a85c2acdecbd7cd4cf304df5c56669d80f7))
* **core:** Add the registry, event bus, deployment pipeline and API skeleton (socle S3) ([245f743](https://github.com/NeoTamia/NTAcorn/commit/245f74325174eb6c4ae5133a2f4c8430eb1eefb3))


### { Code Refactoring

* **process:** Share the command runner of the builders and git ([a84cad7](https://github.com/NeoTamia/NTAcorn/commit/a84cad7137135418b742316974a0880cebab928b))


### =' Build System

* Prepare the NTAcorn workspaces (socle S0) ([3d01311](https://github.com/NeoTamia/NTAcorn/commit/3d013115b034b0be9b2d42b6613a2be281dfe81f))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @neotamia/ntacorn-contracts bumped to 0.1.0
    * @neotamia/ntacorn-process bumped to 0.1.0
</details>

<details><summary>build-image: 0.1.0</summary>

## 0.1.0 (2026-12-28)


### ( Features

* **build-image:** Add the image builder ([1eb04ca](https://github.com/NeoTamia/NTAcorn/commit/1eb04ca51ba87206bd5dd046f6bd7bd31926d978))
* **core:** Add the registry, event bus, deployment pipeline and API skeleton (socle S3) ([245f743](https://github.com/NeoTamia/NTAcorn/commit/245f74325174eb6c4ae5133a2f4c8430eb1eefb3))


### { Code Refactoring

* **process:** Share the command runner of the builders and git ([a84cad7](https://github.com/NeoTamia/NTAcorn/commit/a84cad7137135418b742316974a0880cebab928b))


### =' Build System

* Prepare the NTAcorn workspaces (socle S0) ([3d01311](https://github.com/NeoTamia/NTAcorn/commit/3d013115b034b0be9b2d42b6613a2be281dfe81f))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @neotamia/ntacorn-contracts bumped to 0.1.0
    * @neotamia/ntacorn-process bumped to 0.1.0
</details>

<details><summary>cli: 0.1.0</summary>

## 0.1.0 (2026-12-28)


### ( Features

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


### = Bug Fixes

* **api:** Bind a fork preview approval to the reviewed head commit ([5d1ad46](https://github.com/NeoTamia/NTAcorn/commit/5d1ad463824a4ea8697abfb54eb57da3a7ea0ea4))
* **api:** Compare the agent endpoint with the host declared for it ([1081f7d](https://github.com/NeoTamia/NTAcorn/commit/1081f7dd73ca714164e9e398303fb164730717ba))
* **cli:** Keep the plain log body fallback once the route is typed ([3a1cad9](https://github.com/NeoTamia/NTAcorn/commit/3a1cad9b6eaaa72565c53c2687e0e981276c5285))
* **web:** Have the device page ask for the code and name the client ([d95fd7e](https://github.com/NeoTamia/NTAcorn/commit/d95fd7e5d608cd9e40d5a201a7f584274ea6a5f0))


### { Code Refactoring

* **cli:** Build the git repos rows without spreading in map ([5dc0b65](https://github.com/NeoTamia/NTAcorn/commit/5dc0b650c2314936659f069b3181a957f03b84e8))


### >ê Tests

* **cli:** Drop the M3 skeleton case ([314833c](https://github.com/NeoTamia/NTAcorn/commit/314833c61bc5ff2630d509f91635c2d4ac7baa56))
* **cli:** Give the in-memory API the guard services ([58c5b57](https://github.com/NeoTamia/NTAcorn/commit/58c5b57ecde624779c79b7c5f9deb0d77f74437a))
* **cli:** Hoist the Git source helper of the status test ([b9c90a1](https://github.com/NeoTamia/NTAcorn/commit/b9c90a11e5ea1233a5ae20a9bdc31370817397e8))


### =' Build System

* Prepare the NTAcorn workspaces (socle S0) ([3d01311](https://github.com/NeoTamia/NTAcorn/commit/3d013115b034b0be9b2d42b6613a2be281dfe81f))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @neotamia/ntacorn-api-client bumped to 0.1.0
    * @neotamia/ntacorn-contracts bumped to 0.1.0
    * @neotamia/ntacorn-project-config bumped to 0.1.0
</details>

<details><summary>contracts: 0.1.0</summary>

## 0.1.0 (2026-12-28)


### ( Features

* **api:** Restrict repository links to the project's installations ([d09fe5e](https://github.com/NeoTamia/NTAcorn/commit/d09fe5e6886d34dd18ea08897edd4fdea388e572))
* **contracts:** Accept enterprise installations and a provider outage code ([ceef21e](https://github.com/NeoTamia/NTAcorn/commit/ceef21ede432a378466df2b869718d839e092f43))
* **contracts:** Add audit date filters and manage on ApiToken ([68698ad](https://github.com/NeoTamia/NTAcorn/commit/68698adf68f49049c0bfb147b729449470f00de5))
* **contracts:** Add servers, the agent protocol and the M2 ports ([67ed940](https://github.com/NeoTamia/NTAcorn/commit/67ed940312c0f9bfc3bd041937f54a7e5c590f3f))
* **contracts:** Add tail to the deployment logs query ([9c6fb16](https://github.com/NeoTamia/NTAcorn/commit/9c6fb16a53405f5c47fba15e8c595d84f4d1b478))
* **contracts:** Add the backup transfer of the agent and pin postgres ([ce853d8](https://github.com/NeoTamia/NTAcorn/commit/ce853d89a89e8d8e7664a603a310c69edc6ff059))
* **contracts:** Add the delivery port of M5-A secrets ([46c5c08](https://github.com/NeoTamia/NTAcorn/commit/46c5c080bdc142005a80f45f364e436fa19be86f))
* **contracts:** Add the deploying state of a preview ([08a17ea](https://github.com/NeoTamia/NTAcorn/commit/08a17eaf4d7b58bc248baed5c924d8ae6f7a0d14))
* **contracts:** Add the Git integration and preview contracts of M3 ([470927a](https://github.com/NeoTamia/NTAcorn/commit/470927a5905e942a6e96a3f897de09ba1a58afab))
* **contracts:** Add the M4 authentication and authorization contracts ([6e677c0](https://github.com/NeoTamia/NTAcorn/commit/6e677c03078bb6847780751e6cb08dba6ce60c6d))
* **contracts:** Add the M5 production contracts ([b88e789](https://github.com/NeoTamia/NTAcorn/commit/b88e789f24f135e370a9fb44515d9a153e712097))
* **contracts:** Add the NTAcorn domain, deployment, edge and paas.yaml contracts (socle S1) ([d405c9b](https://github.com/NeoTamia/NTAcorn/commit/d405c9b8e1c165d095e2f25e8e090243764f9671))
* **contracts:** Add the optional certificate renewal to AgentClient ([86ad528](https://github.com/NeoTamia/NTAcorn/commit/86ad5287f67d5d19cf2b2f3003d296703eee4420))
* **contracts:** Add the project tags ([94be46a](https://github.com/NeoTamia/NTAcorn/commit/94be46a2d21898a61f22a98c4742f7b059ebd727))
* **contracts:** Add the RATE_LIMITED code ([24d2484](https://github.com/NeoTamia/NTAcorn/commit/24d248466e85548a1ac8491a2cdbae7a75f974ab))
* **contracts:** Add the terminal session and frames ([716c7c9](https://github.com/NeoTamia/NTAcorn/commit/716c7c9161aff62b6d79f79e314125058f071919))
* **contracts:** Allow only safe directives in custom edge labels ([2715141](https://github.com/NeoTamia/NTAcorn/commit/27151413ff0575b2ec4661668abcf1166f5adfa1))
* **contracts:** Carry linked resources to the configuration engine ([2d250b1](https://github.com/NeoTamia/NTAcorn/commit/2d250b12b3bfa7cd0ba87778dd2d97bb1927fe60))
* **contracts:** Carry the URL of a bound postgres database ([c5ae5a5](https://github.com/NeoTamia/NTAcorn/commit/c5ae5a5e61923d71ff65c1f8aaaf0fc861654aa3))
* **contracts:** Describe the on-demand certificate expiry check ([83bb181](https://github.com/NeoTamia/NTAcorn/commit/83bb181b9e62ebf333304ffddb566e07912f2fec))
* **contracts:** Expose the manual certificate of a domain ([fe29a31](https://github.com/NeoTamia/NTAcorn/commit/fe29a31e755baf3de68de9e49c4807d458b4ea7b))
* **contracts:** Give projects their organization ([b04e49f](https://github.com/NeoTamia/NTAcorn/commit/b04e49f1fc4bfeeb610e7a182888f71b98d71d9b))
* **contracts:** Let a secret variable keep its stored value when sent without one ([adc0e09](https://github.com/NeoTamia/NTAcorn/commit/adc0e09c11f9ac2ea55687978d881e584c038336))
* **contracts:** Let the agent reconcile and mark a partial desired state ([b9ba4ab](https://github.com/NeoTamia/NTAcorn/commit/b9ba4aba1780d573cf062c5f229d56d73e4eda2f))
* **contracts:** Show the last failure of a notification channel ([cc2f166](https://github.com/NeoTamia/NTAcorn/commit/cc2f166b76c8c9ceb5ee5bd115cdce9b37ef55e5))
* **core:** Add the registry, event bus, deployment pipeline and API skeleton (socle S3) ([245f743](https://github.com/NeoTamia/NTAcorn/commit/245f74325174eb6c4ae5133a2f4c8430eb1eefb3))
* **database:** Add the initial NTAcorn schema and the deployment store (socle S2) ([a0be4dc](https://github.com/NeoTamia/NTAcorn/commit/a0be4dc07d1fd3284ab2cb4d224bcdca8b60b49d))


### = Bug Fixes

* **agent:** Check the instance CA fingerprint before the first join ([e40b799](https://github.com/NeoTamia/NTAcorn/commit/e40b799ed960ec4c2db160fbfd4aaa3dea363fda))
* **api:** Bind a fork preview approval to the reviewed head commit ([5d1ad46](https://github.com/NeoTamia/NTAcorn/commit/5d1ad463824a4ea8697abfb54eb57da3a7ea0ea4))
* **api:** Compare the agent endpoint with the host declared for it ([1081f7d](https://github.com/NeoTamia/NTAcorn/commit/1081f7dd73ca714164e9e398303fb164730717ba))
* **api:** Show secret provider endpoints and bindings to owners only ([0c452ef](https://github.com/NeoTamia/NTAcorn/commit/0c452ef4face1d9796b0305bd46a9fde729c4e69))
* **contracts:** Match trigger patterns without backtracking ([d360937](https://github.com/NeoTamia/NTAcorn/commit/d3609370e7bfe8aea5a4d64a4c6f430b49c2870d))
* **contracts:** Narrow the header field children of the edge allowlist ([95c90e9](https://github.com/NeoTamia/NTAcorn/commit/95c90e96a6637ef32d5ddb19f3db374ce9bf1250))
* **core:** Fetch the exact commit of a Git trigger's deployment ([4e8ca92](https://github.com/NeoTamia/NTAcorn/commit/4e8ca92e8bb7eb2c807c2ad39cd19a641b5e2465))
* **core:** Refuse a manual deploy of an unapproved fork commit ([579745f](https://github.com/NeoTamia/NTAcorn/commit/579745f6ecdfd115bb903c91c5e3068c7709056b))
* **runtime-docker:** Keep env-only secrets in the tmpfs for redaction ([22e36b3](https://github.com/NeoTamia/NTAcorn/commit/22e36b39f792b63e5ff0878e4b330ac4dcd9240b))
* **transport-mtls:** Sign ECDSA P-256 agent keys only ([2d301e1](https://github.com/NeoTamia/NTAcorn/commit/2d301e1414babb24dc172f27b9c0e0184653a220))
* **web:** Have the device page ask for the code and name the client ([d95fd7e](https://github.com/NeoTamia/NTAcorn/commit/d95fd7e5d608cd9e40d5a201a7f584274ea6a5f0))


### =Ú Documentation

* **contracts:** Say when the secrets tmpfs is written ([938594d](https://github.com/NeoTamia/NTAcorn/commit/938594d5ad631310dfcbf5af7abce7bf5cdcedac))
* Describe the M3 foundation, its lots and deviations ([a24a0d0](https://github.com/NeoTamia/NTAcorn/commit/a24a0d0e5e1bdcf9ae444bf67f6346e2d9e95fee))


### { Code Refactoring

* **contracts:** Drop the URL of a linked database ([33b9958](https://github.com/NeoTamia/NTAcorn/commit/33b995854853a8a9293f9bca477d4848ec251048))
* **database:** Split the M5 repositories per lot ([624ca86](https://github.com/NeoTamia/NTAcorn/commit/624ca8619380314048ec1c1fa50a955f81e0ad87))


### >ê Tests

* **contracts:** Type the pinned postgres images in the expectations ([f313b83](https://github.com/NeoTamia/NTAcorn/commit/f313b839dd34ffb6076570250f8ef91dcb0d079c))


### =' Build System

* Prepare the NTAcorn workspaces (socle S0) ([3d01311](https://github.com/NeoTamia/NTAcorn/commit/3d013115b034b0be9b2d42b6613a2be281dfe81f))
</details>

<details><summary>core: 0.1.0</summary>

## 0.1.0 (2026-12-28)


### ( Features

* **core:** Add the registry, event bus, deployment pipeline and API skeleton (socle S3) ([245f743](https://github.com/NeoTamia/NTAcorn/commit/245f74325174eb6c4ae5133a2f4c8430eb1eefb3))
* **core:** Add the secrets and seed steps to the pipeline ([eecd9f2](https://github.com/NeoTamia/NTAcorn/commit/eecd9f27fab194ae27312ae1ef06c2578794b078))
* **core:** Build and deploy through the environment's agent ([6f33e7c](https://github.com/NeoTamia/NTAcorn/commit/6f33e7ceb4155b7e0a8d339ce41d25784c541247))
* **core:** Clone linked repositories with a short-lived credential ([865ff12](https://github.com/NeoTamia/NTAcorn/commit/865ff1209fbc719232906cfe90175641320984a0))
* **core:** Give the builtin provider the variables of the deployment ([65f60c8](https://github.com/NeoTamia/NTAcorn/commit/65f60c8cd35c038b6e50df875dc7bd723e82c6cf))


### = Bug Fixes

* **api:** Report pending changes against what the active deployment ran ([db1f438](https://github.com/NeoTamia/NTAcorn/commit/db1f438b5595549aec02367d512f8ef395650ab9))
* **core:** Fetch the exact commit of a Git trigger's deployment ([4e8ca92](https://github.com/NeoTamia/NTAcorn/commit/4e8ca92e8bb7eb2c807c2ad39cd19a641b5e2465))
* **core:** Give a bound database's URL its value at apply time ([e25eb21](https://github.com/NeoTamia/NTAcorn/commit/e25eb21d86d4da7d32d6d42b59c37ece26699785))
* **core:** Give secret variables their value at apply time ([4f971ef](https://github.com/NeoTamia/NTAcorn/commit/4f971efd19feeaffaa79d9f1b16577b3b8939f99))
* **core:** Refuse a manual deploy of an unapproved fork commit ([579745f](https://github.com/NeoTamia/NTAcorn/commit/579745f6ecdfd115bb903c91c5e3068c7709056b))


### =' Build System

* Prepare the NTAcorn workspaces (socle S0) ([3d01311](https://github.com/NeoTamia/NTAcorn/commit/3d013115b034b0be9b2d42b6613a2be281dfe81f))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @neotamia/ntacorn-contracts bumped to 0.1.0
    * @neotamia/ntacorn-project-config bumped to 0.1.0
</details>

<details><summary>database: 0.1.0</summary>

## 0.1.0 (2026-12-28)


### ( Features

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


### = Bug Fixes

* **api:** Compare the agent endpoint with the host declared for it ([1081f7d](https://github.com/NeoTamia/NTAcorn/commit/1081f7dd73ca714164e9e398303fb164730717ba))
* **api:** Deduplicate GitHub webhooks on a SHA-256 of their body ([69aa429](https://github.com/NeoTamia/NTAcorn/commit/69aa4291195d35a4b593e7af391a0cf900ef5df6))
* **api:** Keep the active specHash during a recreate deployment ([517026f](https://github.com/NeoTamia/NTAcorn/commit/517026f3d4b3dabddf171e9c874c8e215d501991))
* **core:** Refuse a manual deploy of an unapproved fork commit ([579745f](https://github.com/NeoTamia/NTAcorn/commit/579745f6ecdfd115bb903c91c5e3068c7709056b))
* **database:** Map ON DELETE RESTRICT violations to their codes ([5cf818a](https://github.com/NeoTamia/NTAcorn/commit/5cf818af94d6104263fea6c1ea888cfbe58168f7))
* **web:** Have the device page ask for the code and name the client ([d95fd7e](https://github.com/NeoTamia/NTAcorn/commit/d95fd7e5d608cd9e40d5a201a7f584274ea6a5f0))


### { Code Refactoring

* **api:** Leave the expiry alerts to the notifications of lot AC ([0efb1c8](https://github.com/NeoTamia/NTAcorn/commit/0efb1c8503b7fd1a3f16d9eadbe674e48668d485))
* **database:** Split the M5 repositories per lot ([624ca86](https://github.com/NeoTamia/NTAcorn/commit/624ca8619380314048ec1c1fa50a955f81e0ad87))


### =' Build System

* Prepare the NTAcorn workspaces (socle S0) ([3d01311](https://github.com/NeoTamia/NTAcorn/commit/3d013115b034b0be9b2d42b6613a2be281dfe81f))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @neotamia/ntacorn-contracts bumped to 0.1.0
</details>

<details><summary>edge-caddy: 0.1.0</summary>

## 0.1.0 (2026-12-28)


### ( Features

* **contracts:** Allow only safe directives in custom edge labels ([2715141](https://github.com/NeoTamia/NTAcorn/commit/27151413ff0575b2ec4661668abcf1166f5adfa1))
* **core:** Add the registry, event bus, deployment pipeline and API skeleton (socle S3) ([245f743](https://github.com/NeoTamia/NTAcorn/commit/245f74325174eb6c4ae5133a2f4c8430eb1eefb3))
* **deploy:** Read Docker through a read-only proxy in acorn-caddy ([536a717](https://github.com/NeoTamia/NTAcorn/commit/536a717ba4a689038bf14df298cc71209208b908))
* **edge-caddy:** Generate caddy-docker-proxy labels per TLS strategy ([eb3184a](https://github.com/NeoTamia/NTAcorn/commit/eb3184a49b2815b6545eea20ac1291d6b5c45bf3))
* **edge-caddy:** Let ACORN_PLATFORM_NETWORK rename the edge network ([af1cb0d](https://github.com/NeoTamia/NTAcorn/commit/af1cb0dbe85f794154323f5df426953b994d1991))
* **edge-caddy:** Probe edge certificates over TLS ([2edf39f](https://github.com/NeoTamia/NTAcorn/commit/2edf39f0e3c3c1e8c3daf0e99c37afa6eeb3b451))
* **edge-caddy:** Serve manual certificates ([3104cb9](https://github.com/NeoTamia/NTAcorn/commit/3104cb9b39c24cece13036ffef412c536c54fe28))


### = Bug Fixes

* **deploy:** Trust X-Forwarded-For from acorn-caddy's address only ([62b90dd](https://github.com/NeoTamia/NTAcorn/commit/62b90ddfe7ca610b56b68eab53b48e3c3976e0fe))
* **edge-caddy:** Drop ordering prefixes in the caddy validate render ([7fa5a21](https://github.com/NeoTamia/NTAcorn/commit/7fa5a21eaa8804e6ccd5c0d1704d02cc984210ca))
* **edge-caddy:** Keep wildcard matcher names whole in caddy-docker-proxy ([64aad9d](https://github.com/NeoTamia/NTAcorn/commit/64aad9de7c6a66a48f95364ad61b4219a143d4ee))
* **edge-caddy:** Look only at managed tls labels in servedBy ([3eed1ff](https://github.com/NeoTamia/NTAcorn/commit/3eed1ff7adfaa25979d8b109bb48b32f28624ef9))
* **edge-caddy:** Name wildcard matchers with a full SHA-256 of the host ([a4645ab](https://github.com/NeoTamia/NTAcorn/commit/a4645ab95b0024a793ec7c3b7c4767b6f145f4cc))
* **edge-caddy:** Refuse custom labels that reach past the route ([fe627da](https://github.com/NeoTamia/NTAcorn/commit/fe627dac1a15b07fa314ee26ca9bb40dc2cf644d))
* **edge-caddy:** Validate custom labels with the edge's Caddy first ([c54737c](https://github.com/NeoTamia/NTAcorn/commit/c54737c01fb6163f4780515be5a4d8166051d32b))


### =Ú Documentation

* **edge-caddy:** Document the labels, user label rules, wildcard spike and caddy-edge POC ([291c7a3](https://github.com/NeoTamia/NTAcorn/commit/291c7a3ebdef711121964bd3dec87e5cdc2705d2))
* Record the edge hardening of lot J7 ([c2235ba](https://github.com/NeoTamia/NTAcorn/commit/c2235ba5bb4dc2324d7434d29a63f78c519dc803))


### >ê Tests

* **edge-caddy:** Give the Docker edge tests room on a slow runner ([e2436a1](https://github.com/NeoTamia/NTAcorn/commit/e2436a1dfc9ab6dd1e5da707160aa25f83e27c48))
* **edge-caddy:** Run acorn-caddy in front of whoami containers ([43ddaa0](https://github.com/NeoTamia/NTAcorn/commit/43ddaa01ead6e5ce33df39ec09697e31e77e2d77))


### =' Build System

* Prepare the NTAcorn workspaces (socle S0) ([3d01311](https://github.com/NeoTamia/NTAcorn/commit/3d013115b034b0be9b2d42b6613a2be281dfe81f))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @neotamia/ntacorn-contracts bumped to 0.1.0
</details>

<details><summary>git-cli: 0.1.0</summary>

## 0.1.0 (2026-12-28)


### ( Features

* **core:** Add the registry, event bus, deployment pipeline and API skeleton (socle S3) ([245f743](https://github.com/NeoTamia/NTAcorn/commit/245f74325174eb6c4ae5133a2f4c8430eb1eefb3))
* **core:** Clone linked repositories with a short-lived credential ([865ff12](https://github.com/NeoTamia/NTAcorn/commit/865ff1209fbc719232906cfe90175641320984a0))
* **git-cli:** Add the git CLI source fetcher ([13f2dee](https://github.com/NeoTamia/NTAcorn/commit/13f2deeefb48ae39a804172cb50701388e4b298e))


### = Bug Fixes

* **core:** Refuse a manual deploy of an unapproved fork commit ([579745f](https://github.com/NeoTamia/NTAcorn/commit/579745f6ecdfd115bb903c91c5e3068c7709056b))
* **git-cli:** Fetch a pull request head the clone did not bring ([85fd261](https://github.com/NeoTamia/NTAcorn/commit/85fd261d7c6db65f4368136581990fb6240ac2a2))


### { Code Refactoring

* **process:** Share the command runner of the builders and git ([a84cad7](https://github.com/NeoTamia/NTAcorn/commit/a84cad7137135418b742316974a0880cebab928b))


### =' Build System

* Prepare the NTAcorn workspaces (socle S0) ([3d01311](https://github.com/NeoTamia/NTAcorn/commit/3d013115b034b0be9b2d42b6613a2be281dfe81f))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @neotamia/ntacorn-contracts bumped to 0.1.0
    * @neotamia/ntacorn-process bumped to 0.1.0
</details>

<details><summary>git-github: 0.1.0</summary>

## 0.1.0 (2026-12-28)


### ( Features

* **git-github:** Implement the GitHub App client, webhooks and reporter ([66e9cfc](https://github.com/NeoTamia/NTAcorn/commit/66e9cfcc23d194ead00e3c3813db1982983195b4))
* **git-github:** Scaffold the GitHub App package ([5d4b88c](https://github.com/NeoTamia/NTAcorn/commit/5d4b88c124a3b89ccd89c22b6f50ef7f20d0e687))


### >ê Tests

* **git-github:** Cover the client and the App against the fake GitHub ([077f51f](https://github.com/NeoTamia/NTAcorn/commit/077f51fc0ff7e93d79cdaeed1dfb67b2fb4fb8a9))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @neotamia/ntacorn-contracts bumped to 0.1.0
</details>

<details><summary>logs: 0.1.0</summary>

## 0.1.0 (2026-12-28)


### ( Features

* **logs:** Add the logs workspace ([f34973f](https://github.com/NeoTamia/NTAcorn/commit/f34973f4dd1ab1f9c1166cfcf405b706fb364470))
* **logs:** Add the node file logs, forwarders and edge statistics ([2a625ec](https://github.com/NeoTamia/NTAcorn/commit/2a625ec099a17ca8307ff45f6a0e53c9dd63ba67))
* **logs:** Leave the runtime lines to a redacting runtime ([addfb81](https://github.com/NeoTamia/NTAcorn/commit/addfb81a75bd59f51021fa45d6cae16f17ae709f))


### = Bug Fixes

* **logs:** Follow idle containers without reporting a failure ([2ea09be](https://github.com/NeoTamia/NTAcorn/commit/2ea09be50a5eba85f41f80bc8deb48ccadfa4159))
* **logs:** Keep only the target fields in meta.json ([23cd35b](https://github.com/NeoTamia/NTAcorn/commit/23cd35b11f7df9c980c4c0efc984da6cbec80c63))


### =Ú Documentation

* Describe the logs and observability of lot AB ([9b376fb](https://github.com/NeoTamia/NTAcorn/commit/9b376fb0e884b449fb2ff71cb701fa4ce6c44047))


### >ê Tests

* **logs:** Give the collector polls room on a busy CI runner ([690333b](https://github.com/NeoTamia/NTAcorn/commit/690333b7979b6e676f52e9de473b3be5577c6d4e))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @neotamia/ntacorn-contracts bumped to 0.1.0
</details>

<details><summary>notify: 0.1.0</summary>

## 0.1.0 (2026-12-28)


### ( Features

* **notify:** Add the notifiers workspace ([338e860](https://github.com/NeoTamia/NTAcorn/commit/338e86010255ce1d1a04c452c9636b32a795c67f))
* **notify:** Send through Apprise and Pushover with a burst guard ([c1b4dbb](https://github.com/NeoTamia/NTAcorn/commit/c1b4dbb2bbbc70cdb0c3cc42f674dac9ceed8d36))


### = Bug Fixes

* **notify:** Retry apprise-api's failed-target answer ([013e4f8](https://github.com/NeoTamia/NTAcorn/commit/013e4f8bc6e8436cb41a9493e6ae9ef53e2ff6af))


### =Ú Documentation

* Describe the notifications of lot AC ([fff32fb](https://github.com/NeoTamia/NTAcorn/commit/fff32fb133efd0b14de4ab89842e2c9493b40fb0))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @neotamia/ntacorn-contracts bumped to 0.1.0
</details>

<details><summary>permissions: 0.1.0</summary>

## 0.1.0 (2026-12-28)


### ( Features

* **permissions:** Define abilities with inheritance, ABAC and scopes ([4b72720](https://github.com/NeoTamia/NTAcorn/commit/4b727203e7018dc70faf20e373a63e1fee3acbf9))
* **permissions:** Scaffold the permissions package ([0209a19](https://github.com/NeoTamia/NTAcorn/commit/0209a19343e9d453c8743c3276bab8b4ba57bc06))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @neotamia/ntacorn-contracts bumped to 0.1.0
</details>

<details><summary>process: 0.1.0</summary>

## 0.1.0 (2026-12-28)


### { Code Refactoring

* **process:** Share the command runner of the builders and git ([a84cad7](https://github.com/NeoTamia/NTAcorn/commit/a84cad7137135418b742316974a0880cebab928b))
</details>

<details><summary>project-config: 0.1.0</summary>

## 0.1.0 (2026-12-28)


### ( Features

* **core:** Add the registry, event bus, deployment pipeline and API skeleton (socle S3) ([245f743](https://github.com/NeoTamia/NTAcorn/commit/245f74325174eb6c4ae5133a2f4c8430eb1eefb3))
* **project-config:** Derive the secrets and postgres databases ([a7efbe2](https://github.com/NeoTamia/NTAcorn/commit/a7efbe25bb4cd87adff355621bfd27ce2124994a))
* **project-config:** Inject the host and port of bound resources ([8c4cba9](https://github.com/NeoTamia/NTAcorn/commit/8c4cba91ff2463a6a448700ff599ca475d510ccd))
* **project-config:** Inject the URL of a bound postgres database ([6a48cd0](https://github.com/NeoTamia/NTAcorn/commit/6a48cd0f620c6e767b70f6725a52f8d70faa655c))
* **project-config:** Merge, inherit and derive the deployment spec ([b533977](https://github.com/NeoTamia/NTAcorn/commit/b5339772f48e4dbcf2a3fceeb36a1fc237d65bc2))
* **project-config:** Parse paas.yaml with JSON pointers and line numbers ([9206357](https://github.com/NeoTamia/NTAcorn/commit/92063577f082030322bdce027fc5e24a8c3c8009))


### =' Build System

* Prepare the NTAcorn workspaces (socle S0) ([3d01311](https://github.com/NeoTamia/NTAcorn/commit/3d013115b034b0be9b2d42b6613a2be281dfe81f))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @neotamia/ntacorn-contracts bumped to 0.1.0
</details>

<details><summary>runtime-docker: 0.1.0</summary>

## 0.1.0 (2026-12-28)


### ( Features

* **core:** Add the registry, event bus, deployment pipeline and API skeleton (socle S3) ([245f743](https://github.com/NeoTamia/NTAcorn/commit/245f74325174eb6c4ae5133a2f4c8430eb1eefb3))
* **runtime-docker:** Add the Engine API client over the Unix socket ([43c44a1](https://github.com/NeoTamia/NTAcorn/commit/43c44a113b827940316158c59d0102eb62bc9c08))
* **runtime-docker:** Emit and deliver the secrets of a deployment ([6b38ca2](https://github.com/NeoTamia/NTAcorn/commit/6b38ca2720d031ff3749cd86c66ac9449e82eb37))
* **runtime-docker:** Emit Compose files from deployment specs (lot A) ([a89ec15](https://github.com/NeoTamia/NTAcorn/commit/a89ec15d58303ea4e89def4119df52a35e0b01df))
* **runtime-docker:** Implement the Docker RuntimeAdapter ([7913183](https://github.com/NeoTamia/NTAcorn/commit/7913183b9303cab1bf7e8f2b00482d59ed3f0ea1))
* **runtime-docker:** Manage labelled networks and the edge attachment ([8acc075](https://github.com/NeoTamia/NTAcorn/commit/8acc07592f957c0ac5b74e36c89e9936ddb88c27))
* **runtime-docker:** Remove nothing when the desired state is partial ([f47dbf1](https://github.com/NeoTamia/NTAcorn/commit/f47dbf10bda2c99c3e492110fe2842d85e4d39bf))
* **runtime-docker:** Scope a runtime to one server ([55dcf4a](https://github.com/NeoTamia/NTAcorn/commit/55dcf4a9e02f45aa8e1c8ae849a6e9149a7acb69))
* **runtime-docker:** Wrap docker compose up and add the health probes ([b4358a8](https://github.com/NeoTamia/NTAcorn/commit/b4358a85ed49607d2e95dfa9306a6c24d22ad712))


### = Bug Fixes

* **edge-caddy:** Validate custom labels with the edge's Caddy first ([c54737c](https://github.com/NeoTamia/NTAcorn/commit/c54737c01fb6163f4780515be5a4d8166051d32b))
* **runtime-docker:** Apply the Compose file serialized by serializeCompose ([8350470](https://github.com/NeoTamia/NTAcorn/commit/83504708e03ae4ca553c707a7a43a5ee95cdc5d3))
* **runtime-docker:** Escape $ in emitted Compose values ([e4fd93f](https://github.com/NeoTamia/NTAcorn/commit/e4fd93f0a6f087801f99d295f2e9b786fc05d244))
* **runtime-docker:** Keep env-only secrets in the tmpfs for redaction ([22e36b3](https://github.com/NeoTamia/NTAcorn/commit/22e36b39f792b63e5ff0878e4b330ac4dcd9240b))
* **runtime-docker:** Refuse edge labels inherited from an image ([91550eb](https://github.com/NeoTamia/NTAcorn/commit/91550eb3166719d21ed97b7ba041f49fb3740ba2))
* **runtime-docker:** Write the tmpfs only for file secrets ([a64dc33](https://github.com/NeoTamia/NTAcorn/commit/a64dc33110a99df0bfab07f20fcffe04cdb6b8a9))


### { Code Refactoring

* **runtime-docker:** Share the terminal docker exec client ([de527de](https://github.com/NeoTamia/NTAcorn/commit/de527de559338fb9c071f09cbb9a5e345b4e0bc7))


### >ê Tests

* **runtime-docker:** Cover the runtime against a real Docker daemon ([7423586](https://github.com/NeoTamia/NTAcorn/commit/74235866c469351a0c5cc5ab2bfa121ebe227dbf))
* **runtime-docker:** Stop the emitter tests leaking into the golden files ([479266a](https://github.com/NeoTamia/NTAcorn/commit/479266a68d6be1b476a9df3a432855da0c457c8e))


### =' Build System

* Prepare the NTAcorn workspaces (socle S0) ([3d01311](https://github.com/NeoTamia/NTAcorn/commit/3d013115b034b0be9b2d42b6613a2be281dfe81f))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @neotamia/ntacorn-contracts bumped to 0.1.0
</details>

<details><summary>secrets: 0.1.0</summary>

## 0.1.0 (2026-12-28)


### ( Features

* **secrets:** Add the secret providers workspace ([1c00a3b](https://github.com/NeoTamia/NTAcorn/commit/1c00a3b6d4acf7932a93f7dc1c8da2b22f938df3))
* **secrets:** Implement the providers, the redactor and the tmpfs ([7d38117](https://github.com/NeoTamia/NTAcorn/commit/7d38117cd3b837bd362e20fef8daa15245df118d))


### = Bug Fixes

* **secrets:** Keep secret ref keys below the bound path ([9490432](https://github.com/NeoTamia/NTAcorn/commit/949043280092c0dd35dc861fdc020bd0f509f4ce))
* **secrets:** Redact JSON-escaped and unaligned base64 secret forms ([dd633a1](https://github.com/NeoTamia/NTAcorn/commit/dd633a1ec9fd85ad1542da46b5b919e92836bcab))


### =Ú Documentation

* **secrets:** Describe the providers, the redactor and the tmpfs ([3613fa0](https://github.com/NeoTamia/NTAcorn/commit/3613fa0acf6b42c3eda1fc785038c1199d04d3e3))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @neotamia/ntacorn-contracts bumped to 0.1.0
</details>

<details><summary>transport-mtls: 0.1.0</summary>

## 0.1.0 (2026-12-28)


### ( Features

* **transport-mtls:** Add the openssl CA and mutual TLS for Bun ([1825ee9](https://github.com/NeoTamia/NTAcorn/commit/1825ee9560ab4bd63f1c493fa89992c5d4f9c45a))
* **transport-mtls:** Scaffold the CA, join and mTLS helpers ([b2f0db7](https://github.com/NeoTamia/NTAcorn/commit/b2f0db708e49ef321eaee46ac9ce16143abac4bc))


### = Bug Fixes

* **transport-mtls:** Backdate issued certificates by 5 minutes ([b283e1e](https://github.com/NeoTamia/NTAcorn/commit/b283e1eaf41d3fdad2c2ef328570ce0b5ba060c7))
* **transport-mtls:** Never follow a redirect of an agent ([6ec5c15](https://github.com/NeoTamia/NTAcorn/commit/6ec5c158b02a70aaf8c0a4d1293cbdb31eba5b6b))
* **transport-mtls:** Sign ECDSA P-256 agent keys only ([2d301e1](https://github.com/NeoTamia/NTAcorn/commit/2d301e1414babb24dc172f27b9c0e0184653a220))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @neotamia/ntacorn-contracts bumped to 0.1.0
</details>

<details><summary>web: 0.1.0</summary>

## 0.1.0 (2026-12-28)


### ( Features

* **api:** Restrict repository links to the project's installations ([d09fe5e](https://github.com/NeoTamia/NTAcorn/commit/d09fe5e6886d34dd18ea08897edd4fdea388e572))
* **web:** Add the app shell, themes and UI primitives ([ca457a3](https://github.com/NeoTamia/NTAcorn/commit/ca457a330c492f28868ee30e045957eb415b4229))
* **web:** Add the Cmd+K palette and the browser terminal ([6024645](https://github.com/NeoTamia/NTAcorn/commit/602464534340c4ae8070878953e06507b9ff0fb0))
* **web:** Add the operations pages ([4d98a8a](https://github.com/NeoTamia/NTAcorn/commit/4d98a8a7b3a2b71397530e0fa5357d22652b84d4))
* **web:** Add the read-only project, resource and deployment views ([240de51](https://github.com/NeoTamia/NTAcorn/commit/240de51e504bd850da217d3d318015f90ef03649))
* **web:** Add the secret provider settings page ([170edf5](https://github.com/NeoTamia/NTAcorn/commit/170edf51488c74c1084f118a4ffae1747f4f4313))
* **web:** Add the server views and the server of each environment ([d375e12](https://github.com/NeoTamia/NTAcorn/commit/d375e1230a28f4504cb9386f32e2828d82edcb46))
* **web:** Add the sign-in pages ([7e34aa2](https://github.com/NeoTamia/NTAcorn/commit/7e34aa25a5fcde3388bb8318657ff05470536fe0))
* **web:** Add the token screen and authenticated API access ([e9a83b0](https://github.com/NeoTamia/NTAcorn/commit/e9a83b0736191c7c95286858cc3c390b3166be15))
* **web:** Add the useCan composable stub ([06147e2](https://github.com/NeoTamia/NTAcorn/commit/06147e21239b4701476041590dc48ef41d86c7f2))
* **web:** Edit projects, environments and resources ([a3c85b8](https://github.com/NeoTamia/NTAcorn/commit/a3c85b8267755ce6e27e00de0bed297c7bef8dba))
* **web:** Follow the sign-in rules of lot U ([ac6a289](https://github.com/NeoTamia/NTAcorn/commit/ac6a289c69076ed0c41ef3753307cbc874659543))
* **web:** Implement useCan on GET /users/me ([5b43605](https://github.com/NeoTamia/NTAcorn/commit/5b436055e8bbeace6b56a87604e39e573aaedecd))
* **web:** Manage backup destinations, policies, runs and restores ([7962e71](https://github.com/NeoTamia/NTAcorn/commit/7962e71639a69550e3f8f5edf656b885130cf6e9))
* **web:** Manage notification channels and rules ([42fffaf](https://github.com/NeoTamia/NTAcorn/commit/42fffafa724b96a99eb68d9010ca07ef056d54c8))
* **web:** Name the branch or tag of a Git deployment ([b28476e](https://github.com/NeoTamia/NTAcorn/commit/b28476ecd0d8715d4017f60896155161c124692e))
* **web:** Open the terminal from the resource page ([0328160](https://github.com/NeoTamia/NTAcorn/commit/032816068648b6dee703e91a9269b80ce7809b1d))
* **web:** Say a variable saved during a deployment is pending ([e2c7ad9](https://github.com/NeoTamia/NTAcorn/commit/e2c7ad98862ade155a7cf08be27a65ce0ba705f2))
* **web:** Set the seed of preview databases from the previews page ([f9b4164](https://github.com/NeoTamia/NTAcorn/commit/f9b4164cf631c13c52d56091e25f987351d5f56c))
* **web:** Show the deploying state of a preview ([37b881e](https://github.com/NeoTamia/NTAcorn/commit/37b881e6e0265b7e5882150e52cd5bb87a7426d0))
* **web:** Show the Git integration of M3, read only ([7416072](https://github.com/NeoTamia/NTAcorn/commit/741607237d1e6b7df22f503b8e0285c9988edaa4))
* **web:** Show the statistics of a domain and past logs ([8687ec8](https://github.com/NeoTamia/NTAcorn/commit/8687ec85eca102ffb096578b985663061901abfc))
* **web:** Upload manual certificates of a domain ([eba49da](https://github.com/NeoTamia/NTAcorn/commit/eba49da30c0e65516b0628452cc9ac62cd965d9b))


### = Bug Fixes

* **api:** Ask the second factor after a provider sign-in ([0573197](https://github.com/NeoTamia/NTAcorn/commit/05731973419e625a05fd8dfe94d13fc7b74be1a9))
* **api:** Bind a fork preview approval to the reviewed head commit ([5d1ad46](https://github.com/NeoTamia/NTAcorn/commit/5d1ad463824a4ea8697abfb54eb57da3a7ea0ea4))
* **api:** Compare the agent endpoint with the host declared for it ([1081f7d](https://github.com/NeoTamia/NTAcorn/commit/1081f7dd73ca714164e9e398303fb164730717ba))
* **api:** Show secret provider endpoints and bindings to owners only ([0c452ef](https://github.com/NeoTamia/NTAcorn/commit/0c452ef4face1d9796b0305bd46a9fde729c4e69))
* **web:** Allow the configured GitHub origin in the CSP form-action ([50e5491](https://github.com/NeoTamia/NTAcorn/commit/50e5491fcaec0c3d2a6d42994803ca7ee2812ec5))
* **web:** Allow the terminal's WebSocket in the CSP ([93b6897](https://github.com/NeoTamia/NTAcorn/commit/93b689749679b3c7d4fe734740e1297ee931e456))
* **web:** Detach Nuxt dev server from stdin ([85ea581](https://github.com/NeoTamia/NTAcorn/commit/85ea581199c55378ed45b76269b8aba0162b01c4))
* **web:** Give the terminal dialog its width ([820b2fa](https://github.com/NeoTamia/NTAcorn/commit/820b2fa4f14f422746a688c6cc847861ca6f1dda))
* **web:** Have the device page ask for the code and name the client ([d95fd7e](https://github.com/NeoTamia/NTAcorn/commit/d95fd7e5d608cd9e40d5a201a7f584274ea6a5f0))
* **web:** Keep the GitHub callback signed in on a refused state ([16776c5](https://github.com/NeoTamia/NTAcorn/commit/16776c53e589d499a19de4a728bb6478644515b8))
* **web:** Read the palette's rights through useAbility ([70532d6](https://github.com/NeoTamia/NTAcorn/commit/70532d68e13b9dbb298d829aea5d838079a51b85))
* **web:** Treat sessions without a principal as signed out ([a1b675e](https://github.com/NeoTamia/NTAcorn/commit/a1b675e30bbd4096278394aeb4c44a8288f2dcd9))


### { Code Refactoring

* **web:** Use useMutation and AppConfirm in the operations pages ([0879fa9](https://github.com/NeoTamia/NTAcorn/commit/0879fa9fb8d5e6f279299738d8548df000266fa8))


### >ê Tests

* **web:** Cover the core components and the real useCan ([d5ac139](https://github.com/NeoTamia/NTAcorn/commit/d5ac13954e5b9e9747a3b652566bf6fdfb8edc9f))
* **web:** Cover the core UI against stateful fakes ([bf8eaa8](https://github.com/NeoTamia/NTAcorn/commit/bf8eaa8645c13615a5f9578626a63414d0039bbf))
* **web:** Cover the operations views, palette and terminal ([6aab477](https://github.com/NeoTamia/NTAcorn/commit/6aab4777d89144d76599d789d595d5a4db67dcca))
* **web:** Cover the palette commands and the ops components ([e185291](https://github.com/NeoTamia/NTAcorn/commit/e18529108c790691883619cd800961600e3d4d22))
* **web:** Cover the views against a fake API ([06f6dab](https://github.com/NeoTamia/NTAcorn/commit/06f6dab5be92ee35ac85b0cc4b17f0aaab0890bc))
* **web:** Give the e2e fake API the guard services ([5a16110](https://github.com/NeoTamia/NTAcorn/commit/5a16110b65ea7900fa9bd9208599df3d154e5a16))
* **web:** Submit the settings from the keyboard on mobile ([129bee7](https://github.com/NeoTamia/NTAcorn/commit/129bee70eeb7a648f8bc463467934608ba856f86))


### =' Build System

* **deps:** Reference the M4 packages from their workspaces ([22f4572](https://github.com/NeoTamia/NTAcorn/commit/22f45728c10f2725f747d7a87dc00d663aec4526))
* Prepare the NTAcorn workspaces (socle S0) ([3d01311](https://github.com/NeoTamia/NTAcorn/commit/3d013115b034b0be9b2d42b6613a2be281dfe81f))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @neotamia/ntacorn-api-client bumped to 0.1.0
    * @neotamia/ntacorn-contracts bumped to 0.1.0
    * @neotamia/ntacorn-permissions bumped to 0.1.0
  * devDependencies
    * @neotamia/ntacorn-database bumped to 0.1.0
</details>

---
This PR was generated with [Release Please](https://github.com/googleapis/release-please). See [documentation](https://github.com/googleapis/release-please#release-please).