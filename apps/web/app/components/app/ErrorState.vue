<script setup lang="ts">
  import { CircleAlert, RefreshCw } from "@lucide/vue";
  import type { ApiFailure } from "~/lib/api-error";

  defineProps<{ failure: ApiFailure; retrying?: boolean }>();
  const emit = defineEmits<{ retry: [] }>();
</script>

<template>
  <div role="alert" class="flex flex-col items-start gap-3 px-4 py-8 sm:flex-row sm:gap-4">
    <CircleAlert aria-hidden="true" class="mt-0.5 size-5 shrink-0 text-red-600" />
    <div class="min-w-0 flex-1">
      <p class="text-sm font-medium text-slate-950">{{ failure.title }}</p>
      <p v-if="failure.status === 501" class="mt-1 text-[0.8125rem] leading-5 text-slate-600">
        The API does not serve this yet. It will appear here once the endpoint is implemented.
      </p>
      <p v-else-if="failure.detail" class="mt-1 text-[0.8125rem] leading-5 text-slate-600">{{ failure.detail }}</p>
      <p v-if="failure.code || failure.requestId" class="mt-2 font-mono text-xs text-slate-500">
        <span v-if="failure.code">{{ failure.code }}</span>
        <span v-if="failure.code && failure.requestId"> / </span>
        <span v-if="failure.requestId">request {{ failure.requestId }}</span>
      </p>
    </div>
    <UiButton variant="outline" size="sm" :disabled="retrying" @click="emit('retry')">
      <RefreshCw :class="retrying ? 'animate-spin' : ''" />
      Try again
    </UiButton>
  </div>
</template>
