<script setup lang="ts">
  // Sub-navigation of a section (users, settings, Git): links, the current one marked for
  // assistive technologies.
  defineProps<{ label: string; links: { to: string; label: string }[] }>();
  const route = useRoute();
</script>

<template>
  <nav :aria-label="label" class="flex gap-1 overflow-x-auto border-b border-slate-200">
    <NuxtLink
      v-for="link in links"
      :key="link.to"
      :to="link.to"
      :aria-current="route.path === link.to ? 'page' : undefined"
      :class="[
        '-mb-px border-b-2 px-3 py-2 text-[0.8125rem] whitespace-nowrap transition-colors duration-150 focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-slate-900',
        route.path === link.to
          ? 'border-slate-950 font-medium text-slate-950'
          : 'border-transparent text-slate-600 hover:text-slate-950',
      ]"
      >{{ link.label }}</NuxtLink
    >
  </nav>
</template>
