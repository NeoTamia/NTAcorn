<script setup lang="ts">
  import { TabsIndicator, TabsList, TabsRoot, TabsTrigger } from "reka-ui";

  // Tabs synced with a query parameter, so a reload or a shared link opens the same tab.
  const props = defineProps<{ tabs: { value: string; label: string; count?: number | undefined }[]; query?: string }>();

  const route = useRoute();
  const router = useRouter();
  const param = computed(() => props.query ?? "tab");
  const current = computed({
    get: () => {
      const value = route.query[param.value];
      return typeof value === "string" && props.tabs.some(tab => tab.value === value)
        ? value
        : (props.tabs[0]?.value ?? "");
    },
    set: value => {
      void router.replace({ query: { ...route.query, [param.value]: value } });
    },
  });
</script>

<template>
  <TabsRoot v-model="current">
    <TabsList class="relative flex gap-1 overflow-x-auto border-b border-slate-200" :aria-label="query ?? 'Sections'">
      <TabsTrigger
        v-for="tab in tabs"
        :key="tab.value"
        :value="tab.value"
        class="relative -mb-px flex h-10 items-center gap-2 rounded-t-md px-3 text-sm font-medium whitespace-nowrap text-slate-600 transition-colors duration-150 hover:text-slate-950 focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-slate-900 data-[state=active]:text-slate-950"
      >
        {{ tab.label }}
        <span
          v-if="tab.count !== undefined"
          class="rounded bg-slate-100 px-1.5 text-xs font-medium tabular-nums text-slate-600"
          >{{ tab.count }}</span
        >
      </TabsTrigger>
      <TabsIndicator
        class="absolute bottom-0 left-0 h-0.5 w-(--reka-tabs-indicator-size) translate-x-(--reka-tabs-indicator-position) rounded-full bg-slate-950 transition-[width,translate] duration-200 ease-out"
      />
    </TabsList>
    <slot :current="current" />
  </TabsRoot>
</template>
