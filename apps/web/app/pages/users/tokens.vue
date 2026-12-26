<script setup lang="ts">
  import { KeyRound, Plus, Trash2 } from "@lucide/vue";
  import {
    CAPABILITIES,
    type ApiToken,
    type ApiTokenScope,
    type CreateApiTokenResult,
  } from "@neotamia/ntacorn-contracts";
  import { useAction } from "~/lib/ops/action";
  import { USER_SECTIONS } from "~/lib/ops/users";

  // Personal API tokens of the signed-in user (M4-C): for the CLI and scripts. The secret is shown
  // once at creation; NTAcorn keeps its SHA-256 and a short prefix to recognise it.
  useHead({ title: "API tokens" });

  const tokens = useApiData("tokens", api => api.api.v1.tokens.get());
  const sorted = computed(() =>
    (tokens.data.value?.items ?? []).toSorted((a, b) => b.createdAt.getTime() - a.createdAt.getTime())
  );

  const EXPIRIES = [
    { value: "30", label: "30 days" },
    { value: "90", label: "90 days" },
    { value: "365", label: "1 year" },
    { value: "never", label: "Never" },
  ];
  const CAPABILITY_LABELS: Record<(typeof CAPABILITIES)[number], string> = {
    read: "Read everything it may see",
    deploy: "Deploy, restart, stop",
    manage: "Manage projects, environments, resources",
    manageServers: "Manage servers",
    manageGit: "Manage the GitHub App and links",
    terminal: "Open terminals",
    manageUsers: "Manage users and invitations",
    manageInstance: "Change the instance settings",
  };

  const creating = ref(false);
  const form = reactive({ name: "", full: true, scopes: ["read"] as ApiTokenScope[], expiry: "90" });
  const created = ref<CreateApiTokenResult>();
  const create = useAction();
  function openCreate() {
    Object.assign(form, { name: "", full: true, scopes: ["read"], expiry: "90" });
    created.value = undefined;
    create.reset();
    creating.value = true;
  }
  async function submit() {
    const days = form.expiry === "never" ? undefined : Number(form.expiry);
    const result = await create.run(api =>
      api.api.v1.tokens.post({
        name: form.name.trim(),
        scopes: form.full ? ["*"] : form.scopes,
        ...(days ? { expiresAt: new Date(Date.now() + days * 86_400_000).toISOString() } : {}),
      })
    );
    if (!result) return;
    created.value = result;
    void tokens.refresh();
  }
  // The secret leaves memory with the dialog.
  watch(creating, open => {
    if (!open) created.value = undefined;
  });

  const scopesLabel = (token: ApiToken) =>
    token.scopes.includes("*") ? "everything you may do" : token.scopes.join(", ");

  const doomed = ref<ApiToken>();
  const revoking = ref(false);
  const revocation = useAction();
  function openRevoke(token: ApiToken) {
    doomed.value = token;
    revocation.reset();
    revoking.value = true;
  }
  async function revoke() {
    const tokenId = doomed.value?.id;
    if (!tokenId) return;
    if (!(await revocation.run(api => api.api.v1.tokens({ tokenId }).delete()))) return;
    revoking.value = false;
    void tokens.refresh();
  }
</script>

<template>
  <div class="space-y-6">
    <AppPageHeader title="Users">
      <span>Your personal API tokens, for the CLI and scripts</span>
      <template #actions>
        <AppRefreshButton :pending="tokens.pending.value" @refresh="tokens.refresh()" />
        <UiButton size="sm" @click="openCreate"><Plus /> Create token</UiButton>
      </template>
    </AppPageHeader>
    <OpsSectionNav label="Users" :links="USER_SECTIONS" />

    <AppPanel>
      <AppListSkeleton v-if="tokens.loading.value" :rows="2" />
      <AppErrorState
        v-else-if="tokens.failure.value"
        :failure="tokens.failure.value"
        :retrying="tokens.pending.value"
        @retry="tokens.refresh()"
      />
      <AppEmptyState v-else-if="sorted.length === 0" :icon="KeyRound" title="No API tokens" command="acorn login">
        The CLI asks for one through the browser; scripts can use a token created here.
      </AppEmptyState>
      <ul v-else class="divide-y divide-slate-100" aria-label="API tokens">
        <li
          v-for="token in sorted"
          :key="token.id"
          class="grid gap-x-6 gap-y-1.5 px-4 py-3 md:grid-cols-[minmax(0,1fr)_9rem_9rem_auto] md:items-center"
        >
          <div class="min-w-0">
            <p class="font-medium text-slate-950">{{ token.name }}</p>
            <p class="truncate text-xs text-slate-600">
              <span class="font-mono">{{ token.prefix }}...</span> {{ scopesLabel(token) }}
            </p>
          </div>
          <span class="text-xs text-slate-600">
            <template v-if="token.lastUsedAt">used <AppTime :value="token.lastUsedAt" /></template>
            <template v-else>never used</template>
          </span>
          <span class="text-xs text-slate-600">
            <template v-if="token.expiresAt">expires <AppTime :value="token.expiresAt" /></template>
            <template v-else>no expiry</template>
          </span>
          <UiButton variant="danger" size="sm" :aria-label="`Revoke ${token.name}`" @click="openRevoke(token)"
            ><Trash2 /> Revoke</UiButton
          >
        </li>
      </ul>
    </AppPanel>

    <OpsDialog
      v-model:open="creating"
      :title="created ? `Token ${created.token.name}` : 'Create an API token'"
      :description="created ? 'Use it as Authorization: Bearer <token>.' : 'It acts as you, narrowed to its scopes.'"
    >
      <div v-if="created" class="space-y-3">
        <OpsOneTimeSecret label="API token" :value="created.secret" />
      </div>
      <form v-else id="create-token" class="space-y-4" @submit.prevent="submit">
        <OpsField id="token-name" label="Name" hint="Where it is used: laptop, CI...">
          <UiInput id="token-name" v-model="form.name" required :maxlength="100" />
        </OpsField>
        <OpsField id="token-expiry" label="Expires after">
          <OpsSelect id="token-expiry" v-model="form.expiry" :options="EXPIRIES" />
        </OpsField>
        <fieldset class="space-y-2">
          <legend class="text-[0.8125rem] font-medium text-slate-800">Scopes</legend>
          <label class="flex items-center gap-2 text-[0.8125rem] text-slate-800">
            <input v-model="form.full" type="radio" :value="true" name="token-scope" class="size-4 accent-slate-900" />
            Everything I may do
          </label>
          <label class="flex items-center gap-2 text-[0.8125rem] text-slate-800">
            <input v-model="form.full" type="radio" :value="false" name="token-scope" class="size-4 accent-slate-900" />
            Only these capabilities
          </label>
          <div v-if="!form.full" class="grid gap-1.5 pl-6 sm:grid-cols-2">
            <label
              v-for="capability in CAPABILITIES"
              :key="capability"
              class="flex items-center gap-2 text-xs text-slate-700"
            >
              <input v-model="form.scopes" type="checkbox" :value="capability" class="size-4 accent-slate-900" />
              {{ CAPABILITY_LABELS[capability] }}
            </label>
          </div>
        </fieldset>
        <OpsFormError :failure="create.failure.value" />
      </form>
      <template #footer>
        <UiButton v-if="created" variant="outline" @click="creating = false">Done</UiButton>
        <template v-else>
          <UiButton variant="outline" @click="creating = false">Cancel</UiButton>
          <UiButton
            type="submit"
            form="create-token"
            :disabled="create.pending.value || (!form.full && form.scopes.length === 0)"
            >Create token</UiButton
          >
        </template>
      </template>
    </OpsDialog>

    <OpsConfirmDialog
      v-model:open="revoking"
      :title="`Revoke ${doomed?.name ?? 'this token'}?`"
      confirm-label="Revoke token"
      :pending="revocation.pending.value"
      :failure="revocation.failure.value"
      @confirm="revoke"
    >
      Anything using it is refused from now on.
    </OpsConfirmDialog>
  </div>
</template>
