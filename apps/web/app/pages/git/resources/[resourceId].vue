<script setup lang="ts">
  import { GitBranch, Link2, Plus, Trash2 } from "@lucide/vue";
  import type { DeployTrigger, TriggerKind } from "@neotamia/ntacorn-contracts";
  import { isUnlinked, repositoryUrl } from "~/lib/git";

  // The repository of one resource and the triggers that deploy it on push (spec M3 2): create,
  // enable or disable, delete. A trigger deploys the resource's own environment (deviation 66).
  const route = useRoute();
  const resourceId = computed(() => String(route.params.resourceId));

  const resource = useApiData(
    () => `resource:${resourceId.value}`,
    api => api.api.v1.resources({ resourceId: resourceId.value }).get()
  );
  const link = useApiData(
    () => `resource:${resourceId.value}:repository`,
    api => api.api.v1.resources({ resourceId: resourceId.value }).repository.get()
  );
  const triggers = useApiData(
    () => `resource:${resourceId.value}:triggers`,
    api => api.api.v1.resources({ resourceId: resourceId.value }).triggers.get()
  );
  const installations = useApiData("git:installations", api => api.api.v1.git.installations.get());
  const unlinked = computed(() => isUnlinked(link.failure.value));
  const title = computed(() => resource.data.value?.name ?? "Resource");
  useHead({ title: computed(() => `Triggers of ${title.value}`) });

  const canLink = useCan("manageGit", "RepositoryLink");
  const canManage = useCan("manage", () => ({ type: "Trigger" as const, id: resourceId.value }));
  const sorted = computed(() =>
    (triggers.data.value?.items ?? []).toSorted(
      (a, b) => Number(a.kind === "tag") - Number(b.kind === "tag") || a.pattern.localeCompare(b.pattern)
    )
  );

  const linking = ref(false);

  const adding = ref(false);
  const form = reactive({ kind: "branch" as TriggerKind, pattern: "", requireCiPass: true });
  const create = useMutation(api =>
    api.api.v1.resources({ resourceId: resourceId.value }).triggers.post({
      kind: form.kind,
      pattern: form.pattern.trim(),
      requireCiPass: form.requireCiPass,
    })
  );
  function openAdd() {
    Object.assign(form, { kind: "branch", pattern: "", requireCiPass: true });
    create.reset();
    adding.value = true;
  }
  async function submit() {
    const result = await create.run();
    if (!result) return;
    adding.value = false;
    void triggers.refresh();
  }

  const toggle = useMutation((api, trigger: DeployTrigger, enabled: boolean) =>
    api.api.v1.triggers({ triggerId: trigger.id }).patch({ enabled })
  );
  async function setEnabled(trigger: DeployTrigger, enabled: boolean) {
    if (await toggle.run(trigger, enabled)) void triggers.refresh();
  }

  const doomed = ref<DeployTrigger>();
  const removing = ref(false);
  const removal = useMutation((api, triggerId: string) => api.api.v1.triggers({ triggerId }).delete());
  function openRemove(trigger: DeployTrigger) {
    doomed.value = trigger;
    removal.reset();
    removing.value = true;
  }
  async function remove() {
    const triggerId = doomed.value?.id;
    if (!triggerId) return;
    if (!(await removal.run(triggerId))) return;
    removing.value = false;
    void triggers.refresh();
  }

  const KINDS: { value: TriggerKind; label: string }[] = [
    { value: "branch", label: "Branch" },
    { value: "tag", label: "Tag" },
  ];
</script>

<template>
  <div class="space-y-6">
    <AppBreadcrumbs
      :items="[{ label: 'Git', to: '/git' }, { label: 'Repository links', to: '/git/repositories' }, { label: title }]"
    />
    <AppPanel v-if="resource.failure.value">
      <AppErrorState :failure="resource.failure.value" :retrying="resource.pending.value" @retry="resource.refresh()" />
    </AppPanel>
    <template v-else>
      <AppPageHeader :title="`Triggers of ${title}`">
        <NuxtLink :to="`/resources/${resourceId}`" class="text-[0.8125rem] underline underline-offset-4"
          >Open the resource</NuxtLink
        >
      </AppPageHeader>

      <AppPanel title="Repository">
        <template v-if="canLink && (link.data.value || unlinked)" #actions>
          <UiButton variant="outline" size="sm" @click="linking = true"
            ><Link2 /> {{ unlinked ? "Link" : "Change" }}</UiButton
          >
        </template>
        <AppListSkeleton v-if="link.loading.value" :rows="1" />
        <p v-else-if="unlinked" class="px-4 py-3.5 text-[0.8125rem] text-slate-600">
          Not linked: triggers deploy only once the resource builds from a repository.
        </p>
        <AppErrorState
          v-else-if="link.failure.value"
          :failure="link.failure.value"
          :retrying="link.pending.value"
          @retry="link.refresh()"
        />
        <p v-else-if="link.data.value" class="px-4 py-3.5 text-[0.8125rem]">
          <a
            :href="repositoryUrl(link.data.value)"
            target="_blank"
            rel="noopener noreferrer"
            class="font-mono font-medium text-slate-950 underline-offset-4 hover:underline"
            >{{ link.data.value.owner }}/{{ link.data.value.repo }}</a
          >
          <span class="text-slate-500"> default branch </span>
          <span class="font-mono">{{ link.data.value.defaultBranch }}</span>
        </p>
      </AppPanel>

      <AppPanel title="Triggers" description="Branches and tags whose pushes deploy this resource's environment.">
        <template v-if="canManage" #actions>
          <UiButton size="sm" @click="openAdd"><Plus /> Add trigger</UiButton>
        </template>
        <AppListSkeleton v-if="triggers.loading.value" :rows="2" />
        <AppErrorState
          v-else-if="triggers.failure.value"
          :failure="triggers.failure.value"
          :retrying="triggers.pending.value"
          @retry="triggers.refresh()"
        />
        <AppEmptyState v-else-if="sorted.length === 0" :icon="GitBranch" title="No triggers">
          Without a trigger, pushes to the repository deploy nothing.
        </AppEmptyState>
        <ul v-else class="divide-y divide-slate-100" aria-label="Triggers">
          <li
            v-for="trigger in sorted"
            :key="trigger.id"
            class="grid gap-x-6 gap-y-2 px-4 py-3 sm:grid-cols-[4rem_minmax(0,1fr)_auto] sm:items-center"
          >
            <span class="text-xs text-slate-500">{{ trigger.kind }}</span>
            <div class="min-w-0">
              <span class="font-mono text-[0.8125rem] font-medium break-all text-slate-950">{{ trigger.pattern }}</span>
              <p class="text-xs text-slate-600">
                {{ trigger.requireCiPass ? "waits for the CI" : "ignores the CI" }}
              </p>
            </div>
            <div class="flex items-center gap-3">
              <label class="flex items-center gap-2 text-xs text-slate-700">
                <input
                  type="checkbox"
                  class="size-4 accent-slate-900"
                  :checked="trigger.enabled"
                  :disabled="!canManage || toggle.pending.value"
                  :aria-label="`Trigger ${trigger.pattern} enabled`"
                  @change="setEnabled(trigger, ($event.target as HTMLInputElement).checked)"
                />
                enabled
              </label>
              <UiButton
                v-if="canManage"
                variant="danger"
                size="icon"
                :aria-label="`Delete trigger ${trigger.pattern}`"
                @click="openRemove(trigger)"
                ><Trash2
              /></UiButton>
            </div>
          </li>
        </ul>
        <div v-if="toggle.failure.value" class="px-4 pb-3"><OpsFormError :failure="toggle.failure.value" /></div>
      </AppPanel>
    </template>

    <OpsRepositoryLinkDialog
      v-model:open="linking"
      :resource-id="resourceId"
      :resource-name="title"
      :installations="installations.data.value?.items ?? []"
      :current="link.data.value ?? undefined"
      @linked="link.refresh()"
    />

    <OpsDialog v-model:open="adding" title="Add a trigger" description="Glob patterns: * stops at /, ** does not.">
      <form id="add-trigger" class="space-y-4" @submit.prevent="submit">
        <OpsField id="trigger-kind" label="On">
          <OpsSelect id="trigger-kind" v-model="form.kind" :options="KINDS" />
        </OpsField>
        <OpsField id="trigger-pattern" label="Pattern" hint="main, release/*, v*...">
          <UiInput id="trigger-pattern" v-model="form.pattern" required :maxlength="255" placeholder="main" />
        </OpsField>
        <label class="flex items-center gap-2 text-[0.8125rem] text-slate-800">
          <input v-model="form.requireCiPass" type="checkbox" class="size-4 accent-slate-900" />
          Wait for the CI to pass
        </label>
        <OpsFormError :failure="create.failure.value" />
      </form>
      <template #footer>
        <UiButton variant="outline" @click="adding = false">Cancel</UiButton>
        <UiButton type="submit" form="add-trigger" :disabled="create.pending.value">Add trigger</UiButton>
      </template>
    </OpsDialog>

    <AppConfirm
      v-model:open="removing"
      :title="`Delete the trigger ${doomed?.pattern ?? ''}?`"
      description="Matching pushes stop deploying this resource."
      action="Delete trigger"
      destructive
      :pending="removal.pending.value"
      :failure="removal.failure.value"
      @confirm="remove"
    />
  </div>
</template>
