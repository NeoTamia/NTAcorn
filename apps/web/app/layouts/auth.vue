<script setup lang="ts">
  const config = useRuntimeConfig();
</script>

<template>
  <div class="flex min-h-screen flex-col">
    <main id="main" class="flex flex-1 items-start justify-center px-4 py-12 sm:items-center">
      <div class="w-full max-w-sm">
        <NuxtLink
          to="/"
          class="inline-flex items-center gap-2 rounded-sm text-slate-950 focus-visible:outline-2 focus-visible:outline-offset-4 focus-visible:outline-slate-900"
        >
          <AppMark class="size-6" />
          <span class="text-xl font-semibold tracking-[-0.01em]">NTAcorn</span>
        </NuxtLink>
        <div class="mt-6"><slot /></div>
      </div>
    </main>
    <footer class="px-4 py-4 text-center font-mono text-xs text-slate-400">{{ config.public.apiBaseUrl }}</footer>
    <AppToaster />
  </div>
</template>
