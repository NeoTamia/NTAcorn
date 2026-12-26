<script setup lang="ts">
  import { Menu, Search } from "@lucide/vue";
  import { DialogDescription, DialogTitle, DialogTrigger } from "reka-ui";

  const config = useRuntimeConfig();
  const palette = useCommandPalette();
  const menuOpen = ref(false);

  const apiHost = computed(() => {
    try {
      return new URL(config.public.apiBaseUrl).host;
    } catch {
      return config.public.apiBaseUrl;
    }
  });
  const isMac = computed(() => import.meta.client && /Mac|iPhone|iPad/.test(navigator.platform));
</script>

<template>
  <div class="min-h-screen lg:grid lg:grid-cols-[15rem_minmax(0,1fr)]">
    <a
      href="#main"
      class="sr-only z-[70] rounded-md bg-white px-3 py-2 text-sm font-medium text-slate-950 focus:not-sr-only focus:fixed focus:top-3 focus:left-3 focus:outline-2 focus:outline-slate-900"
      >Skip to content</a
    >

    <!-- Sidebar, from the lg breakpoint. -->
    <aside class="sticky top-0 hidden h-screen flex-col border-r border-slate-200 bg-white lg:flex">
      <div class="flex h-14 items-center px-4">
        <NuxtLink
          to="/"
          class="flex items-center gap-2 rounded-sm text-[0.9375rem] font-semibold tracking-[-0.01em] text-slate-950 focus-visible:outline-2 focus-visible:outline-offset-4 focus-visible:outline-slate-900"
        >
          <AppMark class="size-5" />
          NTAcorn
        </NuxtLink>
      </div>
      <div class="flex-1 overflow-y-auto px-3 py-2">
        <AppNav />
      </div>
      <p
        class="truncate border-t border-slate-200 px-4 py-3 font-mono text-[0.6875rem] text-slate-500"
        :title="config.public.apiBaseUrl"
      >
        {{ apiHost }}
      </p>
    </aside>

    <div class="min-w-0">
      <header class="sticky top-0 z-30 border-b border-slate-200 bg-white/95 backdrop-blur-sm">
        <div class="mx-auto flex h-14 w-full max-w-6xl items-center gap-2 px-4 sm:px-6">
          <!-- Navigation sheet, below the lg breakpoint. -->
          <UiDialog v-model:open="menuOpen">
            <DialogTrigger as-child>
              <UiButton variant="ghost" size="icon" class="-ml-1.5 lg:hidden" aria-label="Open the navigation">
                <Menu />
              </UiButton>
            </DialogTrigger>
            <UiSheetContent>
              <DialogTitle class="flex h-14 items-center gap-2 px-4 text-[0.9375rem] font-semibold text-slate-950">
                <AppMark class="size-5" /> NTAcorn
              </DialogTitle>
              <DialogDescription class="sr-only">Sections of NTAcorn</DialogDescription>
              <div class="flex-1 overflow-y-auto px-3 py-2"><AppNav @navigate="menuOpen = false" /></div>
              <p class="truncate border-t border-slate-200 px-4 py-3 font-mono text-[0.6875rem] text-slate-500">
                {{ apiHost }}
              </p>
            </UiSheetContent>
          </UiDialog>
          <NuxtLink
            to="/"
            class="flex items-center gap-2 rounded-sm text-[0.9375rem] font-semibold text-slate-950 focus-visible:outline-2 focus-visible:outline-offset-4 focus-visible:outline-slate-900 lg:hidden"
          >
            <AppMark class="size-5" />
            <span class="sr-only sm:not-sr-only">NTAcorn</span>
          </NuxtLink>

          <!-- Cmd+K palette (lot X): its button shows once the palette registers itself. -->
          <button
            v-if="palette.available.value"
            type="button"
            class="ml-auto flex h-9 items-center gap-2 rounded-md border border-slate-200 bg-slate-50 px-2.5 text-sm text-slate-500 transition-colors hover:text-slate-950 focus-visible:outline-2 focus-visible:outline-slate-900 sm:w-64 lg:ml-0"
            @click="palette.open.value = true"
          >
            <Search aria-hidden="true" class="size-4" />
            <span class="hidden sm:inline">Search</span>
            <span class="ml-auto hidden gap-0.5 sm:flex"
              ><UiKbd>{{ isMac ? "⌘" : "Ctrl" }}</UiKbd
              ><UiKbd>K</UiKbd></span
            >
          </button>

          <div :class="['flex items-center gap-1', palette.available.value ? 'ml-2 lg:ml-auto' : 'ml-auto']">
            <AppUserMenu />
          </div>
        </div>
      </header>

      <main id="main" tabindex="-1" class="mx-auto w-full max-w-6xl px-4 py-6 focus:outline-none sm:px-6 sm:py-8">
        <slot />
      </main>
    </div>

    <!-- Lot X mounts its Cmd+K palette here (components/palette/**). -->
    <PaletteCommandPalette />
    <AppToaster />
  </div>
</template>
