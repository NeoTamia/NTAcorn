<script setup lang="ts">
  import type { HTMLAttributes } from "vue";
  import { cn } from "~/lib/utils";

  const props = withDefaults(
    defineProps<{
      class?: HTMLAttributes["class"];
      variant?: "neutral" | "outline" | "solid" | "warning" | "danger" | "success";
    }>(),
    { variant: "neutral" }
  );

  const VARIANTS: Record<NonNullable<typeof props.variant>, string> = {
    neutral: "bg-slate-100 text-slate-700",
    outline: "border border-slate-200 text-slate-600",
    solid: "bg-slate-900 text-white",
    warning: "bg-amber-50 text-amber-900 ring-1 ring-inset ring-amber-600/25",
    danger: "bg-red-50 text-red-800 ring-1 ring-inset ring-red-600/20",
    success: "bg-emerald-50 text-emerald-800 ring-1 ring-inset ring-emerald-600/20",
  };
</script>

<template>
  <span
    :class="
      cn(
        'inline-flex h-5 items-center gap-1 rounded px-1.5 text-[0.6875rem] font-medium whitespace-nowrap',
        VARIANTS[props.variant],
        props.class
      )
    "
  >
    <slot />
  </span>
</template>
