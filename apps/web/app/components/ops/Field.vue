<script setup lang="ts">
  // A labelled form control: the label targets `id`, the hint describes it.
  defineProps<{ id: string; label: string; hint?: string; optional?: boolean }>();
</script>

<template>
  <div class="space-y-1.5">
    <label :for="id" class="flex items-baseline gap-1.5 text-[0.8125rem] font-medium text-slate-800">
      {{ label }}
      <span v-if="optional" class="text-xs font-normal text-slate-500">optional</span>
    </label>
    <slot />
    <p v-if="hint" :id="`${id}-hint`" class="text-xs text-slate-500">{{ hint }}</p>
  </div>
</template>
