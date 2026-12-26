<script setup lang="ts">
  import { ChevronDown } from "@lucide/vue";
  import type { HTMLAttributes } from "vue";
  import { cn } from "~/lib/utils";

  // The platform select: keyboard, screen reader and mobile pickers come for free.
  const props = defineProps<{ class?: HTMLAttributes["class"]; id?: string; disabled?: boolean }>();
  const model = defineModel<string>({ default: "" });
  defineOptions({ inheritAttrs: false });
</script>

<template>
  <div :class="cn('relative', props.class)">
    <select
      :id="props.id"
      v-model="model"
      v-bind="$attrs"
      :disabled="props.disabled"
      class="h-10 w-full appearance-none rounded-lg border border-slate-300 bg-white pr-9 pl-3.5 text-sm text-slate-950 outline-none transition-[border-color,box-shadow] focus:border-slate-700 focus:ring-2 focus:ring-slate-200 disabled:cursor-not-allowed disabled:bg-slate-100 disabled:text-slate-500"
    >
      <slot />
    </select>
    <ChevronDown
      aria-hidden="true"
      class="pointer-events-none absolute top-1/2 right-3 size-4 -translate-y-1/2 text-slate-500"
    />
  </div>
</template>
