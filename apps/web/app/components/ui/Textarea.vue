<script setup lang="ts">
  import type { HTMLAttributes } from "vue";
  import { cn } from "~/lib/utils";

  const props = defineProps<{ class?: HTMLAttributes["class"]; id?: string; disabled?: boolean; rows?: number }>();
  const model = defineModel<string>({ default: "" });
</script>

<template>
  <textarea
    :id="props.id"
    v-model="model"
    :rows="props.rows ?? 3"
    :disabled="props.disabled"
    :class="
      cn(
        'w-full rounded-lg border border-slate-300 bg-white px-3.5 py-2.5 text-sm text-slate-950 outline-none transition-[border-color,box-shadow] placeholder:text-slate-500 focus:border-slate-700 focus:ring-2 focus:ring-slate-200 disabled:cursor-not-allowed disabled:bg-slate-100 disabled:text-slate-500',
        props.class
      )
    "
  />
</template>
