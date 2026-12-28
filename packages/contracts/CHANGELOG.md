# Changelog

## 0.1.0 (2026-12-28)


### ✨ Features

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


### 🐛 Bug Fixes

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


### 📚 Documentation

* **contracts:** Say when the secrets tmpfs is written ([938594d](https://github.com/NeoTamia/NTAcorn/commit/938594d5ad631310dfcbf5af7abce7bf5cdcedac))
* Describe the M3 foundation, its lots and deviations ([a24a0d0](https://github.com/NeoTamia/NTAcorn/commit/a24a0d0e5e1bdcf9ae444bf67f6346e2d9e95fee))


### ♻️ Code Refactoring

* **contracts:** Drop the URL of a linked database ([33b9958](https://github.com/NeoTamia/NTAcorn/commit/33b995854853a8a9293f9bca477d4848ec251048))
* **database:** Split the M5 repositories per lot ([624ca86](https://github.com/NeoTamia/NTAcorn/commit/624ca8619380314048ec1c1fa50a955f81e0ad87))


### 🧪 Tests

* **contracts:** Type the pinned postgres images in the expectations ([f313b83](https://github.com/NeoTamia/NTAcorn/commit/f313b839dd34ffb6076570250f8ef91dcb0d079c))


### 🔧 Build System

* Prepare the NTAcorn workspaces (socle S0) ([3d01311](https://github.com/NeoTamia/NTAcorn/commit/3d013115b034b0be9b2d42b6613a2be281dfe81f))
