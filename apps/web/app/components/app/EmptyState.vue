<script setup lang="ts">
  import type { Component } from "vue";

  defineProps<{ title: string; icon?: Component; command?: string }>();
</script>

<template>
  <div class="flex flex-col items-start gap-3 px-4 py-10 sm:items-center sm:text-center">
    <component :is="icon" v-if="icon" aria-hidden="true" class="size-5 text-slate-400" />
    <div>
      <p class="text-sm font-medium text-slate-900">{{ title }}</p>
      <p v-if="$slots.default" class="mt-1 max-w-md text-[0.8125rem] leading-5 text-slate-600"><slot /></p>
    </div>
    <code
      v-if="command"
      class="rounded-md border border-slate-200 bg-slate-50 px-2.5 py-1.5 font-mono text-xs text-slate-800 select-all"
      >{{ command }}</code
    >
    <div v-if="$slots.actions" class="flex flex-wrap gap-2"><slot name="actions" /></div>
  </div>
</template>
