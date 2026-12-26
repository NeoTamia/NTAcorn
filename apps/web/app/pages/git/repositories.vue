<script setup lang="ts">
  import { FolderGit2, GitBranch, Link2, Unlink } from "@lucide/vue";
  import type { RepositoryLink } from "@neotamia/ntacorn-contracts";
  import { toApiFailure } from "~/lib/api-error";
  import { isAppMissing, isUnlinked } from "~/lib/git";
  import { loadCatalog, type CatalogEntry } from "~/lib/ops/catalog";
  import { GIT_SECTIONS } from "~/lib/ops/git";

  // Every resource with its repository link (spec M3 2): link, relink, unlink, and the way to its
  // triggers. The API has no instance-wide listing of links, so the page asks each resource.
  useHead({ title: "Repository links" });

  const canManage = useCan("manageGit", "RepositoryLink");
  const installations = useApiData("git:installations", api => api.api.v1.git.installations.get());
  const appMissing = computed(() => isAppMissing(installations.failure.value));

  const rows = useApiData("git:links", async api => {
    const catalog = await loadCatalog(api);
    const items = await Promise.all(
      catalog.resources.map(async entry => {
        try {
          const { data, error } = await api.api.v1.resources({ resourceId: entry.resource.id }).repository.get();
          if (error) throw error;
          return { entry, link: data as RepositoryLink | null };
        } catch (error) {
          if (isUnlinked(toApiFailure(error))) return { entry, link: null };
          throw error;
        }
      })
    );
    return { data: { items }, error: null };
  });
  const items = computed(() => rows.data.value?.items ?? []);
  const linkedCount = computed(() => items.value.filter(item => item.link).length);

  const target = ref<{ entry: CatalogEntry; link: RepositoryLink | null }>();
  const linking = ref(false);
  function openLink(item: { entry: CatalogEntry; link: RepositoryLink | null }) {
    target.value = item;
    linking.value = true;
  }

  const unlinking = ref(false);
  const unlink = useMutation((api, resourceId: string) => api.api.v1.resources({ resourceId }).repository.delete());
  function openUnlink(item: { entry: CatalogEntry; link: RepositoryLink | null }) {
    target.value = item;
    unlink.reset();
    unlinking.value = true;
  }
  async function confirmUnlink() {
    const resourceId = target.value?.entry.resource.id;
    if (!resourceId) return;
    if (!(await unlink.run(resourceId))) return;
    unlinking.value = false;
    void rows.refresh();
  }
</script>

<template>
  <div class="space-y-6">
    <AppPageHeader title="Git">
      <span>Repository links: what each resource builds from</span>
      <template #actions>
        <AppRefreshButton :pending="rows.pending.value" @refresh="rows.refresh()" />
      </template>
    </AppPageHeader>
    <OpsSectionNav label="Git" :links="GIT_SECTIONS" />

    <AppPanel
      title="Resources"
      :description="rows.data.value ? `${linkedCount} of ${items.length} linked to a repository` : undefined"
    >
      <AppListSkeleton v-if="rows.loading.value" :rows="3" />
      <AppErrorState
        v-else-if="rows.failure.value"
        :failure="rows.failure.value"
        :retrying="rows.pending.value"
        @retry="rows.refresh()"
      />
      <AppEmptyState v-else-if="items.length === 0" :icon="FolderGit2" title="No resources yet">
        Resources appear here once a project has some; each can build from one repository.
      </AppEmptyState>
      <ul v-else class="divide-y divide-slate-100" aria-label="Repository links">
        <li
          v-for="item in items"
          :key="item.entry.resource.id"
          class="grid gap-x-6 gap-y-2 px-4 py-3 md:grid-cols-[minmax(0,1fr)_minmax(0,1fr)_auto] md:items-center"
        >
          <div class="min-w-0">
            <p class="font-medium text-slate-950">{{ item.entry.resource.name }}</p>
            <p class="truncate text-xs text-slate-500">
              {{ item.entry.project.name }} / {{ item.entry.environment.name }}
            </p>
          </div>
          <div class="min-w-0 text-[0.8125rem]">
            <template v-if="item.link">
              <span class="font-mono font-medium break-all text-slate-900"
                >{{ item.link.owner }}/{{ item.link.repo }}</span
              >
              <span v-if="item.link.path" class="font-mono text-xs text-slate-500"> /{{ item.link.path }}</span>
            </template>
            <span v-else class="text-slate-500">not linked</span>
          </div>
          <div class="flex flex-wrap items-center gap-2">
            <UiButton as-child variant="ghost" size="sm">
              <NuxtLink
                :to="`/git/resources/${item.entry.resource.id}`"
                :aria-label="`Triggers of ${item.entry.resource.name}`"
                ><GitBranch /> Triggers</NuxtLink
              >
            </UiButton>
            <template v-if="canManage && !appMissing">
              <UiButton
                variant="outline"
                size="sm"
                :aria-label="`${item.link ? 'Change the repository of' : 'Link'} ${item.entry.resource.name}`"
                @click="openLink(item)"
                ><Link2 /> {{ item.link ? "Change" : "Link" }}</UiButton
              >
              <UiButton
                v-if="item.link"
                variant="danger"
                size="sm"
                :aria-label="`Unlink ${item.entry.resource.name}`"
                @click="openUnlink(item)"
                ><Unlink /> Unlink</UiButton
              >
            </template>
          </div>
        </li>
      </ul>
    </AppPanel>

    <OpsRepositoryLinkDialog
      v-if="target"
      v-model:open="linking"
      :resource-id="target.entry.resource.id"
      :resource-name="target.entry.resource.name"
      :installations="installations.data.value?.items ?? []"
      :current="target.link ?? undefined"
      :project-id="target.entry.project.id"
      @linked="rows.refresh()"
    />
    <AppConfirm
      v-model:open="unlinking"
      :title="`Unlink ${target?.entry.resource.name ?? 'the resource'}?`"
      description="Pushes to the repository stop deploying it. Its current deployment keeps running."
      action="Unlink"
      destructive
      :pending="unlink.pending.value"
      :failure="unlink.failure.value"
      @confirm="confirmUnlink"
    />
  </div>
</template>
