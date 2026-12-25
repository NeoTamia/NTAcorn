<script setup lang="ts">
  withDefaults(defineProps<{ rows?: number }>(), { rows: 3 });
</script>

<template>
  <div role="status" aria-label="Loading" class="divide-y divide-slate-100">
    <div v-for="row in rows" :key="row" class="flex items-center gap-4 px-4 py-3.5">
      <div class="flex-1 space-y-2">
        <UiSkeleton class="h-3.5 w-40" />
        <UiSkeleton class="h-3 w-64 max-w-full" />
      </div>
      <UiSkeleton class="h-5 w-16 rounded-full" />
    </div>
  </div>
</template>
