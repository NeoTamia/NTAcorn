<script setup lang="ts">
  import { CircleAlert } from "@lucide/vue";
  import type { ApiFailure } from "~/lib/api-error";

  // The failure of a form or a button, inline: what the API said, and its code for support.
  defineProps<{ failure: ApiFailure | undefined }>();
</script>

<template>
  <div
    v-if="failure"
    role="alert"
    class="flex items-start gap-2 rounded-md border border-red-200 bg-red-50 px-3 py-2 text-[0.8125rem] text-red-900"
  >
    <CircleAlert aria-hidden="true" class="mt-0.5 size-4 shrink-0 text-red-600" />
    <div class="min-w-0">
      <p class="font-medium">{{ failure.title }}</p>
      <p v-if="failure.status === 501" class="mt-0.5 text-red-800">The API does not serve this yet.</p>
      <p v-else-if="failure.status === 403" class="mt-0.5 text-red-800">
        {{ failure.detail ?? "Your role does not allow this." }}
      </p>
      <p v-else-if="failure.detail" class="mt-0.5 break-words text-red-800">{{ failure.detail }}</p>
      <p v-if="failure.code" class="mt-1 font-mono text-xs text-red-700">{{ failure.code }}</p>
    </div>
  </div>
</template>
