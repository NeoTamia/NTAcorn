<script setup lang="ts">
  import { Rocket } from "@lucide/vue";
  import { deploymentDuration, describeDeploymentSource, triggerLabel } from "~/lib/format";
  import { isDeploymentLive } from "~/lib/status";

  const props = defineProps<{ resourceId: string; resourceSlug?: string | undefined }>();

  const { data, failure, loading, pending, refresh } = useApiData(
    () => `resource:${props.resourceId}:deployments`,
    api => api.api.v1.resources({ resourceId: props.resourceId }).deployments.get()
  );
  const deployments = computed(() => (data.value?.items ?? []).toSorted((a, b) => b.revision - a.revision));
  usePolling(() => deployments.value.some(deployment => isDeploymentLive(deployment.status)), refresh);
</script>

<template>
  <AppListSkeleton v-if="loading" :rows="3" />
  <AppErrorState v-else-if="failure" :failure="failure" :retrying="pending" @retry="refresh()" />
  <AppEmptyState
    v-else-if="deployments.length === 0"
    :icon="Rocket"
    title="Not deployed yet"
    :command="`acorn deploy ${resourceSlug ?? '<resource>'} --wait`"
  >
    Each deployment freezes its configuration as a new revision, listed here with its status. Deploy from the button
    above, or with the CLI.
  </AppEmptyState>
  <ul v-else class="divide-y divide-slate-100" aria-label="Deployment history">
    <li v-for="deployment in deployments" :key="deployment.id">
      <NuxtLink
        :to="`/deployments/${deployment.id}`"
        class="group grid grid-cols-[4.5rem_minmax(0,1fr)] gap-x-4 gap-y-1 px-4 py-3 transition-colors duration-150 hover:bg-slate-50 focus-visible:bg-slate-50 focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-slate-900 md:grid-cols-[4.5rem_7rem_minmax(0,1fr)_9rem] md:items-center"
      >
        <span
          class="font-mono text-sm font-medium text-slate-950 tabular-nums group-hover:underline underline-offset-4"
        >
          rev {{ deployment.revision }}
        </span>
        <span><AppStatusBadge kind="deployment" :status="deployment.status" /></span>
        <span class="col-start-2 min-w-0 md:col-start-auto">
          <span class="block truncate font-mono text-xs text-slate-700">{{
            describeDeploymentSource(deployment.sourceRef)
          }}</span>
          <span class="block truncate text-xs text-slate-500">
            <UiBadge variant="outline" class="mr-1 h-4 px-1 align-[1px]">{{
              triggerLabel(deployment.trigger)
            }}</UiBadge>
            by {{ deployment.triggeredBy }}
            <template v-if="deployment.error"> · {{ deployment.error.code }}</template>
          </span>
        </span>
        <span class="col-start-2 text-xs text-slate-500 md:col-start-auto md:text-right">
          <AppTime :value="deployment.queuedAt" />
          <template v-if="deploymentDuration(deployment, isDeploymentLive(deployment.status))"
            ><span class="text-slate-400"> · </span
            >{{ deploymentDuration(deployment, isDeploymentLive(deployment.status)) }}</template
          >
        </span>
      </NuxtLink>
    </li>
  </ul>
</template>
