<script setup lang="ts">
  import type { DeploymentEvent } from "@neotamia/ntacorn-contracts";
  import { ListOrdered } from "@lucide/vue";

  const props = defineProps<{ deploymentId: string; live: boolean }>();

  const { data, failure, loading, pending, refresh } = useApiData(
    () => `deployment:${props.deploymentId}:events`,
    api => api.api.v1.deployments({ deploymentId: props.deploymentId }).events.get()
  );
  usePolling(() => props.live, refresh);

  const events = computed(() => (data.value?.items ?? []).toSorted((a, b) => a.id - b.id));
  const clock = new Intl.DateTimeFormat("en-GB", { hour: "2-digit", minute: "2-digit", second: "2-digit" });

  function message(event: DeploymentEvent): string | undefined {
    const text = event.data?.message;
    return typeof text === "string" ? text : undefined;
  }

  /** Scalar data other than the fields already shown. */
  function extras(event: DeploymentEvent): [string, string][] {
    return Object.entries(event.data ?? {})
      .filter(([key]) => key !== "message" && !(event.type === "step" && key === "step"))
      .map(([key, value]) => [key, String(value)]);
  }
</script>

<template>
  <AppListSkeleton v-if="loading" :rows="3" />
  <AppErrorState v-else-if="failure" :failure="failure" :retrying="pending" @retry="refresh()" />
  <AppEmptyState v-else-if="events.length === 0" :icon="ListOrdered" title="No events yet">
    Status changes and pipeline steps appear here as the deployment runs.
  </AppEmptyState>
  <ol v-else class="divide-y divide-slate-100">
    <li
      v-for="event in events"
      :key="event.id"
      class="grid grid-cols-[4.75rem_minmax(0,1fr)] gap-x-4 px-4 py-2.5 text-[0.8125rem]"
    >
      <time :datetime="event.at.toISOString()" class="pt-0.5 font-mono text-xs text-slate-500 tabular-nums">
        {{ clock.format(event.at) }}
      </time>
      <div class="min-w-0 space-y-1">
        <div
          v-if="event.type === 'status_changed' && event.toStatus"
          class="flex flex-wrap items-center gap-1.5 text-slate-600"
        >
          <template v-if="event.fromStatus">
            <AppStatusBadge kind="deployment" :status="event.fromStatus" />
            <span aria-label="to" class="text-slate-400">to</span>
          </template>
          <AppStatusBadge kind="deployment" :status="event.toStatus" />
        </div>
        <p v-else-if="event.type === 'step'" class="text-slate-700">
          Step <span class="font-mono font-medium text-slate-950">{{ event.data?.step }}</span>
        </p>
        <p
          v-else
          :class="event.type === 'warning' ? 'text-amber-900' : 'text-slate-800'"
          class="font-mono text-xs leading-5 break-words whitespace-pre-wrap"
        >
          <span v-if="event.type === 'warning'" class="font-sans font-medium">Warning: </span
          >{{ message(event) ?? event.type }}
        </p>
        <p v-if="extras(event).length" class="flex flex-wrap gap-x-3 font-mono text-xs text-slate-500">
          <span v-for="[key, value] in extras(event)" :key="key">{{ key }}={{ value }}</span>
        </p>
      </div>
    </li>
  </ol>
</template>
