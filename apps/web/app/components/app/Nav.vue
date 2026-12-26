<script setup lang="ts">
  import { activeSection, NAV_SECTIONS } from "~/lib/navigation";

  const emit = defineEmits<{ navigate: [] }>();
  const route = useRoute();
  const active = computed(() => activeSection(route.path));
</script>

<template>
  <nav aria-label="Sections">
    <ul class="space-y-0.5">
      <li v-for="section in NAV_SECTIONS" :key="section.to">
        <NuxtLink
          :to="section.to"
          :aria-current="active === section ? 'page' : undefined"
          :class="[
            'flex h-9 items-center gap-2.5 rounded-md px-2.5 text-sm transition-colors duration-150 focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-slate-900',
            active === section
              ? 'bg-slate-100 font-medium text-slate-950'
              : 'text-slate-600 hover:bg-slate-50 hover:text-slate-950',
          ]"
          @click="emit('navigate')"
        >
          <component :is="section.icon" aria-hidden="true" class="size-4 shrink-0" />
          {{ section.label }}
        </NuxtLink>
      </li>
    </ul>
  </nav>
</template>
