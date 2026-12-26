<script setup lang="ts">
  import type { PrincipalProjectRole } from "@neotamia/ntacorn-contracts";
  import { useAction } from "~/lib/ops/action";
  import { ORGANIZATION_ROLE_HINTS, organizationRoleLabel } from "~/lib/ops/users";

  // Project roles of one member (spec M4 2), replaced as a whole by PUT. An owner or admin already
  // has every project: their project roles only matter if they are demoted to member later.
  const route = useRoute();
  const userId = computed(() => String(route.params.userId));

  const user = useApiData(
    () => `user:${userId.value}`,
    api => api.api.v1.users({ userId: userId.value }).get()
  );
  const projectRoles = useApiData(
    () => `user:${userId.value}:project-roles`,
    api => api.api.v1.users({ userId: userId.value })["project-roles"].get()
  );
  const projects = useApiData("projects", api => api.api.v1.projects.get());
  const canManage = useCan("manageUsers", "Membership");

  const title = computed(() => user.data.value?.name || user.data.value?.email || "Member");
  useHead({ title });

  const draft = ref<PrincipalProjectRole[]>([]);
  watch(
    () => projectRoles.data.value,
    value => {
      draft.value = (value?.items ?? []).map(role => ({
        projectId: role.projectId,
        role: role.role,
        ...(role.conditions ? { conditions: role.conditions } : {}),
      }));
    },
    { immediate: true }
  );
  const save = useAction();
  const saved = ref(false);
  async function submit() {
    saved.value = false;
    const result = await save.run(api =>
      api.api.v1.users({ userId: userId.value })["project-roles"].put({ items: draft.value })
    );
    if (!result) return;
    saved.value = true;
    void projectRoles.refresh();
    void user.refresh();
  }
</script>

<template>
  <div class="space-y-6">
    <AppBreadcrumbs :items="[{ label: 'Users', to: '/users' }, { label: title }]" />
    <AppPanel v-if="user.failure.value">
      <AppErrorState :failure="user.failure.value" :retrying="user.pending.value" @retry="user.refresh()" />
    </AppPanel>
    <template v-else-if="user.data.value">
      <AppPageHeader :title="title">
        <span>{{ user.data.value.email }}</span>
        <span>{{ organizationRoleLabel(user.data.value.role) }}</span>
        <span>{{ user.data.value.twoFactorEnabled ? "2FA enabled" : "no second factor" }}</span>
      </AppPageHeader>
      <p class="text-[0.8125rem] text-slate-600">
        {{ organizationRoleLabel(user.data.value.role) }}: {{ ORGANIZATION_ROLE_HINTS[user.data.value.role] }}
      </p>

      <AppPanel
        title="Project roles"
        description="Project admin manages a project, deployer deploys it, viewer reads it."
      >
        <AppListSkeleton v-if="projectRoles.loading.value || projects.loading.value" :rows="2" />
        <AppErrorState
          v-else-if="projectRoles.failure.value"
          :failure="projectRoles.failure.value"
          :retrying="projectRoles.pending.value"
          @retry="projectRoles.refresh()"
        />
        <form v-else class="space-y-4 px-4 py-4" @submit.prevent="submit">
          <OpsProjectRolesEditor
            v-model="draft"
            id-prefix="member"
            :projects="projects.data.value?.items ?? []"
            :disabled="!canManage"
          />
          <OpsFormError :failure="save.failure.value" />
          <div v-if="canManage" class="flex items-center gap-3">
            <UiButton type="submit" :disabled="save.pending.value">Save project roles</UiButton>
            <span v-if="saved" role="status" class="text-[0.8125rem] text-emerald-700">Saved</span>
          </div>
        </form>
      </AppPanel>
    </template>
  </div>
</template>
