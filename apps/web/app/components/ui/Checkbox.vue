<script setup lang="ts">
  import { Check } from "@lucide/vue";
  import { CheckboxIndicator, CheckboxRoot } from "reka-ui";
  import type { HTMLAttributes } from "vue";
  import { cn } from "~/lib/utils";

  const props = defineProps<{ class?: HTMLAttributes["class"]; id?: string; disabled?: boolean }>();
  const model = defineModel<boolean>({ default: false });
</script>

<template>
  <CheckboxRoot
    :id="props.id"
    :model-value="model"
    :disabled="props.disabled"
    :class="
      cn(
        'peer inline-flex size-4 shrink-0 items-center justify-center rounded border border-slate-400 bg-white text-white transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-slate-900 disabled:cursor-not-allowed disabled:opacity-50 data-[state=checked]:border-slate-950 data-[state=checked]:bg-slate-950',
        props.class
      )
    "
    @update:model-value="value => (model = value === true)"
  >
    <CheckboxIndicator><Check aria-hidden="true" class="size-3.5" :stroke-width="3" /></CheckboxIndicator>
  </CheckboxRoot>
</template>
