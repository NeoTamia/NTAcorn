<script setup lang="ts">
  import { Server } from "@lucide/vue";

  useHead({ title: "Servers" });

  const { data, failure, loading, pending, refresh } = useApiData("servers", api => api.api.v1.servers.get());
  // The local server first, then the remote ones by name.
  const servers = computed(() =>
    (data.value?.items ?? []).toSorted(
      (a, b) => Number(b.kind === "local") - Number(a.kind === "local") || a.name.localeCompare(b.name)
    )
  );
  // Keeps "last seen" and the statuses current while the page is open (heartbeat every 15 s).
  usePolling(() => data.value !== undefined, refresh, 15_000);
</script>

<template>
  <div class="space-y-6">
    <AppPageHeader title="Servers">
      <span v-if="data">{{ servers.length }} {{ servers.length === 1 ? "server" : "servers" }}</span>
      <template #actions><AppRefreshButton :pending="pending" @refresh="refresh()" /></template>
    </AppPageHeader>

    <AppPanel>
      <AppListSkeleton v-if="loading" :rows="3" />
      <AppErrorState v-else-if="failure" :failure="failure" :retrying="pending" @retry="refresh()" />
      <AppEmptyState
        v-else-if="servers.length === 0"
        :icon="Server"
        title="No servers"
        command="acorn server add <slug>"
      >
        Every instance has a local server. Remote Docker nodes join with the token that this command prints.
      </AppEmptyState>
      <div v-else>
        <div
          class="hidden grid-cols-[minmax(0,1fr)_8rem_7rem_7rem_10rem_6.5rem] gap-x-6 border-b border-slate-100 px-4 py-2 text-xs font-medium text-slate-500 lg:grid"
        >
          <span>Server</span><span>Last seen</span><span>Agent</span><span>Docker</span><span>Certificate</span
          ><span class="justify-self-end">Status</span>
        </div>
        <ul class="divide-y divide-slate-100" aria-label="Servers">
          <li v-for="server in servers" :key="server.id">
            <NuxtLink
              :to="`/servers/${server.id}`"
              class="group grid grid-cols-2 gap-x-6 gap-y-1.5 px-4 py-3.5 transition-colors duration-150 hover:bg-slate-50 focus-visible:bg-slate-50 focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-slate-900 lg:grid-cols-[minmax(0,1fr)_8rem_7rem_7rem_10rem_6.5rem] lg:items-center"
            >
              <div class="col-span-2 flex min-w-0 items-start justify-between gap-4 lg:col-span-1">
                <div class="min-w-0">
                  <div class="flex flex-wrap items-baseline gap-x-2.5 gap-y-0.5">
                    <span class="font-medium text-slate-950 group-hover:underline underline-offset-4">{{
                      server.name
                    }}</span>
                    <span class="font-mono text-xs text-slate-500">{{ server.slug }}</span>
                    <span class="text-xs text-slate-500">{{ server.kind }}</span>
                  </div>
                  <p class="mt-0.5 truncate font-mono text-xs text-slate-600">
                    {{ server.endpoint ?? (server.kind === "local" ? "in-process agent" : "not joined yet") }}
                  </p>
                </div>
                <span class="lg:hidden"><AppStatusBadge kind="server" :status="server.status" /></span>
              </div>
              <span class="text-xs text-slate-600">
                <span class="text-slate-500 lg:hidden">Last seen </span>
                <AppTime v-if="server.lastSeenAt" :value="server.lastSeenAt" />
                <template v-else>never</template>
              </span>
              <span class="font-mono text-xs text-slate-600">
                <span class="font-sans text-slate-500 lg:hidden">Agent </span>{{ server.agentVersion ?? "-" }}
              </span>
              <span class="font-mono text-xs text-slate-600">
                <span class="font-sans text-slate-500 lg:hidden">Docker </span>{{ server.dockerVersion ?? "-" }}
              </span>
              <span class="text-xs text-slate-600">
                <AppExpiry v-if="server.certificateExpiresAt" :value="server.certificateExpiresAt" />
                <span v-else class="text-slate-500">{{
                  server.kind === "local" ? "no agent certificate" : "no certificate"
                }}</span>
              </span>
              <span class="hidden justify-self-end lg:block"
                ><AppStatusBadge kind="server" :status="server.status"
              /></span>
            </NuxtLink>
          </li>
        </ul>
      </div>
    </AppPanel>
  </div>
</template>
