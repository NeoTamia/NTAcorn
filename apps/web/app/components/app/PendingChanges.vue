<script setup lang="ts">
  import { GitCompareArrows } from "@lucide/vue";

  // NTA-44: the configuration the next deployment would run with differs from the active one. Shares
  // its data with the configuration tab (same key), so a saved variable shows here at once.
  const props = defineProps<{ resourceId: string; liveRevision?: number | undefined }>();

  const { data } = useApiData(
    () => `resource:${props.resourceId}:effective-config`,
    api => api.api.v1.resources({ resourceId: props.resourceId })["effective-config"].get()
  );
</script>

<template>
  <UiAlert v-if="data?.pendingChanges" tone="warning" title="Changes pending">
    <p>
      The configuration changed since the active deployment.
      <template v-if="liveRevision"
        >Revision {{ liveRevision }}, deploying now, keeps the configuration it started with.</template
      >
      Deploy to apply the changes.
    </p>
    <p class="mt-1 flex flex-wrap items-center gap-x-1.5 font-mono text-xs opacity-80">
      <GitCompareArrows aria-hidden="true" class="size-3.5" />
      <span v-if="data.activeSpecHash">active {{ data.activeSpecHash.slice(0, 12) }}</span>
      <span v-else>never deployed</span>
      <span aria-hidden="true">to</span><span class="sr-only">, next</span>
      <span>next {{ data.currentSpecHash.slice(0, 12) }}</span>
    </p>
    <template v-if="$slots.default" #actions><slot /></template>
  </UiAlert>
</template>
