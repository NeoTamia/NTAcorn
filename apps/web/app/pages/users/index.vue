<script setup lang="ts">
  import { ShieldCheck, Trash2, Users } from "@lucide/vue";
  import type { OrganizationRole, User } from "@neotamia/ntacorn-contracts";
  import { ORGANIZATION_ROLE_OPTIONS, USER_SECTIONS, projectRoleLabel } from "~/lib/ops/users";

  // Members of the organization (spec M4 2): their organization role, a link to their project
  // roles, removal. The last owner can be neither demoted nor removed: the API refuses it.
  useHead({ title: "Users" });

  const users = useApiData("users", api => api.api.v1.users.get());
  const me = useApiData("users:me", api => api.api.v1.users.me.get());
  const canManage = useCan("manageUsers", "Membership");
  const sorted = computed(() => (users.data.value?.items ?? []).toSorted((a, b) => a.name.localeCompare(b.name)));

  const change = useMutation((api, user: User, role: OrganizationRole) =>
    api.api.v1.users({ userId: user.id }).patch({ role })
  );
  async function setRole(user: User, role: OrganizationRole) {
    if (role === user.role) return;
    await change.run(user, role);
    // Refused or not, the list shows the role the API holds.
    void users.refresh();
  }

  const doomed = ref<User>();
  const removing = ref(false);
  const removal = useMutation((api, userId: string) => api.api.v1.users({ userId }).delete());
  function openRemove(user: User) {
    doomed.value = user;
    removal.reset();
    removing.value = true;
  }
  async function remove() {
    const userId = doomed.value?.id;
    if (!userId) return;
    if (!(await removal.run(userId))) return;
    removing.value = false;
    void users.refresh();
  }
</script>

<template>
  <div class="space-y-6">
    <AppPageHeader title="Users">
      <span v-if="users.data.value">{{ sorted.length }} {{ sorted.length === 1 ? "member" : "members" }}</span>
      <template #actions><AppRefreshButton :pending="users.pending.value" @refresh="users.refresh()" /></template>
    </AppPageHeader>
    <OpsSectionNav label="Users" :links="USER_SECTIONS" />

    <AppPanel>
      <AppListSkeleton v-if="users.loading.value" :rows="3" />
      <AppErrorState
        v-else-if="users.failure.value"
        :failure="users.failure.value"
        :retrying="users.pending.value"
        @retry="users.refresh()"
      />
      <AppEmptyState v-else-if="sorted.length === 0" :icon="Users" title="No members yet">
        Invite people from the Invitations tab.
      </AppEmptyState>
      <ul v-else class="divide-y divide-slate-100" aria-label="Members">
        <li
          v-for="user in sorted"
          :key="user.id"
          class="grid gap-x-6 gap-y-2 px-4 py-3 md:grid-cols-[minmax(0,1fr)_10rem_auto] md:items-center"
        >
          <div class="min-w-0">
            <p class="flex flex-wrap items-center gap-2">
              <NuxtLink
                :to="`/users/${user.id}`"
                class="font-medium text-slate-950 underline-offset-4 hover:underline focus-visible:outline-2 focus-visible:outline-slate-900"
                >{{ user.name || user.email }}</NuxtLink
              >
              <span
                v-if="me.data.value?.user?.id === user.id"
                class="rounded border border-slate-200 px-1.5 text-[0.6875rem] leading-5 text-slate-600"
                >you</span
              >
              <span v-if="user.twoFactorEnabled" class="inline-flex items-center gap-1 text-xs text-emerald-700">
                <ShieldCheck aria-hidden="true" class="size-3.5" /> 2FA
              </span>
            </p>
            <p class="truncate text-xs text-slate-600">{{ user.email }}</p>
            <p v-if="user.projectRoles.length" class="mt-0.5 text-xs text-slate-500">
              {{ user.projectRoles.length }} project {{ user.projectRoles.length === 1 ? "role" : "roles" }}:
              {{ [...new Set(user.projectRoles.map(role => projectRoleLabel(role.role)))].join(", ") }}
            </p>
          </div>
          <div>
            <label :for="`role-${user.id}`" class="sr-only">Organization role of {{ user.name || user.email }}</label>
            <OpsSelect
              :id="`role-${user.id}`"
              :model-value="user.role"
              :options="ORGANIZATION_ROLE_OPTIONS"
              :disabled="!canManage || change.pending.value"
              @update:model-value="role => setRole(user, role)"
            />
          </div>
          <div class="flex items-center gap-2">
            <UiButton as-child variant="ghost" size="sm">
              <NuxtLink :to="`/users/${user.id}`">Project roles</NuxtLink>
            </UiButton>
            <UiButton
              v-if="canManage"
              variant="danger"
              size="icon"
              :aria-label="`Remove ${user.name || user.email}`"
              @click="openRemove(user)"
              ><Trash2
            /></UiButton>
          </div>
        </li>
      </ul>
      <div v-if="change.failure.value" class="px-4 pb-3"><OpsFormError :failure="change.failure.value" /></div>
    </AppPanel>

    <AppConfirm
      v-model:open="removing"
      :title="`Remove ${doomed?.name || doomed?.email || 'this member'}?`"
      description="Their membership and project roles go: they lose access to this organization. The audit log keeps what they did."
      action="Remove member"
      destructive
      :pending="removal.pending.value"
      :failure="removal.failure.value"
      @confirm="remove"
    />
  </div>
</template>
