<script setup lang="ts">
  import type { ProjectDefaults } from "@neotamia/ntacorn-contracts";

  // Project defaults, or environment defaults (which have no network scope, NTA-80).
  const props = defineProps<{ defaults: ProjectDefaults; inheritsFrom: "instance" | "project"; network?: boolean }>();

  const rows = computed(() => {
    const limits = props.defaults.limits;
    const items = [
      { label: "TLS", value: props.defaults.tls?.strategy },
      { label: "Strategy", value: props.defaults.strategy },
      {
        label: "Limits",
        value: limits
          ? [limits.cpus && `${limits.cpus} CPU`, limits.memoryMb && `${limits.memoryMb} MB`]
              .filter(Boolean)
              .join(", ") || undefined
          : undefined,
      },
    ];
    return props.network ? [{ label: "Network scope", value: props.defaults.network?.scope }, ...items] : items;
  });
</script>

<template>
  <dl class="grid grid-cols-2 gap-x-6 gap-y-3 sm:grid-cols-4">
    <div v-for="row in rows" :key="row.label" class="min-w-0">
      <dt class="text-xs text-slate-500">{{ row.label }}</dt>
      <dd v-if="row.value" class="mt-0.5 truncate font-mono text-[0.8125rem] text-slate-900">{{ row.value }}</dd>
      <dd v-else class="mt-0.5 text-[0.8125rem] text-slate-500">from {{ inheritsFrom }}</dd>
    </div>
  </dl>
</template>
