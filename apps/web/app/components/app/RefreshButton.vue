<script setup lang="ts">
  import { RefreshCw } from "@lucide/vue";

  defineProps<{ pending?: boolean }>();
  const emit = defineEmits<{ refresh: [] }>();
</script>

<template>
  <UiButton variant="outline" size="sm" :disabled="pending" @click="emit('refresh')">
    <RefreshCw :class="pending ? 'animate-spin' : ''" />
    Refresh
  </UiButton>
</template>
