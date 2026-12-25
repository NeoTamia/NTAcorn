<script setup lang="ts">
  import { computed } from "vue";
  import { formatAbsolute, formatRelative } from "~/lib/format";

  const props = defineProps<{ value: Date; absolute?: boolean }>();

  const iso = computed(() => props.value.toISOString());
  const label = computed(() => (props.absolute ? formatAbsolute(props.value) : formatRelative(props.value)));
</script>

<template>
  <time :datetime="iso" :title="formatAbsolute(value)" class="tabular-nums">{{ label }}</time>
</template>
