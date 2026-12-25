<script setup lang="ts">
  import { computed } from "vue";
  import { statusTone, type StatusKind, type Tone } from "~/lib/status";
  import { cn } from "~/lib/utils";

  const props = defineProps<{ kind: StatusKind; status: string }>();

  const TONE_CLASSES: Record<Tone, { badge: string; dot: string }> = {
    neutral: { badge: "bg-slate-100 text-slate-700 ring-slate-500/15", dot: "bg-slate-400" },
    progress: { badge: "bg-sky-50 text-sky-800 ring-sky-600/20", dot: "bg-sky-500" },
    success: { badge: "bg-emerald-50 text-emerald-800 ring-emerald-600/20", dot: "bg-emerald-500" },
    warning: { badge: "bg-amber-50 text-amber-900 ring-amber-600/25", dot: "bg-amber-500" },
    danger: { badge: "bg-red-50 text-red-800 ring-red-600/20", dot: "bg-red-500" },
  };

  const tone = computed(() => TONE_CLASSES[statusTone(props.kind, props.status)]);
</script>

<template>
  <span
    :class="
      cn(
        'inline-flex h-6 items-center gap-1.5 rounded-full px-2 text-xs font-medium whitespace-nowrap ring-1 ring-inset',
        tone.badge
      )
    "
  >
    <span aria-hidden="true" :class="cn('size-1.5 rounded-full', tone.dot)" />
    {{ status }}
  </span>
</template>
