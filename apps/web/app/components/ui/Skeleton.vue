<script setup lang="ts">
  import type { HTMLAttributes } from "vue";
  import { cn } from "~/lib/utils";

  const props = defineProps<{ class?: HTMLAttributes["class"] }>();
</script>

<template>
  <div aria-hidden="true" :class="cn('animate-pulse rounded bg-slate-200/80', props.class)" />
</template>
