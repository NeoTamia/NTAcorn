<script setup lang="ts">
  import { CircleAlert, CircleCheck, Info, TriangleAlert } from "@lucide/vue";
  import type { HTMLAttributes } from "vue";
  import { cn } from "~/lib/utils";

  // `danger` is announced at once (role alert); the others are polite status messages.
  const props = withDefaults(
    defineProps<{
      class?: HTMLAttributes["class"];
      tone?: "info" | "warning" | "danger" | "success";
      title?: string;
    }>(),
    { tone: "info" }
  );

  const TONES = {
    info: { box: "border-sky-200 bg-sky-50 text-sky-950", icon: Info, iconClass: "text-sky-700" },
    warning: { box: "border-amber-200 bg-amber-50 text-amber-950", icon: TriangleAlert, iconClass: "text-amber-700" },
    danger: { box: "border-red-200 bg-red-50 text-red-950", icon: CircleAlert, iconClass: "text-red-600" },
    success: {
      box: "border-emerald-200 bg-emerald-50 text-emerald-950",
      icon: CircleCheck,
      iconClass: "text-emerald-700",
    },
  } as const;
</script>

<template>
  <div
    :role="props.tone === 'danger' ? 'alert' : 'status'"
    :class="cn('flex gap-3 rounded-lg border px-4 py-3 text-[0.8125rem] leading-5', TONES[props.tone].box, props.class)"
  >
    <component
      :is="TONES[props.tone].icon"
      aria-hidden="true"
      :class="cn('mt-0.5 size-4 shrink-0', TONES[props.tone].iconClass)"
    />
    <div class="min-w-0 flex-1">
      <p v-if="props.title" class="font-medium">{{ props.title }}</p>
      <div :class="props.title ? 'mt-0.5 opacity-90' : ''"><slot /></div>
    </div>
    <div v-if="$slots.actions" class="flex shrink-0 items-start gap-2"><slot name="actions" /></div>
  </div>
</template>
