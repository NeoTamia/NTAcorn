<script setup lang="ts">
  import { Pencil, Plus, Settings2 } from "@lucide/vue";
  import type { Environment, Resource } from "@neotamia/ntacorn-contracts";
  import { TabsContent } from "reka-ui";
  import { projectSubject, subjectIn } from "~/lib/authz";

  const route = useRoute();
  const projectId = computed(() => String(route.params.projectId));

  const project = useApiData(
    () => `project:${projectId.value}`,
    api => api.api.v1.projects({ projectId: projectId.value }).get()
  );
  const environments = useApiData(
    () => `project:${projectId.value}:environments`,
    api => api.api.v1.projects({ projectId: projectId.value }).environments.get()
  );

  // Permanent environments first, production leading, then previews (M3).
  const sortedEnvironments = computed(() =>
    (environments.data.value?.items ?? []).toSorted(
      (a, b) =>
        Number(a.kind === "preview") - Number(b.kind === "preview") ||
        Number(b.slug === "production") - Number(a.slug === "production") ||
        a.name.localeCompare(b.name)
    )
  );
  const tabs = computed(() =>
    sortedEnvironments.value.map(environment => ({ value: environment.slug, label: environment.name }))
  );

  const title = computed(() => project.data.value?.name ?? "Project");
  useHead({ title });

  const canManageProject = useCan("manage", () => projectSubject("Project", projectId.value, projectId.value));
  const canCreateEnvironment = useCan("manage", () => projectSubject("Environment", projectId.value));
  const editOpen = ref(false);
  const environmentOpen = ref(false);
  const resourceOpen = ref(false);
  const resourceEnvironment = ref<Environment>();
  const { notify } = useToasts();

  function newResource(environment: Environment) {
    resourceEnvironment.value = environment;
    resourceOpen.value = true;
  }

  async function onProjectSaved() {
    await project.refresh();
    notify({ tone: "success", title: "Project saved" });
  }

  async function onEnvironmentCreated(environment: Environment) {
    await environments.refresh();
    notify({ tone: "success", title: `${environment.name} created` });
    await navigateTo({ query: { env: environment.slug } });
  }

  async function onResourceCreated(resource: Resource) {
    notify({ tone: "success", title: `${resource.name} created`, description: "Deploy it to start it." });
    await navigateTo(`/resources/${resource.id}`);
  }

  function refreshAll() {
    void project.refresh();
    void environments.refresh();
    void refreshNuxtData([
      ...sortedEnvironments.value.map(environment => `environment:${environment.id}:resources`),
      `project:${projectId.value}:preview-policy`,
      `project:${projectId.value}:previews`,
    ]);
  }
</script>

<template>
  <div class="space-y-6">
    <AppBreadcrumbs :items="[{ label: 'Projects', to: '/' }, { label: title }]" />

    <AppPanel v-if="project.failure.value">
      <AppErrorState :failure="project.failure.value" :retrying="project.pending.value" @retry="project.refresh()" />
    </AppPanel>

    <template v-else>
      <div v-if="project.loading.value" class="space-y-3" role="status" aria-label="Loading">
        <UiSkeleton class="h-6 w-48" />
        <UiSkeleton class="h-4 w-72 max-w-full" />
      </div>
      <AppPageHeader v-else-if="project.data.value" :title="project.data.value.name">
        <span class="font-mono text-xs">{{ project.data.value.slug }}</span>
        <AppStatusBadge kind="lifecycle" :status="project.data.value.status" />
        <span class="text-xs">Created <AppTime :value="project.data.value.createdAt" /></span>
        <p v-if="project.data.value.description" class="w-full max-w-prose text-sm leading-6 text-slate-700">
          {{ project.data.value.description }}
        </p>
        <template #actions>
          <AppRefreshButton :pending="project.pending.value || environments.pending.value" @refresh="refreshAll" />
          <UiButton v-if="canManageProject" variant="outline" size="sm" @click="editOpen = true"
            ><Pencil /> Edit</UiButton
          >
        </template>
      </AppPageHeader>

      <AppPanel
        v-if="project.data.value"
        title="Project defaults"
        description="Environments and resources inherit these unless they set their own."
      >
        <div class="space-y-4 px-4 py-4">
          <AppDefaults :defaults="project.data.value.defaults" inherits-from="instance" network />
          <p v-if="project.data.value.source" class="truncate font-mono text-xs text-slate-600">
            <span class="font-sans text-slate-500">Repository </span>{{ project.data.value.source.url
            }}<template v-if="project.data.value.source.ref">#{{ project.data.value.source.ref }}</template>
          </p>
        </div>
      </AppPanel>

      <AppProjectInstallations
        v-if="project.data.value"
        :project-id="projectId"
        :project-name="project.data.value.name"
      />

      <section aria-labelledby="environments-heading" class="space-y-3">
        <div class="flex flex-wrap items-center justify-between gap-2">
          <h2 id="environments-heading" class="text-sm font-semibold text-slate-950">Environments</h2>
          <UiButton
            v-if="canCreateEnvironment && project.data.value"
            variant="outline"
            size="sm"
            @click="environmentOpen = true"
          >
            <Plus /> New environment
          </UiButton>
        </div>
        <AppPanel v-if="environments.loading.value"><AppListSkeleton :rows="2" /></AppPanel>
        <AppPanel v-else-if="environments.failure.value">
          <AppErrorState
            :failure="environments.failure.value"
            :retrying="environments.pending.value"
            @retry="environments.refresh()"
          />
        </AppPanel>
        <AppPanel v-else-if="sortedEnvironments.length === 0">
          <AppEmptyState title="No environments" command="acorn env create <slug>">
            Every project starts with a production environment, so this one may still be in creation.
          </AppEmptyState>
        </AppPanel>
        <AppTabs v-else :tabs="tabs" query="env">
          <TabsContent
            v-for="environment in sortedEnvironments"
            :key="environment.id"
            :value="environment.slug"
            class="mt-4 space-y-4 focus-visible:outline-none"
          >
            <div class="flex flex-wrap items-center gap-x-3 gap-y-1.5 text-sm text-slate-600">
              <span class="font-mono text-xs">{{ environment.slug }}</span>
              <span class="text-xs">{{ environment.kind }}</span>
              <AppServerLink :server-id="environment.serverId" />
              <AppStatusBadge v-if="environment.status !== 'active'" kind="lifecycle" :status="environment.status" />
              <NuxtLink
                :to="`/environments/${environment.id}`"
                class="ml-auto inline-flex items-center gap-1.5 rounded-sm text-xs font-medium text-slate-700 hover:text-slate-950 focus-visible:outline-2 focus-visible:outline-slate-900"
              >
                <Settings2 aria-hidden="true" class="size-3.5" />
                Variables and settings
              </NuxtLink>
              <span v-if="environment.preview" class="font-mono text-xs">
                PR #{{ environment.preview.pullRequest }} {{ environment.preview.ref }}
              </span>
              <span v-if="environment.expiresAt" class="text-xs"
                >Expires <AppTime :value="environment.expiresAt"
              /></span>
            </div>
            <AppPanel title="Resources">
              <template v-if="environment.kind === 'permanent'" #actions>
                <AppCanManage :subject="subjectIn('Resource', environment)">
                  <UiButton variant="outline" size="sm" @click="newResource(environment)"
                    ><Plus /> New resource</UiButton
                  >
                </AppCanManage>
              </template>
              <AppResourceList :environment-id="environment.id" />
            </AppPanel>
            <AppPanel title="Environment defaults">
              <div class="px-4 py-4">
                <AppDefaults :defaults="environment.defaults" inherits-from="project" />
              </div>
            </AppPanel>
          </TabsContent>
        </AppTabs>
      </section>

      <section v-if="project.data.value" aria-labelledby="previews-heading" class="space-y-3">
        <h2 id="previews-heading" class="text-sm font-semibold text-slate-950">Pull request previews</h2>
        <AppProjectPreviews
          :project-id="project.data.value.id"
          :project-slug="project.data.value.slug"
          :environments="sortedEnvironments"
        />
      </section>

      <AppProjectForm v-model:open="editOpen" :project="project.data.value ?? undefined" @saved="onProjectSaved" />
      <AppEnvironmentForm v-model:open="environmentOpen" :project-id="projectId" @saved="onEnvironmentCreated" />
      <AppResourceForm
        v-model:open="resourceOpen"
        :environment-id="resourceEnvironment?.id"
        @saved="onResourceCreated"
      />
    </template>
  </div>
</template>
