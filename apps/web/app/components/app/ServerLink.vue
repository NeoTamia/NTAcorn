<script setup lang="ts">
  import { Server } from "@lucide/vue";

  const props = defineProps<{ serverId: string | undefined }>();

  const { serverOf } = useServerDirectory();
  const target = computed(() => serverOf(props.serverId));
</script>

<template>
  <span class="inline-flex items-center gap-2">
    <NuxtLink
      :to="target.to"
      class="inline-flex items-center gap-1 rounded-sm text-xs hover:text-slate-950 hover:underline underline-offset-4 focus-visible:outline-2 focus-visible:outline-slate-900"
    >
      <Server aria-hidden="true" class="size-3.5 text-slate-400" />
      <span class="sr-only">Server </span>{{ target.label }}
    </NuxtLink>
    <!-- Only a server that cannot take deployments right now earns a badge. -->
    <AppStatusBadge
      v-if="target.server && target.server.status !== 'online'"
      kind="server"
      :status="target.server.status"
    />
  </span>
</template>
