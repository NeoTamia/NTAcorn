<script setup lang="ts">
  import { ChevronRight } from "@lucide/vue";

  defineProps<{ items: { label: string; to?: string | undefined }[] }>();
</script>

<template>
  <nav aria-label="Breadcrumb" class="mb-4">
    <ol class="flex flex-wrap items-center gap-1 text-[0.8125rem] text-slate-500">
      <li v-for="(item, index) in items" :key="index" class="flex min-w-0 items-center gap-1">
        <ChevronRight v-if="index > 0" aria-hidden="true" class="size-3.5 shrink-0 text-slate-400" />
        <NuxtLink
          v-if="item.to"
          :to="item.to"
          class="truncate rounded-sm hover:text-slate-950 hover:underline underline-offset-4 focus-visible:outline-2 focus-visible:outline-slate-900"
          >{{ item.label }}</NuxtLink
        >
        <span v-else aria-current="page" class="truncate text-slate-800">{{ item.label }}</span>
      </li>
    </ol>
  </nav>
</template>
