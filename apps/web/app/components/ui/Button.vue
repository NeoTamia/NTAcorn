<script setup lang="ts">
  import { Primitive, type PrimitiveProps } from "reka-ui";
  import { computed, type HTMLAttributes } from "vue";
  import { cn } from "~/lib/utils";

  interface Props extends PrimitiveProps {
    class?: HTMLAttributes["class"];
    variant?: "default" | "outline" | "ghost" | "danger" | "destructive";
    size?: "default" | "sm" | "lg" | "icon";
  }

  const props = withDefaults(defineProps<Props>(), {
    as: "button",
    variant: "default",
    size: "default",
  });

  const classes = computed(() =>
    cn(
      "inline-flex shrink-0 items-center justify-center gap-2 rounded-md text-sm font-medium whitespace-nowrap transition-colors duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-slate-900 focus-visible:ring-offset-2 disabled:pointer-events-none disabled:opacity-50 [&_svg]:size-4 [&_svg]:shrink-0",
      props.size === "default" && "h-9 px-3.5",
      props.size === "sm" && "h-8 px-2.5",
      props.size === "lg" && "h-10 px-4",
      props.size === "icon" && "size-8",
      props.variant === "default" && "bg-slate-950 text-white hover:bg-slate-800",
      props.variant === "outline" &&
        "border border-slate-300 bg-white text-slate-800 shadow-[0_1px_1px_rgb(15_23_42/0.04)] hover:bg-slate-50 hover:text-slate-950",
      props.variant === "ghost" && "text-slate-600 hover:bg-slate-100 hover:text-slate-950",
      props.variant === "danger" && "text-red-700 hover:bg-red-50",
      props.variant === "destructive" && "bg-red-700 text-white hover:bg-red-800",
      props.class
    )
  );
</script>

<template>
  <Primitive :as="as" :as-child="asChild" :class="classes">
    <slot />
  </Primitive>
</template>
