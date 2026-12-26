<script setup lang="ts">
  import { ExternalLink, FolderGit2, Lock, Trash2, Webhook } from "@lucide/vue";
  import { isAppMissing } from "~/lib/git";
  import { useAction } from "~/lib/ops/action";
  import { GIT_SECTIONS, submitManifest } from "~/lib/ops/git";

  // The GitHub App of the instance and its installations (spec M3 4). The API never returns the App's
  // private key, webhook secret or client secret (M3-C): nothing secret reaches this page.
  useHead({ title: "Git" });

  const app = useApiData("git:app", api => api.api.v1.git.github.app.get());
  const missing = computed(() => isAppMissing(app.failure.value));
  // Without an App the installations answer GIT_APP_NOT_CONFIGURED too: their section stays hidden.
  const installations = useApiData("git:installations", api => api.api.v1.git.installations.get());
  const sortedInstallations = computed(() =>
    (installations.data.value?.items ?? []).toSorted((a, b) => a.accountLogin.localeCompare(b.accountLogin))
  );
  const repositoryCount = computed(() =>
    sortedInstallations.value.reduce((total, installation) => total + installation.repositories.length, 0)
  );
  const installUrl = computed(() =>
    app.data.value ? `${app.data.value.htmlUrl.replace(/\/+$/, "")}/installations/new` : undefined
  );

  function refreshAll() {
    void app.refresh();
    void installations.refresh();
  }

  // Manifest flow (spec M3 4, lot X): the API prepares the manifest and a single-use state, the
  // browser posts it to GitHub, and GitHub comes back to /git/callback with the code.
  const canManage = useCan("manageGit", "GitApp");
  const setupForm = reactive({ organization: "", name: "" });
  const setup = useAction();
  async function startSetup() {
    const result = await setup.run(api =>
      api.api.v1.git.github.app.manifest.post({
        ...(setupForm.organization.trim() ? { organization: setupForm.organization.trim() } : {}),
        ...(setupForm.name.trim() ? { name: setupForm.name.trim() } : {}),
      })
    );
    if (result) submitManifest(result, `${window.location.origin}/git/callback`);
  }

  const removing = ref(false);
  const removal = useAction();
  async function removeApp() {
    if (!(await removal.run(api => api.api.v1.git.github.app.delete()))) return;
    removing.value = false;
    refreshAll();
  }
</script>

<template>
  <div class="space-y-6">
    <AppPageHeader title="Git">
      <span>GitHub App and the repositories it can reach</span>
      <template #actions>
        <AppRefreshButton :pending="app.pending.value || installations.pending.value" @refresh="refreshAll" />
      </template>
    </AppPageHeader>
    <OpsSectionNav label="Git" :links="GIT_SECTIONS" />

    <AppPanel title="GitHub App" description="One App per instance: webhooks, clone tokens and deployment statuses.">
      <template v-if="app.data.value && canManage" #actions>
        <UiButton variant="danger" size="sm" @click="removing = true"><Trash2 /> Remove App</UiButton>
      </template>
      <AppListSkeleton v-if="app.loading.value" :rows="1" />
      <div v-else-if="missing" class="space-y-4 px-4 py-4">
        <div class="flex items-start gap-3">
          <Webhook aria-hidden="true" class="mt-0.5 size-5 shrink-0 text-slate-400" />
          <div>
            <p class="text-sm font-medium text-slate-900">No GitHub App yet</p>
            <p class="mt-1 max-w-xl text-[0.8125rem] leading-5 text-slate-600">
              NTAcorn prepares the App's manifest; GitHub creates the App and hands its keys back, which NTAcorn stores
              encrypted. You will confirm the creation on GitHub. From a terminal:
              <code class="font-mono">acorn git app setup</code>.
            </p>
          </div>
        </div>
        <form v-if="canManage" class="grid gap-4 sm:grid-cols-2" @submit.prevent="startSetup">
          <OpsField
            id="app-organization"
            label="Organization"
            optional
            hint="Creates the App under this organization instead of your account."
          >
            <UiInput id="app-organization" v-model="setupForm.organization" :maxlength="39" placeholder="neotamia" />
          </OpsField>
          <OpsField id="app-name" label="App name" optional hint="Unique on GitHub; default NTAcorn <base domain>.">
            <UiInput id="app-name" v-model="setupForm.name" :maxlength="34" />
          </OpsField>
          <div class="space-y-3 sm:col-span-2">
            <OpsFormError :failure="setup.failure.value" />
            <UiButton type="submit" :disabled="setup.pending.value"><Webhook /> Create the App on GitHub</UiButton>
          </div>
        </form>
        <p v-else class="text-[0.8125rem] text-slate-600">An administrator creates the App.</p>
      </div>
      <AppErrorState
        v-else-if="app.failure.value"
        :failure="app.failure.value"
        :retrying="app.pending.value"
        @retry="app.refresh()"
      />
      <div v-else-if="app.data.value" class="space-y-3 px-4 py-3.5">
        <dl
          aria-label="GitHub App"
          class="grid grid-cols-2 gap-x-6 gap-y-3 md:grid-cols-[minmax(0,2fr)_repeat(3,minmax(0,1fr))]"
        >
          <div class="col-span-2 min-w-0 md:col-span-1">
            <dt class="text-xs text-slate-500">App</dt>
            <dd class="mt-0.5">
              <a
                :href="app.data.value.htmlUrl"
                target="_blank"
                rel="noopener noreferrer"
                class="inline-flex min-w-0 items-center gap-1 rounded-sm font-mono text-[0.8125rem] font-medium break-all text-slate-950 hover:underline underline-offset-4 focus-visible:outline-2 focus-visible:outline-slate-900"
              >
                {{ app.data.value.slug }}
                <ExternalLink aria-hidden="true" class="size-3.5 shrink-0 text-slate-400" />
                <span class="sr-only">(opens in a new tab)</span>
              </a>
            </dd>
          </div>
          <div>
            <dt class="text-xs text-slate-500">App ID</dt>
            <dd class="mt-0.5 font-mono text-[0.8125rem] text-slate-900 tabular-nums">{{ app.data.value.appId }}</dd>
          </div>
          <div>
            <dt class="text-xs text-slate-500">Owner</dt>
            <dd class="mt-0.5 font-mono text-[0.8125rem] text-slate-900">{{ app.data.value.ownerLogin ?? "-" }}</dd>
          </div>
          <div>
            <dt class="text-xs text-slate-500">Created</dt>
            <dd class="mt-0.5 text-[0.8125rem] text-slate-900"><AppTime :value="app.data.value.createdAt" /></dd>
          </div>
        </dl>
        <p class="flex items-center gap-1.5 text-xs text-slate-500">
          <Lock aria-hidden="true" class="size-3.5 shrink-0" />
          Private key, webhook secret and client secret are stored encrypted and never shown.
        </p>
      </div>
    </AppPanel>

    <OpsConfirmDialog
      v-model:open="removing"
      title="Remove the GitHub App?"
      confirm-label="Remove App"
      :pending="removal.pending.value"
      :failure="removal.failure.value"
      @confirm="removeApp"
    >
      NTAcorn forgets the App, its installations and every repository link: pushes stop deploying. The App stays on
      GitHub until you delete it there.
    </OpsConfirmDialog>

    <section v-if="!missing" aria-labelledby="installations-heading" class="space-y-3">
      <div class="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1">
        <h2 id="installations-heading" class="text-sm font-semibold text-slate-950">Installations</h2>
        <span v-if="installations.data.value" class="text-xs text-slate-500">
          {{ sortedInstallations.length }} {{ sortedInstallations.length === 1 ? "account" : "accounts" }},
          {{ repositoryCount }} {{ repositoryCount === 1 ? "repository" : "repositories" }}
        </span>
      </div>
      <AppPanel v-if="installations.loading.value"><AppListSkeleton :rows="2" /></AppPanel>
      <AppPanel v-else-if="installations.failure.value">
        <AppErrorState
          :failure="installations.failure.value"
          :retrying="installations.pending.value"
          @retry="installations.refresh()"
        />
      </AppPanel>
      <AppPanel v-else-if="sortedInstallations.length === 0">
        <AppEmptyState :icon="FolderGit2" title="Not installed on any account">
          Install the App on the GitHub accounts whose repositories NTAcorn deploys<template v-if="installUrl"
            >, from
            <a
              :href="installUrl"
              target="_blank"
              rel="noopener noreferrer"
              class="font-medium text-slate-900 underline underline-offset-4"
              >its install page</a
            ></template
          >.
        </AppEmptyState>
      </AppPanel>
      <ul v-else class="space-y-4" aria-label="Installations">
        <li v-for="installation in sortedInstallations" :key="installation.installationId">
          <AppPanel>
            <header
              class="flex flex-wrap items-center justify-between gap-x-4 gap-y-2 border-b border-slate-200 px-4 py-3"
            >
              <div class="flex min-w-0 flex-wrap items-baseline gap-x-2.5 gap-y-0.5">
                <h3 class="font-mono text-sm font-semibold text-slate-950">{{ installation.accountLogin }}</h3>
                <span class="text-xs text-slate-500">{{ installation.accountType }}</span>
                <span class="font-mono text-xs text-slate-500">installation {{ installation.installationId }}</span>
              </div>
              <span
                v-if="installation.suspendedAt"
                class="inline-flex h-6 items-center gap-1.5 rounded-full bg-amber-50 px-2 text-xs font-medium text-amber-900 ring-1 ring-amber-600/25 ring-inset"
                >suspended <AppTime :value="installation.suspendedAt"
              /></span>
            </header>
            <p v-if="installation.repositories.length === 0" class="px-4 py-3 text-[0.8125rem] text-slate-600">
              No repository granted to the App on this account.
            </p>
            <ul v-else class="divide-y divide-slate-100" :aria-label="`Repositories of ${installation.accountLogin}`">
              <li
                v-for="repository in installation.repositories.toSorted((a, b) => a.fullName.localeCompare(b.fullName))"
                :key="repository.repoId"
                class="flex flex-wrap items-baseline justify-between gap-x-6 gap-y-0.5 px-4 py-2.5"
              >
                <span class="font-mono text-[0.8125rem] font-medium break-all text-slate-950">{{
                  repository.fullName
                }}</span>
                <span class="flex items-center gap-3 text-xs text-slate-600">
                  <span v-if="repository.defaultBranch" class="font-mono">{{ repository.defaultBranch }}</span>
                  <span>{{ repository.private ? "private" : "public" }}</span>
                </span>
              </li>
            </ul>
          </AppPanel>
        </li>
      </ul>
    </section>
  </div>
</template>
