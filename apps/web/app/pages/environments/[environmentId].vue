<script setup lang="ts">
  import { Pencil, Plus } from "@lucide/vue";
  import { unwrap } from "@neotamia/ntacorn-api-client";
  import type { Resource } from "@neotamia/ntacorn-contracts";
  import { TabsContent } from "reka-ui";
  import { subjectIn } from "~/lib/authz";
  import { isDeploymentLive } from "~/lib/status";
  import type { LiveDeployment } from "~/lib/variables";

  // One environment: its resources, its variables (and the `preview` profile of the template
  // environment, M3) and its defaults. Saving variables only changes the next deployment of each
  // resource, which then shows its pending changes (NTA-44).
  const route = useRoute();
  const environmentId = computed(() => String(route.params.environmentId));

  const environment = useApiData(
    () => `environment:${environmentId.value}`,
    api => api.api.v1.environments({ environmentId: environmentId.value }).get()
  );
  const projectId = computed(() => environment.data.value?.projectId);
  const project = useApiData(
    () => `project:${projectId.value ?? "none"}`,
    async api =>
      projectId.value ? api.api.v1.projects({ projectId: projectId.value }).get() : { data: null, error: null }
  );
  const siblings = useApiData(
    () => `project:${projectId.value ?? "none"}:environments`,
    async api =>
      projectId.value
        ? api.api.v1.projects({ projectId: projectId.value }).environments.get()
        : { data: null, error: null }
  );
  const policy = useApiData(
    () => `project:${projectId.value ?? "none"}:preview-policy`,
    async api =>
      projectId.value
        ? api.api.v1.projects({ projectId: projectId.value })["preview-policy"].get()
        : { data: null, error: null }
  );

  const env = computed(() => environment.data.value ?? undefined);
  /** The environment previews copy (M3): the policy's, else staging, else production. */
  const isTemplate = computed(() => {
    const current = env.value;
    if (!current || current.kind !== "permanent") return false;
    const chosen = policy.data.value?.templateEnvironmentId;
    if (chosen) return chosen === current.id;
    const all = siblings.data.value?.items ?? [];
    const fallback = all.find(item => item.slug === "staging") ?? all.find(item => item.slug === "production");
    return fallback?.id === current.id;
  });

  const title = computed(() => env.value?.name ?? "Environment");
  useHead({ title: () => (project.data.value ? `${title.value} of ${project.data.value.name}` : title.value) });
  const breadcrumbs = computed(() => [
    { label: "Projects", to: "/" },
    ...(project.data.value
      ? [{ label: project.data.value.name, to: `/projects/${project.data.value.id}?env=${env.value?.slug ?? ""}` }]
      : []),
    { label: title.value },
  ]);

  const canManage = useCan("manage", () => subjectIn("Environment", env.value, environmentId.value));
  const editOpen = ref(false);
  const resourceOpen = ref(false);
  const { notify } = useToasts();

  const tabs = computed(() => [
    { value: "default", label: "Variables" },
    ...(isTemplate.value ? [{ value: "preview", label: "Preview variables" }] : []),
  ]);

  async function onSaved() {
    await environment.refresh();
    notify({ tone: "success", title: "Environment saved", description: "The change applies to the next deployments." });
  }

  async function onResourceCreated(resource: Resource) {
    notify({ tone: "success", title: `${resource.name} created`, description: "Deploy it to start it." });
    await navigateTo(`/resources/${resource.id}`);
  }

  // Every resource of the environment may now have pending changes.
  const resources = useApiData(
    () => `environment:${environmentId.value}:resources`,
    api => api.api.v1.environments({ environmentId: environmentId.value }).resources.get()
  );
  function afterVariables() {
    void refreshNuxtData(
      (resources.data.value?.items ?? []).map(resource => `resource:${resource.id}:effective-config`)
    );
  }

  // NTA-100: the deployments in flight of the environment's resources, which a change of the
  // variables does not affect, as the resource page says for its own (NTA-44). Read again when the
  // editor opens, and followed while one runs.
  const live = useApiData(
    () => `environment:${environmentId.value}:live-deployments`,
    async api => {
      const { items } = await unwrap(api.api.v1.environments({ environmentId: environmentId.value }).resources.get());
      const lists = await Promise.all(
        items.map(async resource => {
          const deployments = await unwrap(api.api.v1.resources({ resourceId: resource.id }).deployments.get());
          return deployments.items
            .filter(deployment => isDeploymentLive(deployment.status))
            .map((deployment): LiveDeployment => ({ resource: resource.name, revision: deployment.revision }));
        })
      );
      const flat = lists.flat().toSorted((a, b) => (a.resource ?? "").localeCompare(b.resource ?? ""));
      return { data: { items: flat }, error: null };
    }
  );
  const liveDeployments = computed(() => live.data.value?.items ?? []);
  usePolling(() => liveDeployments.value.length > 0, live.refresh);
</script>

<template>
  <div class="space-y-6">
    <AppBreadcrumbs :items="breadcrumbs" />

    <AppPanel v-if="environment.failure.value">
      <AppErrorState
        :failure="environment.failure.value"
        :retrying="environment.pending.value"
        @retry="environment.refresh()"
      />
    </AppPanel>

    <template v-else>
      <div v-if="environment.loading.value" class="space-y-3" role="status" aria-label="Loading">
        <UiSkeleton class="h-6 w-48" />
        <UiSkeleton class="h-4 w-72 max-w-full" />
      </div>
      <template v-else-if="env">
        <AppPageHeader :title="env.name">
          <span class="font-mono text-xs">{{ env.slug }}</span>
          <span class="text-xs">{{ env.kind }}</span>
          <AppServerLink :server-id="env.serverId" />
          <AppStatusBadge v-if="env.status !== 'active'" kind="lifecycle" :status="env.status" />
          <UiBadge v-if="isTemplate" variant="outline" title="Pull request previews copy this environment"
            >preview template</UiBadge
          >
          <template #actions>
            <AppRefreshButton :pending="environment.pending.value" @refresh="environment.refresh()" />
            <UiButton v-if="canManage && env.kind === 'permanent'" variant="outline" size="sm" @click="editOpen = true"
              ><Pencil /> Edit</UiButton
            >
          </template>
        </AppPageHeader>

        <AppPanel title="Resources">
          <template v-if="env.kind === 'permanent'" #actions>
            <AppCanManage :subject="subjectIn('Resource', env)">
              <UiButton variant="outline" size="sm" @click="resourceOpen = true"><Plus /> New resource</UiButton>
            </AppCanManage>
          </template>
          <AppResourceList :environment-id="env.id" />
        </AppPanel>

        <section aria-labelledby="variables-heading" class="space-y-3">
          <div>
            <h2 id="variables-heading" class="text-sm font-semibold text-slate-950">Environment variables</h2>
            <p class="mt-0.5 text-[0.8125rem] text-slate-600">
              Every resource of {{ env.name }} gets them; a resource variable with the same name wins.
              <template v-if="isTemplate">Preview variables apply over these in pull request previews.</template>
            </p>
          </div>
          <AppTabs :tabs="tabs" query="profile">
            <TabsContent
              v-for="tab in tabs"
              :key="tab.value"
              :value="tab.value"
              class="mt-4 focus-visible:outline-none"
            >
              <AppPanel>
                <AppVariableList
                  :environment-id="env.id"
                  :profile="tab.value === 'preview' ? 'preview' : 'default'"
                  :subject="subjectIn('Variable', env)"
                  :live-deployments="tab.value === 'preview' ? undefined : liveDeployments"
                  @editing="live.refresh()"
                  @saved="afterVariables"
                />
              </AppPanel>
            </TabsContent>
          </AppTabs>
        </section>

        <AppPanel title="Defaults" description="Resources inherit these unless they set their own.">
          <div class="px-4 py-4"><AppDefaults :defaults="env.defaults" inherits-from="project" /></div>
        </AppPanel>

        <AppEnvironmentForm v-model:open="editOpen" :environment="env" @saved="onSaved" />
        <AppResourceForm v-model:open="resourceOpen" :environment-id="env.id" @saved="onResourceCreated" />
      </template>
    </template>
  </div>
</template>
