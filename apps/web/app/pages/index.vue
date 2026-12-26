<script setup lang="ts">
  import { FolderGit2, Plus } from "@lucide/vue";
  import type { Project } from "@neotamia/ntacorn-contracts";

  useHead({ title: "Projects" });

  const { data, failure, loading, pending, refresh } = useApiData("projects", api => api.api.v1.projects.get());
  const projects = computed(() => data.value?.items ?? []);
  const canCreate = useCan("manage", "Project");
  const createOpen = ref(false);

  async function onCreated(project: Project) {
    useToasts().notify({
      tone: "success",
      title: `${project.name} created`,
      description: "Its production environment is ready.",
    });
    await navigateTo(`/projects/${project.id}`);
  }
</script>

<template>
  <div class="space-y-6">
    <AppPageHeader title="Projects">
      <span v-if="data">{{ projects.length }} {{ projects.length === 1 ? "project" : "projects" }}</span>
      <template #actions>
        <AppRefreshButton :pending="pending" @refresh="refresh()" />
        <UiButton v-if="canCreate" size="sm" @click="createOpen = true"><Plus /> New project</UiButton>
      </template>
    </AppPageHeader>

    <AppPanel>
      <AppListSkeleton v-if="loading" :rows="4" />
      <AppErrorState v-else-if="failure" :failure="failure" :retrying="pending" @retry="refresh()" />
      <AppEmptyState
        v-else-if="projects.length === 0"
        :icon="FolderGit2"
        title="No projects yet"
        command="acorn project create <slug>"
      >
        A project groups the environments and resources of one application. Its production environment comes with it.
        <template v-if="canCreate" #actions>
          <UiButton size="sm" @click="createOpen = true"><Plus /> New project</UiButton>
        </template>
      </AppEmptyState>
      <ul v-else class="divide-y divide-slate-100" aria-label="Projects">
        <li v-for="project in projects" :key="project.id">
          <NuxtLink
            :to="`/projects/${project.id}`"
            class="group grid gap-x-6 gap-y-1 px-4 py-3.5 transition-colors duration-150 hover:bg-slate-50 focus-visible:bg-slate-50 focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-slate-900 sm:grid-cols-[minmax(0,1fr)_auto] sm:items-center"
          >
            <div class="min-w-0">
              <div class="flex flex-wrap items-baseline gap-x-2.5 gap-y-0.5">
                <span class="font-medium text-slate-950 group-hover:underline underline-offset-4">{{
                  project.name
                }}</span>
                <span class="font-mono text-xs text-slate-500">{{ project.slug }}</span>
                <AppStatusBadge v-if="project.status !== 'active'" kind="lifecycle" :status="project.status" />
              </div>
              <p v-if="project.description" class="mt-0.5 truncate text-[0.8125rem] text-slate-600">
                {{ project.description }}
              </p>
              <p v-if="project.source" class="mt-0.5 truncate font-mono text-xs text-slate-500">
                {{ project.source.url }}
              </p>
            </div>
            <span class="text-xs text-slate-500">Updated <AppTime :value="project.updatedAt" /></span>
          </NuxtLink>
        </li>
      </ul>
    </AppPanel>
    <AppProjectForm v-model:open="createOpen" @saved="onCreated" />
  </div>
</template>
