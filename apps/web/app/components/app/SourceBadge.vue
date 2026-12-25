<script setup lang="ts">
  import type { FieldSource } from "@neotamia/ntacorn-contracts";
  import { computed } from "vue";
  import { sourceDescription, sourceLabel } from "~/lib/format";
  import { cn } from "~/lib/utils";

  const props = defineProps<{ source: FieldSource }>();

  // Told apart by fill and border as well as hue, so the four kinds stay distinct in grayscale.
  const CLASSES: Record<FieldSource["kind"], string> = {
    file: "bg-sky-50 text-sky-800 ring-1 ring-inset ring-sky-600/25",
    ui: "bg-slate-800 text-white",
    inherited: "border border-dashed border-slate-400 text-slate-700",
    default: "bg-slate-100 text-slate-500",
  };

  const description = computed(() => sourceDescription(props.source));
</script>

<template>
  <span
    :class="
      cn(
        'inline-flex h-5 items-center gap-1 rounded px-1.5 text-xs font-medium whitespace-nowrap',
        CLASSES[source.kind]
      )
    "
    :title="description"
  >
    {{ sourceLabel(source) }}
    <span v-if="source.kind === 'inherited'" class="font-normal text-slate-500">{{ source.level }}</span>
    <span class="sr-only">: {{ description }}</span>
  </span>
</template>
