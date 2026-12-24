<script setup lang="ts">
  import type { NuxtError } from "#app";

  const props = defineProps<{ error: NuxtError }>();
  const notFound = computed(() => props.error.statusCode === 404);
  useHead({ title: notFound.value ? "Page not found" : "Something went wrong" });
</script>

<template>
  <main class="mx-auto flex min-h-screen w-full max-w-3xl flex-col justify-center px-5 py-12 sm:px-8">
    <p class="mb-2 text-sm font-medium tabular-nums text-slate-600">{{ error.statusCode }}</p>
    <h1 class="text-balance text-4xl font-bold tracking-[-0.03em] text-slate-950 sm:text-5xl">
      {{ notFound ? "This page does not exist." : "Something went wrong." }}
    </h1>
    <p class="mt-4 max-w-md text-sm leading-6 text-slate-600">
      {{
        notFound
          ? "The address may be mistyped, or the page has moved."
          : "Try again in a moment, or go back to the start."
      }}
    </p>
    <div class="mt-8">
      <UiButton @click="clearError({ redirect: '/' })">Back to the start</UiButton>
    </div>
  </main>
</template>
