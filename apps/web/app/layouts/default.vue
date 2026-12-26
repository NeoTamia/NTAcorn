<script setup lang="ts">
  import { KeyRound } from "@lucide/vue";

  const config = useRuntimeConfig();
  const route = useRoute();
  const { clearToken } = useToken();

  // Projects own everything below them (environments, resources, deployments).
  const sections = computed(() => {
    const onServers = route.path.startsWith("/servers");
    const onGit = route.path.startsWith("/git");
    return [
      { label: "Projects", to: "/", active: !onServers && !onGit },
      { label: "Servers", to: "/servers", active: onServers },
      { label: "Git", to: "/git", active: onGit },
    ];
  });

  const apiHost = computed(() => {
    try {
      return new URL(config.public.apiBaseUrl).host;
    } catch {
      return config.public.apiBaseUrl;
    }
  });

  async function changeToken() {
    clearToken();
    clearNuxtData();
    await navigateTo("/login");
  }
</script>

<template>
  <div class="min-h-screen">
    <header class="sticky top-0 z-10 border-b border-slate-200 bg-white/95 backdrop-blur-sm">
      <div class="mx-auto flex h-14 w-full max-w-6xl items-center gap-4 px-4 sm:px-6">
        <NuxtLink
          to="/"
          class="flex items-center gap-2 rounded-sm text-[0.9375rem] font-semibold tracking-[-0.01em] text-slate-950 focus-visible:outline-2 focus-visible:outline-offset-4 focus-visible:outline-slate-900"
        >
          <AppMark class="size-5" />
          NTAcorn
        </NuxtLink>
        <nav aria-label="Sections" class="flex items-center gap-1">
          <NuxtLink
            v-for="section in sections"
            :key="section.to"
            :to="section.to"
            :aria-current="section.active ? 'page' : undefined"
            :class="[
              'rounded-md px-2 py-1 text-[0.8125rem] transition-colors duration-150 focus-visible:outline-2 focus-visible:outline-slate-900',
              section.active ? 'bg-slate-100 font-medium text-slate-950' : 'text-slate-600 hover:text-slate-950',
            ]"
            >{{ section.label }}</NuxtLink
          >
        </nav>
        <span class="hidden h-4 w-px bg-slate-200 md:block" aria-hidden="true" />
        <span class="hidden truncate font-mono text-xs text-slate-500 md:block" :title="config.public.apiBaseUrl">
          {{ apiHost }}
        </span>
        <span
          class="hidden rounded border border-slate-200 px-1.5 py-0.5 text-[0.6875rem] font-medium text-slate-500 md:inline"
          >Read only</span
        >
        <UiButton variant="ghost" size="sm" class="ml-auto" @click="changeToken">
          <KeyRound />
          Change token
        </UiButton>
      </div>
    </header>
    <main class="mx-auto w-full max-w-6xl px-4 py-6 sm:px-6 sm:py-8">
      <slot />
    </main>
    <!-- Cmd+K / Ctrl+K (lot X, NTA-53). -->
    <PaletteCommandPalette />
  </div>
</template>
