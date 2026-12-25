<script setup lang="ts">
  import { TriangleAlert } from "@lucide/vue";
  import { formatValue, readPointer, shortHash, sourceDescription } from "~/lib/format";

  const props = defineProps<{ resourceId: string }>();

  const { data, failure, loading, pending, refresh } = useApiData(
    () => `resource:${props.resourceId}:effective-config`,
    api => api.api.v1.resources({ resourceId: props.resourceId })["effective-config"].get()
  );

  const fields = computed(() => {
    const view = data.value;
    if (!view) return [];
    return Object.entries(view.config.sources)
      .map(([path, source]) => ({ path, source, value: formatValue(readPointer(view.config, path)) }))
      .toSorted((a, b) => a.path.localeCompare(b.path));
  });
  const variables = computed(() => data.value?.config.variables ?? []);
</script>

<template>
  <div v-if="loading" class="p-4"><AppListSkeleton :rows="4" /></div>
  <AppErrorState v-else-if="failure" :failure="failure" :retrying="pending" @retry="refresh()" />
  <div v-else-if="data" class="divide-y divide-slate-200">
    <div class="flex flex-wrap items-center gap-x-6 gap-y-2 px-4 py-3 text-xs text-slate-600">
      <span>
        Next deployment <span class="font-mono text-slate-900">{{ shortHash(data.currentSpecHash) }}</span>
      </span>
      <span v-if="data.activeSpecHash">
        Active <span class="font-mono text-slate-900">{{ shortHash(data.activeSpecHash) }}</span>
      </span>
      <span
        v-if="data.pendingChanges"
        class="rounded-full bg-amber-50 px-2 py-0.5 font-medium text-amber-900 ring-1 ring-inset ring-amber-600/25"
      >
        Changes pending: redeploy to apply them
      </span>
      <span v-else-if="data.activeSpecHash" class="text-slate-500">The active deployment matches.</span>
    </div>

    <div v-if="data.config.conflicts.length" class="space-y-2 bg-amber-50/60 px-4 py-3">
      <p class="flex items-center gap-2 text-sm font-medium text-amber-950">
        <TriangleAlert aria-hidden="true" class="size-4 text-amber-700" />
        {{ data.config.conflicts.length }} {{ data.config.conflicts.length === 1 ? "conflict" : "conflicts" }} resolved
        by precedence
      </p>
      <ul class="space-y-1.5">
        <li
          v-for="conflict in data.config.conflicts"
          :key="conflict.path"
          class="text-[0.8125rem] leading-5 text-amber-950"
        >
          <span class="font-mono text-xs">{{ conflict.path }}</span
          >: {{ conflict.message }}
          <span class="text-amber-800">(kept {{ sourceDescription(conflict.chosen).toLowerCase() }})</span>
        </li>
      </ul>
    </div>

    <div>
      <div
        class="hidden grid-cols-[minmax(12rem,20rem)_minmax(0,1fr)_7.5rem] gap-x-6 px-4 py-2 text-xs font-medium text-slate-500 md:grid"
      >
        <span>Field</span><span>Value</span><span>Source</span>
      </div>
      <ul class="divide-y divide-slate-100 md:border-t md:border-slate-100">
        <li
          v-for="field in fields"
          :key="field.path"
          class="grid gap-x-6 gap-y-1 px-4 py-2 md:grid-cols-[minmax(12rem,20rem)_minmax(0,1fr)_7.5rem] md:items-baseline"
        >
          <span class="font-mono text-xs break-all text-slate-600">{{ field.path }}</span>
          <span class="font-mono text-[0.8125rem] break-all text-slate-950">{{ field.value }}</span>
          <span><AppSourceBadge :source="field.source" /></span>
        </li>
      </ul>
      <p v-if="fields.length === 0" class="px-4 py-6 text-sm text-slate-600">No field carries provenance yet.</p>
    </div>

    <div v-if="variables.length" class="px-4 py-3">
      <h3 class="text-xs font-medium text-slate-500">Effective variables, environment then resource</h3>
      <ul class="mt-2 flex flex-wrap gap-1.5">
        <li
          v-for="variable in variables"
          :key="variable.name"
          class="rounded border border-slate-200 bg-slate-50 px-1.5 py-0.5 font-mono text-xs text-slate-800"
          :title="'secretRef' in variable ? 'Secret reference' : undefined"
        >
          {{ variable.name }}<span v-if="'secretRef' in variable" class="text-slate-500"> (secret)</span>
        </li>
      </ul>
    </div>
  </div>
</template>
