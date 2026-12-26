<script setup lang="ts">
  import { Plus, X } from "@lucide/vue";
  import type { PrincipalProjectRole, Project, ProjectRoleName } from "@neotamia/ntacorn-contracts";
  import { PROJECT_ROLE_OPTIONS } from "~/lib/ops/users";

  // Project roles of a user or an invitation: one row per project, with the ABAC condition the UI
  // offers (spec M4 2: a deployer limited to previews). Other conditions set through the API are kept.
  const props = defineProps<{ projects: readonly Project[]; idPrefix: string; disabled?: boolean }>();
  const roles = defineModel<PrincipalProjectRole[]>({ required: true });

  const projectOptions = computed(() => props.projects.map(project => ({ value: project.id, label: project.name })));
  const unused = computed(() =>
    props.projects.filter(project => !roles.value.some(role => role.projectId === project.id))
  );

  function add() {
    const project = unused.value[0];
    if (project) roles.value = [...roles.value, { projectId: project.id, role: "viewer" }];
  }
  function update(index: number, patch: Partial<PrincipalProjectRole>) {
    roles.value = roles.value.map((role, at) => (at === index ? { ...role, ...patch } : role));
  }
  function setPreviewsOnly(index: number, on: boolean) {
    roles.value = roles.value.map((role, at) => {
      if (at !== index) return role;
      const conditions = {
        ...(role.conditions?.serverIds ? { serverIds: role.conditions.serverIds } : {}),
        ...(on ? { environmentKinds: ["preview" as const] } : {}),
      };
      const next: PrincipalProjectRole = { projectId: role.projectId, role: role.role };
      return Object.keys(conditions).length > 0 ? { ...next, conditions } : next;
    });
  }
  const previewsOnly = (role: PrincipalProjectRole) =>
    role.conditions?.environmentKinds?.length === 1 && role.conditions.environmentKinds[0] === "preview";
  function remove(index: number) {
    roles.value = roles.value.filter((_, at) => at !== index);
  }
</script>

<template>
  <div class="space-y-2">
    <p v-if="roles.length === 0" class="text-[0.8125rem] text-slate-600">No project role.</p>
    <ul v-else class="space-y-2" aria-label="Project roles">
      <li
        v-for="(role, index) in roles"
        :key="role.projectId"
        class="grid gap-2 rounded-md border border-slate-200 px-3 py-2.5 sm:grid-cols-[minmax(0,1fr)_10rem_auto] sm:items-center"
      >
        <div>
          <label :for="`${idPrefix}-project-${index}`" class="sr-only">Project</label>
          <OpsSelect
            :id="`${idPrefix}-project-${index}`"
            :model-value="role.projectId"
            :options="projectOptions"
            :disabled="disabled"
            @update:model-value="projectId => update(index, { projectId })"
          />
        </div>
        <div>
          <label :for="`${idPrefix}-role-${index}`" class="sr-only">Role</label>
          <OpsSelect
            :id="`${idPrefix}-role-${index}`"
            :model-value="role.role"
            :options="PROJECT_ROLE_OPTIONS"
            :disabled="disabled"
            @update:model-value="(value: ProjectRoleName) => update(index, { role: value })"
          />
        </div>
        <div class="flex items-center gap-3">
          <label class="flex items-center gap-1.5 text-xs text-slate-700">
            <input
              type="checkbox"
              class="size-4 accent-slate-900"
              :checked="previewsOnly(role)"
              :disabled="disabled"
              @change="setPreviewsOnly(index, ($event.target as HTMLInputElement).checked)"
            />
            previews only
          </label>
          <UiButton
            variant="ghost"
            size="icon"
            aria-label="Remove this project role"
            :disabled="disabled"
            @click="remove(index)"
            ><X
          /></UiButton>
        </div>
      </li>
    </ul>
    <UiButton type="button" variant="outline" size="sm" :disabled="disabled || unused.length === 0" @click="add"
      ><Plus /> Add a project</UiButton
    >
  </div>
</template>
