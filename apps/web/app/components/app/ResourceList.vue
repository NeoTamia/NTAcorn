<script setup lang="ts">
  import { Boxes } from "@lucide/vue";
  import { describeResourceSource, exposedPort } from "~/lib/format";

  const props = defineProps<{ environmentId: string }>();

  const { data, failure, loading, pending, refresh } = useApiData(
    () => `environment:${props.environmentId}:resources`,
    api => api.api.v1.environments({ environmentId: props.environmentId }).resources.get()
  );
  const resources = computed(() => data.value?.items ?? []);
</script>

<template>
  <AppListSkeleton v-if="loading" :rows="2" />
  <AppErrorState v-else-if="failure" :failure="failure" :retrying="pending" @retry="refresh()" />
  <AppEmptyState
    v-else-if="resources.length === 0"
    :icon="Boxes"
    title="No resources in this environment"
    command="acorn resource create <slug> --image <ref>"
  >
    Resources are the applications and containers this environment runs.
  </AppEmptyState>
  <ul v-else class="divide-y divide-slate-100" aria-label="Resources">
    <li v-for="resource in resources" :key="resource.id">
      <NuxtLink
        :to="`/resources/${resource.id}`"
        class="group grid gap-x-6 gap-y-1.5 px-4 py-3.5 transition-colors duration-150 hover:bg-slate-50 focus-visible:bg-slate-50 focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-slate-900 md:grid-cols-[minmax(0,1fr)_7rem_6rem] md:items-center"
      >
        <div class="min-w-0">
          <div class="flex flex-wrap items-baseline gap-x-2.5 gap-y-0.5">
            <span class="font-medium text-slate-950 group-hover:underline underline-offset-4">{{ resource.name }}</span>
            <span class="font-mono text-xs text-slate-500">{{ resource.slug }}</span>
            <span class="text-xs text-slate-500">{{ resource.type }}</span>
            <AppPendingBadge :resource-id="resource.id" />
          </div>
          <p class="mt-0.5 truncate font-mono text-xs text-slate-600">
            {{ describeResourceSource(resource.spec) }}
            <template v-if="exposedPort(resource.spec)">
              <span class="text-slate-400"> on port </span>{{ exposedPort(resource.spec) }}
            </template>
          </p>
        </div>
        <span class="font-mono text-xs text-slate-500 tabular-nums">
          {{ resource.lastRevision > 0 ? `rev ${resource.lastRevision}` : "never deployed" }}
        </span>
        <span class="md:justify-self-end"><AppStatusBadge kind="resource" :status="resource.status" /></span>
      </NuxtLink>
    </li>
  </ul>
</template>
