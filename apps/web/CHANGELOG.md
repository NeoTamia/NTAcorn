# Changelog

## 0.1.0 (2026-12-28)


### ✨ Features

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


### 🐛 Bug Fixes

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


### ♻️ Code Refactoring

* **web:** Use useMutation and AppConfirm in the operations pages ([0879fa9](https://github.com/NeoTamia/NTAcorn/commit/0879fa9fb8d5e6f279299738d8548df000266fa8))


### 🧪 Tests

* **web:** Cover the core components and the real useCan ([d5ac139](https://github.com/NeoTamia/NTAcorn/commit/d5ac13954e5b9e9747a3b652566bf6fdfb8edc9f))
* **web:** Cover the core UI against stateful fakes ([bf8eaa8](https://github.com/NeoTamia/NTAcorn/commit/bf8eaa8645c13615a5f9578626a63414d0039bbf))
* **web:** Cover the operations views, palette and terminal ([6aab477](https://github.com/NeoTamia/NTAcorn/commit/6aab4777d89144d76599d789d595d5a4db67dcca))
* **web:** Cover the palette commands and the ops components ([e185291](https://github.com/NeoTamia/NTAcorn/commit/e18529108c790691883619cd800961600e3d4d22))
* **web:** Cover the views against a fake API ([06f6dab](https://github.com/NeoTamia/NTAcorn/commit/06f6dab5be92ee35ac85b0cc4b17f0aaab0890bc))
* **web:** Give the e2e fake API the guard services ([5a16110](https://github.com/NeoTamia/NTAcorn/commit/5a16110b65ea7900fa9bd9208599df3d154e5a16))
* **web:** Submit the settings from the keyboard on mobile ([129bee7](https://github.com/NeoTamia/NTAcorn/commit/129bee70eeb7a648f8bc463467934608ba856f86))


### 🔧 Build System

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
