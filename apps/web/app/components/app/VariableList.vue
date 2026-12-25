<script setup lang="ts">
  import { Lock, Variable } from "@lucide/vue";

  const props = defineProps<{ resourceId: string }>();

  const { data, failure, loading, pending, refresh } = useApiData(
    () => `resource:${props.resourceId}:variables`,
    api => api.api.v1.resources({ resourceId: props.resourceId }).variables.get()
  );
  const variables = computed(() => (data.value?.items ?? []).toSorted((a, b) => a.key.localeCompare(b.key)));
</script>

<template>
  <AppListSkeleton v-if="loading" :rows="3" />
  <AppErrorState v-else-if="failure" :failure="failure" :retrying="pending" @retry="refresh()" />
  <AppEmptyState
    v-else-if="variables.length === 0"
    :icon="Variable"
    title="No resource variables"
    command="acorn var set KEY=value"
  >
    Variables set on the environment still apply; the configuration tab lists every effective one.
  </AppEmptyState>
  <ul v-else class="divide-y divide-slate-100">
    <li
      v-for="variable in variables"
      :key="variable.key"
      class="grid gap-x-6 gap-y-0.5 px-4 py-2.5 sm:grid-cols-[minmax(10rem,16rem)_minmax(0,1fr)_auto] sm:items-baseline"
    >
      <span class="font-mono text-[0.8125rem] font-medium break-all text-slate-950">{{ variable.key }}</span>
      <span v-if="variable.isSecret" class="inline-flex items-center gap-1.5 text-xs text-slate-500">
        <Lock aria-hidden="true" class="size-3.5" />
        Secret, never shown
      </span>
      <span v-else class="font-mono text-[0.8125rem] break-all text-slate-700">{{ variable.value }}</span>
      <span class="text-xs text-slate-500"><AppTime :value="variable.updatedAt" /></span>
    </li>
  </ul>
</template>
