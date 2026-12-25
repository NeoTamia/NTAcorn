<script setup lang="ts">
  import { TabsContent } from "reka-ui";
  import { describeResourceSource, exposedPort } from "~/lib/format";

  const route = useRoute();
  const resourceId = computed(() => String(route.params.resourceId));

  const resource = useApiData(
    () => `resource:${resourceId.value}`,
    api => api.api.v1.resources({ resourceId: resourceId.value }).get()
  );
  usePolling(() => resource.data.value?.status === "deploying", resource.refresh);

  const trail = useResourceTrail(() => resource.data.value?.environmentId);
  const title = computed(() => resource.data.value?.name ?? "Resource");
  useHead({ title });

  const port = computed(() => (resource.data.value ? exposedPort(resource.data.value.spec) : undefined));

  const tabs = [
    { value: "deployments", label: "Deployments" },
    { value: "domains", label: "Domains" },
    { value: "configuration", label: "Configuration" },
    { value: "variables", label: "Variables" },
    { value: "git", label: "Git" },
  ];

  function refreshAll() {
    void resource.refresh();
    const id = resourceId.value;
    void refreshNuxtData([
      `resource:${id}:deployments`,
      `resource:${id}:domains`,
      `resource:${id}:effective-config`,
      `resource:${id}:variables`,
      `resource:${id}:repository`,
      `resource:${id}:triggers`,
    ]);
  }
</script>

<template>
  <div class="space-y-6">
    <AppBreadcrumbs :items="[...trail, { label: title }]" />

    <AppPanel v-if="resource.failure.value">
      <AppErrorState :failure="resource.failure.value" :retrying="resource.pending.value" @retry="resource.refresh()" />
    </AppPanel>

    <template v-else>
      <div v-if="resource.loading.value" class="space-y-3" role="status" aria-label="Loading">
        <UiSkeleton class="h-6 w-48" />
        <UiSkeleton class="h-4 w-80 max-w-full" />
      </div>
      <template v-else-if="resource.data.value">
        <AppPageHeader :title="resource.data.value.name">
          <span class="font-mono text-xs">{{ resource.data.value.slug }}</span>
          <AppStatusBadge kind="resource" :status="resource.data.value.status" />
          <span class="text-xs">{{ resource.data.value.type }}</span>
          <template #actions><AppRefreshButton :pending="resource.pending.value" @refresh="refreshAll" /></template>
        </AppPageHeader>

        <dl
          class="grid grid-cols-2 gap-x-6 gap-y-3 rounded-lg border border-slate-200 bg-white px-4 py-3.5 md:grid-cols-[minmax(0,2fr)_repeat(3,minmax(0,1fr))]"
        >
          <div class="col-span-2 min-w-0 md:col-span-1">
            <dt class="text-xs text-slate-500">Source</dt>
            <dd
              class="mt-0.5 truncate font-mono text-[0.8125rem] text-slate-900"
              :title="describeResourceSource(resource.data.value.spec)"
            >
              {{ describeResourceSource(resource.data.value.spec) }}
            </dd>
          </div>
          <div>
            <dt class="text-xs text-slate-500">HTTP port</dt>
            <dd class="mt-0.5 font-mono text-[0.8125rem] text-slate-900">{{ port ?? "not exposed" }}</dd>
          </div>
          <div>
            <dt class="text-xs text-slate-500">Latest revision</dt>
            <dd class="mt-0.5 font-mono text-[0.8125rem] text-slate-900 tabular-nums">
              {{ resource.data.value.lastRevision > 0 ? resource.data.value.lastRevision : "none" }}
            </dd>
          </div>
          <div>
            <dt class="text-xs text-slate-500">Spec version</dt>
            <dd class="mt-0.5 font-mono text-[0.8125rem] text-slate-900 tabular-nums">
              {{ resource.data.value.specVersion }}
            </dd>
          </div>
        </dl>

        <AppTabs :tabs="tabs">
          <TabsContent value="deployments" class="mt-4 focus-visible:outline-none">
            <AppPanel>
              <AppDeploymentList :resource-id="resource.data.value.id" :resource-slug="resource.data.value.slug" />
            </AppPanel>
          </TabsContent>
          <TabsContent value="domains" class="mt-4 focus-visible:outline-none">
            <AppPanel>
              <AppDomainList :resource-id="resource.data.value.id" :exposed="port !== undefined" />
            </AppPanel>
          </TabsContent>
          <TabsContent value="configuration" class="mt-4 focus-visible:outline-none">
            <AppPanel
              title="Effective configuration"
              description="What the next deployment would run with, and where each value comes from."
            >
              <AppEffectiveConfig :resource-id="resource.data.value.id" />
            </AppPanel>
          </TabsContent>
          <TabsContent value="variables" class="mt-4 focus-visible:outline-none">
            <AppPanel title="Resource variables" description="Secret values are never returned by the API.">
              <AppVariableList :resource-id="resource.data.value.id" />
            </AppPanel>
          </TabsContent>
          <TabsContent value="git" class="mt-4 focus-visible:outline-none">
            <AppResourceGit :resource-id="resource.data.value.id" :resource-slug="resource.data.value.slug" />
          </TabsContent>
        </AppTabs>
      </template>
    </template>
  </div>
</template>
