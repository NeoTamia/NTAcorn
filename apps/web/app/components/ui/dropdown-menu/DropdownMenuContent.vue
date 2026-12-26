<script setup lang="ts">
  import { DropdownMenuContent, DropdownMenuPortal } from "reka-ui";
  import type { HTMLAttributes } from "vue";
  import { cn } from "~/lib/utils";

  const props = withDefaults(defineProps<{ class?: HTMLAttributes["class"]; align?: "start" | "center" | "end" }>(), {
    align: "end",
  });
</script>

<template>
  <DropdownMenuPortal>
    <DropdownMenuContent
      :align="props.align"
      :side-offset="6"
      :class="
        cn('z-50 min-w-48 rounded-lg border border-slate-200 bg-white p-1 shadow-lg focus:outline-none', props.class)
      "
    >
      <slot />
    </DropdownMenuContent>
  </DropdownMenuPortal>
</template>
