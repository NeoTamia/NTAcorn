<script setup lang="ts">
  import { computed } from "vue";
  import { expiryTone, type Tone } from "~/lib/status";

  const props = defineProps<{ value: Date }>();

  // Colour repeats the wording ("expired", the relative date), it never replaces it.
  const TONE_CLASSES: Partial<Record<Tone, string>> = { danger: "text-red-700", warning: "text-amber-800" };
  const tone = computed(() => expiryTone(props.value));
</script>

<template>
  <span :class="TONE_CLASSES[tone] ?? 'text-slate-600'">
    {{ tone === "danger" ? "expired" : "expires" }} <AppTime :value="value" />
  </span>
</template>
