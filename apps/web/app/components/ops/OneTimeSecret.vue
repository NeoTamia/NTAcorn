<script setup lang="ts">
  import { Check, Copy, TriangleAlert } from "@lucide/vue";
  import { copyText } from "~/lib/ops/clipboard";

  // A secret the API returns once (join command, invitation link, API token): shown with a copy
  // button and a warning, and never stored by the page beyond this component's life.
  const props = defineProps<{ label: string; value: string; multiline?: boolean }>();

  const copied = ref(false);
  const refused = ref(false);
  let timer: ReturnType<typeof setTimeout> | undefined;

  async function copy() {
    const done = await copyText(props.value);
    copied.value = done;
    refused.value = !done;
    clearTimeout(timer);
    timer = setTimeout(() => (copied.value = false), 2000);
  }
  onBeforeUnmount(() => clearTimeout(timer));
</script>

<template>
  <div class="space-y-2">
    <div class="flex items-center justify-between gap-3">
      <span class="text-xs font-medium text-slate-700">{{ label }}</span>
      <UiButton variant="outline" size="sm" :aria-label="`Copy ${label.toLowerCase()}`" @click="copy">
        <Check v-if="copied" />
        <Copy v-else />
        {{ copied ? "Copied" : "Copy" }}
      </UiButton>
    </div>
    <pre
      :class="[
        'rounded-md border border-slate-200 bg-slate-50 px-3 py-2 font-mono text-xs text-slate-900 select-all',
        multiline ? 'overflow-x-auto whitespace-pre' : 'break-all whitespace-pre-wrap',
      ]"
      data-testid="one-time-secret"
      >{{ value }}</pre>
    <p class="flex items-start gap-1.5 text-xs text-amber-800">
      <TriangleAlert aria-hidden="true" class="mt-px size-3.5 shrink-0" />
      Shown once: NTAcorn keeps only a hash. Copy it now.
    </p>
    <p v-if="refused" role="status" class="text-xs text-slate-600">
      The browser refused the clipboard: select the text and copy it by hand.
    </p>
    <p v-else class="sr-only" role="status" aria-live="polite">{{ copied ? `${label} copied` : "" }}</p>
  </div>
</template>
