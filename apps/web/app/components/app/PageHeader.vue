<script setup lang="ts">
  defineProps<{ title: string }>();
</script>

<template>
  <div class="flex flex-wrap items-start justify-between gap-x-6 gap-y-3">
    <div class="min-w-0">
      <h1 class="text-xl font-semibold tracking-[-0.01em] text-balance break-words text-slate-950">{{ title }}</h1>
      <div v-if="$slots.default" class="mt-2 flex flex-wrap items-center gap-x-3 gap-y-1.5 text-sm text-slate-600">
        <slot />
      </div>
    </div>
    <div v-if="$slots.actions" class="flex items-center gap-2"><slot name="actions" /></div>
  </div>
</template>
