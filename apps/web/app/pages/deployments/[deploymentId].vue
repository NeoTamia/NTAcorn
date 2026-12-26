<script setup lang="ts">
  import { CircleX } from "@lucide/vue";
  import type { Deployment } from "@neotamia/ntacorn-contracts";
  import { subjectIn } from "~/lib/authz";
  import { deploymentDuration, describeDeploymentSource, shortHash, triggerLabel } from "~/lib/format";
  import { isDeploymentLive } from "~/lib/status";

  const route = useRoute();
  const deploymentId = computed(() => String(route.params.deploymentId));

  const deployment = useApiData(
    () => `deployment:${deploymentId.value}`,
    api => api.api.v1.deployments({ deploymentId: deploymentId.value }).get()
  );
  const live = computed(() => (deployment.data.value ? isDeploymentLive(deployment.data.value.status) : false));
  usePolling(() => live.value, deployment.refresh);

  const resource = useApiData(
    () => `resource:${deployment.data.value?.resourceId ?? "none"}`,
    async api => {
      const id = deployment.data.value?.resourceId;
      return id ? api.api.v1.resources({ resourceId: id }).get() : { data: null, error: null };
    }
  );
  const trail = useResourceTrail(() => resource.data.value?.environmentId);
  const environment = useApiData(
    () => `environment:${resource.data.value?.environmentId ?? "none"}`,
    async api => {
      const id = resource.data.value?.environmentId;
      return id ? api.api.v1.environments({ environmentId: id }).get() : { data: null, error: null };
    }
  );
  const subject = computed(() =>
    subjectIn("Resource", environment.data.value ?? undefined, deployment.data.value?.resourceId)
  );

  async function afterAction(created?: Deployment) {
    if (created) await navigateTo(`/deployments/${created.id}`);
    else await deployment.refresh();
  }

  const title = computed(() => (deployment.data.value ? `Revision ${deployment.data.value.revision}` : "Deployment"));
  useHead({ title: () => (resource.data.value ? `${title.value} of ${resource.data.value.name}` : title.value) });

  const breadcrumbs = computed(() => [
    ...trail.value,
    ...(resource.data.value ? [{ label: resource.data.value.name, to: `/resources/${resource.data.value.id}` }] : []),
    { label: title.value },
  ]);

  const duration = computed(() =>
    deployment.data.value ? deploymentDuration(deployment.data.value, live.value) : undefined
  );

  function refreshAll() {
    void deployment.refresh();
    void refreshNuxtData(`deployment:${deploymentId.value}:events`);
  }
</script>

<template>
  <div class="space-y-6">
    <AppBreadcrumbs :items="breadcrumbs" />

    <AppPanel v-if="deployment.failure.value">
      <AppErrorState
        :failure="deployment.failure.value"
        :retrying="deployment.pending.value"
        @retry="deployment.refresh()"
      />
    </AppPanel>

    <template v-else>
      <div v-if="deployment.loading.value" class="space-y-3" role="status" aria-label="Loading">
        <UiSkeleton class="h-6 w-40" />
        <UiSkeleton class="h-4 w-72 max-w-full" />
      </div>
      <template v-else-if="deployment.data.value">
        <AppPageHeader :title="title">
          <AppStatusBadge kind="deployment" :status="deployment.data.value.status" />
          <UiBadge variant="outline">{{ triggerLabel(deployment.data.value.trigger) }}</UiBadge>
          <span class="text-xs">by {{ deployment.data.value.triggeredBy }}</span>
          <span class="text-xs">Queued <AppTime :value="deployment.data.value.queuedAt" /></span>
          <template #actions>
            <AppRefreshButton :pending="deployment.pending.value" @refresh="refreshAll" />
            <AppDeploymentActions :deployment="deployment.data.value" :subject="subject" @changed="afterAction" />
          </template>
        </AppPageHeader>

        <div
          v-if="deployment.data.value.error"
          role="alert"
          class="flex gap-3 rounded-lg border border-red-200 bg-red-50 px-4 py-3"
        >
          <CircleX aria-hidden="true" class="mt-0.5 size-4 shrink-0 text-red-600" />
          <div class="min-w-0 text-[0.8125rem] leading-5">
            <p class="font-medium text-red-950">
              {{ deployment.data.value.error.message }}
            </p>
            <p class="mt-0.5 font-mono text-xs text-red-800">
              {{ deployment.data.value.error.code }}
              <template v-if="deployment.data.value.error.step">
                at step {{ deployment.data.value.error.step }}</template
              >
            </p>
          </div>
        </div>

        <dl
          class="grid grid-cols-2 gap-x-6 gap-y-3.5 rounded-lg border border-slate-200 bg-white px-4 py-4 md:grid-cols-4"
        >
          <div class="col-span-2 min-w-0">
            <dt class="text-xs text-slate-500">Source</dt>
            <dd class="mt-0.5 truncate font-mono text-[0.8125rem] text-slate-900">
              {{ describeDeploymentSource(deployment.data.value.sourceRef) }}
            </dd>
          </div>
          <div class="col-span-2 min-w-0">
            <dt class="text-xs text-slate-500">Image</dt>
            <dd v-if="deployment.data.value.artifact" class="mt-0.5 truncate font-mono text-[0.8125rem] text-slate-900">
              {{ deployment.data.value.artifact.imageRef }}
              <span v-if="deployment.data.value.artifact.imageDigest" class="text-slate-500">
                @{{ shortHash(deployment.data.value.artifact.imageDigest) }}
              </span>
            </dd>
            <dd v-else class="mt-0.5 text-[0.8125rem] text-slate-500">not built yet</dd>
          </div>
          <div>
            <dt class="text-xs text-slate-500">Started</dt>
            <dd class="mt-0.5 text-[0.8125rem] text-slate-900">
              <AppTime v-if="deployment.data.value.startedAt" :value="deployment.data.value.startedAt" absolute />
              <span v-else class="text-slate-500">waiting in queue</span>
            </dd>
          </div>
          <div>
            <dt class="text-xs text-slate-500">{{ live ? "Running for" : "Duration" }}</dt>
            <dd class="mt-0.5 font-mono text-[0.8125rem] text-slate-900 tabular-nums">
              {{ duration ?? (deployment.data.value.startedAt ? "unknown" : "not started") }}
            </dd>
          </div>
          <div>
            <dt class="text-xs text-slate-500">Spec hash</dt>
            <dd class="mt-0.5 font-mono text-[0.8125rem] text-slate-900" :title="deployment.data.value.specHash">
              {{ deployment.data.value.specHash ? shortHash(deployment.data.value.specHash) : "not resolved yet" }}
            </dd>
          </div>
          <div>
            <dt class="text-xs text-slate-500">{{ deployment.data.value.rollbackOf ? "Rollback of" : "Activated" }}</dt>
            <dd class="mt-0.5 text-[0.8125rem] text-slate-900">
              <NuxtLink
                v-if="deployment.data.value.rollbackOf"
                :to="`/deployments/${deployment.data.value.rollbackOf}`"
                class="rounded-sm underline underline-offset-4 hover:text-slate-600 focus-visible:outline-2 focus-visible:outline-slate-900"
                >Open the original</NuxtLink
              >
              <AppTime
                v-else-if="deployment.data.value.activatedAt"
                :value="deployment.data.value.activatedAt"
                absolute
              />
              <span v-else class="text-slate-500">not active</span>
            </dd>
          </div>
        </dl>

        <div class="grid gap-6 lg:grid-cols-[minmax(0,2fr)_minmax(0,3fr)]">
          <AppPanel title="Events" class="self-start">
            <AppEventTimeline :deployment-id="deployment.data.value.id" :live="live" />
          </AppPanel>
          <AppLogViewer
            :deployment-id="deployment.data.value.id"
            :live="live"
            :active="deployment.data.value.status === 'active'"
            class="lg:sticky lg:top-20 lg:self-start"
          />
        </div>
      </template>
    </template>
  </div>
</template>
