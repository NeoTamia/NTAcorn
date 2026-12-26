<script setup lang="ts">
  import { FolderGit2, Trash2 } from "@lucide/vue";
  import type { ProjectGitInstallation } from "@neotamia/ntacorn-contracts";

  // Repository access of a project (lot J7, security review M13, NTA-120): the installations of the
  // GitHub App whose repositories the project's admins may link. Owners and admins link any
  // repository the App reaches, and only they change this list; existing links stay when an
  // installation is removed from it.
  const props = defineProps<{ projectId: string; projectName: string }>();

  const allowed = useApiData(
    () => `project:${props.projectId}:git-installations`,
    api => api.api.v1.projects({ projectId: props.projectId }).git.installations.get()
  );
  const canManage = useCan("manageGit", "GitApp");
  const installations = useApiData("git:installations", api => api.api.v1.git.installations.get());

  const allowedIds = computed(() => new Set((allowed.data.value?.items ?? []).map(item => item.installationId)));
  const choices = computed(() =>
    (installations.data.value?.items ?? [])
      .filter(installation => !allowedIds.value.has(installation.installationId))
      .map(installation => ({
        value: String(installation.installationId),
        label: `${installation.accountLogin} (${installation.installationId})${installation.suspendedAt ? ", suspended" : ""}`,
      }))
  );
  const selected = ref("");
  watch(
    choices,
    list => {
      if (!list.some(choice => choice.value === selected.value)) selected.value = list[0]?.value ?? "";
    },
    { immediate: true }
  );

  const allow = useMutation((api, installationId: string) =>
    api.api.v1.projects({ projectId: props.projectId }).git.installations({ installationId }).put()
  );
  const deny = useMutation((api, installationId: string) =>
    api.api.v1.projects({ projectId: props.projectId }).git.installations({ installationId }).delete()
  );
  const { notify } = useToasts();

  async function submit() {
    if (!selected.value) return;
    const result = await allow.run(selected.value);
    if (!result) return;
    await allowed.refresh();
    notify({ tone: "success", title: `${result.accountLogin} allowed for ${props.projectName}` });
  }

  const removing = ref<ProjectGitInstallation>();
  const confirming = ref(false);
  function openRemove(item: ProjectGitInstallation) {
    removing.value = item;
    deny.reset();
    confirming.value = true;
  }
  async function confirmRemove() {
    const item = removing.value;
    if (!item || !(await deny.run(String(item.installationId)))) return;
    confirming.value = false;
    await allowed.refresh();
  }
</script>

<template>
  <AppPanel
    title="Repository access"
    description="Installations of the GitHub App whose repositories this project's admins may link. Owners and admins link any repository."
  >
    <AppListSkeleton v-if="allowed.loading.value" :rows="1" />
    <AppErrorState
      v-else-if="allowed.failure.value"
      :failure="allowed.failure.value"
      :retrying="allowed.pending.value"
      @retry="allowed.refresh()"
    />
    <template v-else>
      <AppEmptyState
        v-if="(allowed.data.value?.items ?? []).length === 0"
        :icon="FolderGit2"
        title="No installation allowed"
        command="acorn project installations allow <installation>"
      >
        Only owners and admins link repositories to this project's resources.
      </AppEmptyState>
      <ul v-else aria-label="Allowed installations" class="divide-y divide-slate-100">
        <li
          v-for="item in allowed.data.value?.items ?? []"
          :key="item.installationId"
          class="flex flex-wrap items-center justify-between gap-2 px-4 py-2.5"
        >
          <div class="min-w-0">
            <p class="text-[0.8125rem] font-medium text-slate-900">
              {{ item.accountLogin }}
              <span v-if="item.suspendedAt" class="ml-1 text-xs font-normal text-amber-700">suspended</span>
            </p>
            <p class="text-xs text-slate-500">
              {{ item.accountType }} · installation <span class="font-mono">{{ item.installationId }}</span> · allowed
              <AppTime :value="item.createdAt" />
            </p>
          </div>
          <UiButton
            v-if="canManage"
            variant="outline"
            size="sm"
            :aria-label="`Remove ${item.accountLogin}`"
            @click="openRemove(item)"
            ><Trash2 /> Remove</UiButton
          >
        </li>
      </ul>
      <form
        v-if="canManage && choices.length > 0"
        :id="`allow-installation-${projectId}`"
        class="flex flex-wrap items-end gap-2 border-t border-slate-100 px-4 py-3"
        @submit.prevent="submit"
      >
        <OpsField :id="`allow-installation-select-${projectId}`" label="Allow an installation" class="min-w-56">
          <OpsSelect :id="`allow-installation-select-${projectId}`" v-model="selected" :options="choices" required />
        </OpsField>
        <UiButton type="submit" variant="outline" size="sm" :disabled="allow.pending.value || !selected"
          >Allow</UiButton
        >
        <OpsFormError class="w-full" :failure="allow.failure.value" />
      </form>
    </template>
    <AppConfirm
      v-model:open="confirming"
      :title="`Remove ${removing?.accountLogin ?? 'the installation'}?`"
      description="The project's admins can no longer link its repositories. Resources already linked keep theirs."
      action="Remove"
      destructive
      :pending="deny.pending.value"
      :failure="deny.failure.value"
      @confirm="confirmRemove"
    />
  </AppPanel>
</template>
