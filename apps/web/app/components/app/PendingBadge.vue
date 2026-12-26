<script setup lang="ts">
  // A resource whose next deployment would differ from the active one (NTA-44), in lists. Shares its
  // data with the resource page (same key).
  const props = defineProps<{ resourceId: string }>();
  const { data } = useApiData(
    () => `resource:${props.resourceId}:effective-config`,
    api => api.api.v1.resources({ resourceId: props.resourceId })["effective-config"].get()
  );
</script>

<template>
  <UiBadge v-if="data?.pendingChanges" variant="warning" title="The configuration changed since the active deployment"
    >changes pending</UiBadge
  >
</template>
