<script setup lang="ts">
  import type { ApiFailure } from "~/lib/api-error";

  // A failed write, inline in its form or dialog. The problem document's title and detail are safe
  // to show; the code and request id help an administrator find the request in the API logs.
  defineProps<{ failure: ApiFailure }>();
</script>

<template>
  <UiAlert tone="danger" :title="failure.title">
    <p v-if="failure.status === 403">Your role does not allow this action. Ask an administrator of the project.</p>
    <p v-else-if="failure.status === 501">The API does not serve this yet.</p>
    <p v-else-if="failure.detail">{{ failure.detail }}</p>
    <p v-if="failure.property" class="mt-0.5">
      Field: <span class="font-mono text-xs">{{ failure.property }}</span>
    </p>
    <p v-if="failure.code || failure.requestId" class="mt-1 font-mono text-xs opacity-80">
      <span v-if="failure.code">{{ failure.code }}</span>
      <span v-if="failure.code && failure.requestId"> / </span>
      <span v-if="failure.requestId">request {{ failure.requestId }}</span>
    </p>
  </UiAlert>
</template>
