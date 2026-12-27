<script setup lang="ts">
  import { KeyRound, Plus } from "@lucide/vue";
  import type {
    SecretProviderConfig,
    SecretProviderScope,
    SecretProviderSettings,
    SecretProviderTestResult,
  } from "@neotamia/ntacorn-contracts";
  import { SETTINGS_SECTIONS } from "~/lib/ops/settings";

  // Secret providers of the organization (lot AA, spec M5 2): Infisical, Doppler and Vault, their
  // bindings to a project or an environment, and a check of their credentials. Credentials are
  // typed in password fields, sent once and never shown again: the API returns the endpoint only.
  useHead({ title: "Secret providers" });

  type Kind = "infisical" | "doppler" | "vault";
  const KINDS: { value: Kind; label: string }[] = [
    { value: "vault", label: "HashiCorp Vault (KV v2)" },
    { value: "infisical", label: "Infisical (Universal Auth)" },
    { value: "doppler", label: "Doppler (service token)" },
  ];

  const providers = useApiData("secret-providers", api => api.api.v1["secret-providers"].get());
  const projects = useApiData("projects", api => api.api.v1.projects.get());
  const canManage = useCan("manageInstance", "InstanceSettings");

  // Adding a provider: the credentials live in this form only while the dialog is open.
  const adding = ref(false);
  const blank = () => ({
    name: "",
    kind: "vault" as Kind,
    url: "",
    namespace: "",
    vaultAuth: "token" as "token" | "approle",
    clientId: "",
    roleId: "",
    credential: "",
  });
  const form = reactive(blank());
  const create = useMutation(api =>
    api.api.v1["secret-providers"].post({ name: form.name.trim(), kind: form.kind, settings: settingsOf() })
  );
  watch(adding, open => {
    if (!open) Object.assign(form, blank());
  });

  function settingsOf(): SecretProviderSettings {
    const url = form.url.trim();
    switch (form.kind) {
      case "infisical":
        return {
          kind: "infisical",
          ...(url ? { siteUrl: url } : {}),
          clientId: form.clientId.trim(),
          clientSecret: form.credential,
        };
      case "doppler":
        return { kind: "doppler", ...(url ? { apiUrl: url } : {}), token: form.credential };
      case "vault":
        return {
          kind: "vault",
          address: url,
          ...(form.namespace.trim() ? { namespace: form.namespace.trim() } : {}),
          auth:
            form.vaultAuth === "approle"
              ? { method: "approle", roleId: form.roleId.trim(), secretId: form.credential }
              : { method: "token", token: form.credential },
        };
    }
  }

  async function submit() {
    const created = await create.run();
    if (!created) return;
    adding.value = false;
    void providers.refresh();
  }

  // Checks and removals, one provider at a time.
  const results = reactive<Record<string, SecretProviderTestResult>>({});
  const check = useMutation((api, provider: SecretProviderConfig) =>
    api.api.v1["secret-providers"]({ providerId: provider.id }).test.post()
  );
  async function test(provider: SecretProviderConfig) {
    const result = await check.run(provider);
    if (result) results[provider.id] = result;
  }
  const removing = ref<SecretProviderConfig>();
  const removal = useMutation((api, provider: SecretProviderConfig) =>
    api.api.v1["secret-providers"]({ providerId: provider.id }).delete()
  );
  async function remove() {
    if (!removing.value) return;
    const done = await removal.run(removing.value);
    if (!done) return;
    removing.value = undefined;
    void providers.refresh();
  }

  // Bindings of the selected provider.
  const selected = ref<SecretProviderConfig>();
  const bindings = useApiData(
    () => `secret-provider-bindings:${selected.value?.id ?? "none"}`,
    async api =>
      selected.value
        ? api.api.v1["secret-providers"]({ providerId: selected.value.id }).bindings.get()
        : { data: { items: [] }, error: null }
  );
  const bindForm = reactive({
    projectId: "",
    environmentId: "",
    path: "",
    mount: "",
    workspace: "",
    slug: "",
    project: "",
    config: "",
  });
  const environments = useApiData(
    () => `environments:${bindForm.projectId || "none"}`,
    async api =>
      bindForm.projectId
        ? api.api.v1.projects({ projectId: bindForm.projectId }).environments.get()
        : { data: { items: [] }, error: null }
  );
  const binding = useMutation((api, provider: SecretProviderConfig) =>
    api.api.v1["secret-providers"]({ providerId: provider.id }).bindings.post({
      projectId: bindForm.projectId,
      ...(bindForm.environmentId ? { environmentId: bindForm.environmentId } : {}),
      scope: scopeOf(provider.kind),
    })
  );
  const unbinding = useMutation((api, provider: SecretProviderConfig, bindingId: string) =>
    api.api.v1["secret-providers"]({ providerId: provider.id }).bindings({ bindingId }).delete()
  );
  const projectName = (id: string) => projects.data.value?.items.find(project => project.id === id)?.slug ?? id;

  function scopeOf(kind: SecretProviderConfig["kind"]): SecretProviderScope {
    switch (kind) {
      case "vault":
        return { kind, path: bindForm.path.trim(), ...(bindForm.mount.trim() ? { mount: bindForm.mount.trim() } : {}) };
      case "infisical":
        return {
          kind,
          projectId: bindForm.workspace.trim(),
          environment: bindForm.slug.trim(),
          ...(bindForm.path.trim() ? { path: bindForm.path.trim() } : {}),
        };
      case "doppler":
        return { kind, project: bindForm.project.trim(), config: bindForm.config.trim() };
      case "builtin":
        return { kind };
    }
  }

  async function bind() {
    const provider = selected.value;
    if (!provider) return;
    const created = await binding.run(provider);
    if (!created) return;
    Object.assign(bindForm, { path: "", mount: "", workspace: "", slug: "", project: "", config: "" });
    void bindings.refresh();
  }

  async function unbind(bindingId: string) {
    const provider = selected.value;
    if (!provider) return;
    const done = await unbinding.run(provider, bindingId);
    if (done) void bindings.refresh();
  }

  const scopeText = (scope: SecretProviderScope) =>
    Object.entries(scope)
      .filter(([key]) => key !== "kind")
      .map(([key, value]) => `${key}=${value}`)
      .join(" ");
  const projectOptions = computed(() => [
    { value: "", label: "Choose a project" },
    ...(projects.data.value?.items ?? []).map(project => ({ value: project.id, label: project.slug })),
  ]);
  const environmentOptions = computed(() => [
    { value: "", label: "Every environment" },
    ...(environments.data.value?.items ?? []).map(environment => ({ value: environment.id, label: environment.slug })),
  ]);
</script>

<template>
  <div class="space-y-6">
    <AppPageHeader title="Settings">
      <template #actions>
        <AppRefreshButton :pending="providers.pending.value" @refresh="providers.refresh()" />
        <UiButton v-if="canManage" size="sm" @click="adding = true"><Plus /> Add provider</UiButton>
      </template>
    </AppPageHeader>
    <OpsSectionNav label="Settings" :links="SETTINGS_SECTIONS" />

    <OpsDialog
      v-model:open="adding"
      title="Add a secret provider"
      description="Its credentials are stored encrypted with the instance key and never shown again."
    >
      <form id="add-provider" class="space-y-4" @submit.prevent="submit">
        <OpsField id="provider-name" label="Name" hint="What variables and the CLI call it.">
          <UiInput id="provider-name" v-model="form.name" required :maxlength="100" placeholder="vault-prod" />
        </OpsField>
        <OpsField id="provider-kind" label="Kind">
          <OpsSelect id="provider-kind" v-model="form.kind" :options="KINDS" />
        </OpsField>
        <OpsField
          id="provider-url"
          :label="form.kind === 'vault' ? 'Address' : form.kind === 'infisical' ? 'Site URL' : 'API URL'"
          :optional="form.kind !== 'vault'"
          :hint="
            form.kind === 'infisical'
              ? 'Default https://app.infisical.com.'
              : form.kind === 'doppler'
                ? 'Default https://api.doppler.com.'
                : undefined
          "
        >
          <UiInput id="provider-url" v-model="form.url" type="url" :required="form.kind === 'vault'" />
        </OpsField>
        <template v-if="form.kind === 'vault'">
          <OpsField id="provider-namespace" label="Namespace" optional>
            <UiInput id="provider-namespace" v-model="form.namespace" />
          </OpsField>
          <OpsField id="provider-auth" label="Authentication">
            <OpsSelect
              id="provider-auth"
              v-model="form.vaultAuth"
              :options="[
                { value: 'token', label: 'Token' },
                { value: 'approle', label: 'AppRole' },
              ]"
            />
          </OpsField>
          <OpsField v-if="form.vaultAuth === 'approle'" id="provider-role" label="Role ID">
            <UiInput id="provider-role" v-model="form.roleId" required autocomplete="off" />
          </OpsField>
        </template>
        <OpsField v-if="form.kind === 'infisical'" id="provider-client" label="Client ID">
          <UiInput id="provider-client" v-model="form.clientId" required autocomplete="off" />
        </OpsField>
        <OpsField
          id="provider-credential"
          :label="
            form.kind === 'infisical'
              ? 'Client secret'
              : form.kind === 'vault' && form.vaultAuth === 'approle'
                ? 'Secret ID'
                : 'Token'
          "
        >
          <UiInput id="provider-credential" v-model="form.credential" type="password" required autocomplete="off" />
        </OpsField>
        <OpsFormError :failure="create.failure.value" />
      </form>
      <template #footer>
        <UiButton variant="outline" @click="adding = false">Cancel</UiButton>
        <UiButton type="submit" form="add-provider" :disabled="create.pending.value">Add provider</UiButton>
      </template>
    </OpsDialog>

    <AppConfirm
      :open="removing !== undefined"
      :title="`Remove ${removing?.name}?`"
      description="Its bindings go with it. Running deployments keep their frozen secrets; the next deployment of a variable that references it fails until it is replaced."
      action="Remove provider"
      destructive
      :pending="removal.pending.value"
      :failure="removal.failure.value"
      @update:open="open => (removing = open ? removing : undefined)"
      @confirm="remove"
    />

    <AppPanel
      title="Secret providers"
      description="Variables reference a secret by provider and key; the value is read at deploy time and frozen with the revision."
    >
      <AppListSkeleton v-if="providers.loading.value" :rows="2" />
      <AppErrorState
        v-else-if="providers.failure.value"
        :failure="providers.failure.value"
        :retrying="providers.pending.value"
        @retry="providers.refresh()"
      />
      <AppEmptyState v-else-if="!providers.data.value?.items.length" :icon="KeyRound" title="No secret provider">
        Secret variables are stored encrypted by NTAcorn. Add Vault, Infisical or Doppler to read them from there.
      </AppEmptyState>
      <ul v-else class="divide-y divide-slate-100" aria-label="Secret providers">
        <li
          v-for="provider in providers.data.value.items"
          :key="provider.id"
          class="flex flex-wrap items-center justify-between gap-3 px-4 py-3.5"
        >
          <div class="min-w-0">
            <div class="flex flex-wrap items-baseline gap-x-2.5">
              <span class="font-medium text-slate-950">{{ provider.name }}</span>
              <span class="text-xs text-slate-500">{{ provider.kind }}</span>
            </div>
            <p class="mt-0.5 truncate font-mono text-xs text-slate-600">{{ provider.endpoint ?? "-" }}</p>
            <p
              v-if="results[provider.id]"
              class="mt-1 text-xs"
              :class="results[provider.id]?.ok ? 'text-emerald-700' : 'text-red-700'"
              aria-live="polite"
            >
              {{
                results[provider.id]?.ok
                  ? "Credentials OK"
                  : results[provider.id]?.issues.map(issue => issue.message).join("; ")
              }}
            </p>
          </div>
          <div class="flex items-center gap-2">
            <!-- L9: only owners read the bindings (manageInstance). -->
            <UiButton v-if="canManage" variant="outline" size="sm" @click="selected = provider">Bindings</UiButton>
            <UiButton
              v-if="canManage"
              variant="outline"
              size="sm"
              :disabled="check.pending.value"
              @click="test(provider)"
              >Test</UiButton
            >
            <UiButton v-if="canManage" variant="outline" size="sm" @click="removing = provider">Remove</UiButton>
          </div>
        </li>
      </ul>
      <OpsFormError :failure="check.failure.value" />
    </AppPanel>

    <AppPanel
      v-if="selected"
      :title="`Bindings of ${selected.name}`"
      description="Where the provider reads a project's secrets; an environment's own binding wins over the project's."
    >
      <AppListSkeleton v-if="bindings.loading.value" :rows="1" />
      <ul v-else-if="bindings.data.value?.items.length" class="divide-y divide-slate-100" aria-label="Bindings">
        <li
          v-for="entry in bindings.data.value.items"
          :key="entry.id"
          class="flex items-center justify-between gap-3 px-4 py-3"
        >
          <span class="text-[0.8125rem] text-slate-800">
            {{ projectName(entry.projectId) }}
            <span class="text-slate-500">{{ entry.environmentId ? "one environment" : "every environment" }}</span>
            <span class="ml-2 font-mono text-xs text-slate-600">{{ scopeText(entry.scope) }}</span>
          </span>
          <UiButton
            v-if="canManage"
            variant="outline"
            size="sm"
            :disabled="unbinding.pending.value"
            @click="unbind(entry.id)"
            >Unbind</UiButton
          >
        </li>
      </ul>
      <p v-else class="px-4 py-3 text-[0.8125rem] text-slate-600">Not bound to any project yet.</p>

      <form
        v-if="canManage"
        class="grid gap-4 border-t border-slate-100 px-4 py-4 sm:grid-cols-2"
        @submit.prevent="bind"
      >
        <OpsField id="bind-project" label="Project">
          <OpsSelect id="bind-project" v-model="bindForm.projectId" :options="projectOptions" required />
        </OpsField>
        <OpsField id="bind-environment" label="Environment">
          <OpsSelect id="bind-environment" v-model="bindForm.environmentId" :options="environmentOptions" />
        </OpsField>
        <template v-if="selected.kind === 'vault'">
          <OpsField id="bind-path" label="Path" hint="Below the KV mount, e.g. shop/production.">
            <UiInput id="bind-path" v-model="bindForm.path" required />
          </OpsField>
          <OpsField id="bind-mount" label="KV mount" optional hint="Default secret.">
            <UiInput id="bind-mount" v-model="bindForm.mount" />
          </OpsField>
        </template>
        <template v-else-if="selected.kind === 'infisical'">
          <OpsField id="bind-workspace" label="Infisical project ID">
            <UiInput id="bind-workspace" v-model="bindForm.workspace" required />
          </OpsField>
          <OpsField id="bind-slug" label="Infisical environment" hint="Its slug: dev, staging, prod.">
            <UiInput id="bind-slug" v-model="bindForm.slug" required />
          </OpsField>
          <OpsField id="bind-folder" label="Folder" optional hint="Default /.">
            <UiInput id="bind-folder" v-model="bindForm.path" placeholder="/" />
          </OpsField>
        </template>
        <template v-else-if="selected.kind === 'doppler'">
          <OpsField id="bind-doppler-project" label="Doppler project">
            <UiInput id="bind-doppler-project" v-model="bindForm.project" required />
          </OpsField>
          <OpsField id="bind-config" label="Config">
            <UiInput id="bind-config" v-model="bindForm.config" required placeholder="prd" />
          </OpsField>
        </template>
        <div class="flex items-end sm:col-span-2">
          <UiButton type="submit" size="sm" :disabled="binding.pending.value || !bindForm.projectId">Bind</UiButton>
        </div>
        <div class="sm:col-span-2">
          <OpsFormError :failure="binding.failure.value ?? unbinding.failure.value" />
        </div>
      </form>
    </AppPanel>
  </div>
</template>
