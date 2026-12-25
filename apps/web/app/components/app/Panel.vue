<script setup lang="ts">
  import type { HTMLAttributes } from "vue";
  import { cn } from "~/lib/utils";

  const props = defineProps<{ title?: string; description?: string; class?: HTMLAttributes["class"] }>();
</script>

<template>
  <section :class="cn('overflow-hidden rounded-lg border border-slate-200 bg-white', props.class)">
    <header
      v-if="title || $slots.actions"
      class="flex flex-wrap items-center justify-between gap-x-4 gap-y-2 border-b border-slate-200 px-4 py-3"
    >
      <div class="min-w-0">
        <h2 v-if="title" class="text-sm font-semibold text-slate-950">{{ title }}</h2>
        <p v-if="description" class="mt-0.5 text-[0.8125rem] text-slate-600">{{ description }}</p>
      </div>
      <div v-if="$slots.actions" class="flex items-center gap-2"><slot name="actions" /></div>
    </header>
    <slot />
  </section>
</template>
