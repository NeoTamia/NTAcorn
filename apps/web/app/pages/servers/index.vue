<script setup lang="ts">
  import { Plus, Server } from "@lucide/vue";
  import type { CreateServerResult } from "@neotamia/ntacorn-contracts";

  useHead({ title: "Servers" });

  const { data, failure, loading, pending, refresh } = useApiData("servers", api => api.api.v1.servers.get());
  const canManage = useCan("manageServers", "Server");

  // Adding a server (spec M2 4.3): the join token and command come back once, in this answer.
  const adding = ref(false);
  const form = reactive({ slug: "", name: "", baseDomain: "", endpointHost: "" });
  const created = ref<CreateServerResult>();
  const create = useMutation(api =>
    api.api.v1.servers.post({
      slug: form.slug.trim(),
      name: form.name.trim() || form.slug.trim(),
      ...(form.baseDomain.trim() ? { baseDomain: form.baseDomain.trim().toLowerCase() } : {}),
      ...(form.endpointHost.trim() ? { expectedEndpointHost: form.endpointHost.trim() } : {}),
    })
  );
  function openAdd() {
    Object.assign(form, { slug: "", name: "", baseDomain: "", endpointHost: "" });
    created.value = undefined;
    create.reset();
    adding.value = true;
  }
  async function submit() {
    const result = await create.run();
    if (!result) return;
    created.value = result;
    void refresh();
  }
  // The join token stays in memory only while the dialog is open.
  watch(adding, open => {
    if (!open) created.value = undefined;
  });
  // The local server first, then the remote ones by name.
  const servers = computed(() =>
    (data.value?.items ?? []).toSorted(
      (a, b) => Number(b.kind === "local") - Number(a.kind === "local") || a.name.localeCompare(b.name)
    )
  );
  // Keeps "last seen" and the statuses current while the page is open (heartbeat every 15 s), and
  // follows a joining agent closely until it is online.
  usePolling(() => data.value !== undefined, refresh, 15_000);
  const joining = computed(() => servers.value.some(server => server.status === "pending"));
  usePolling(() => joining.value, refresh, 3000);
</script>

<template>
  <div class="space-y-6">
    <AppPageHeader title="Servers">
      <span v-if="data">{{ servers.length }} {{ servers.length === 1 ? "server" : "servers" }}</span>
      <template #actions>
        <AppRefreshButton :pending="pending" @refresh="refresh()" />
        <UiButton v-if="canManage" size="sm" @click="openAdd"><Plus /> Add server</UiButton>
      </template>
    </AppPageHeader>

    <OpsDialog
      v-model:open="adding"
      :title="created ? `Join ${created.server.name}` : 'Add a server'"
      :description="
        created
          ? 'Run this on the node, next to deploy/agent/compose.yaml. The agent joins over mutual TLS.'
          : 'A Docker node that runs acorn-agent. It joins with a one-time token.'
      "
    >
      <div v-if="created" class="space-y-4">
        <OpsOneTimeSecret label="Join command" :value="created.joinCommand" />
        <p class="text-xs text-slate-600">
          The token expires <AppTime :value="created.expiresAt" />. A lost token is replaced from the server's page.
        </p>
        <p class="flex items-center gap-2 text-[0.8125rem] text-slate-700" aria-live="polite">
          Status
          <AppStatusBadge
            kind="server"
            :status="servers.find(server => server.id === created?.server.id)?.status ?? created.server.status"
          />
        </p>
      </div>
      <form v-else id="add-server" class="space-y-4" @submit.prevent="submit">
        <OpsField id="server-slug" label="Slug" hint="Lowercase letters, digits and dashes; names its objects.">
          <UiInput id="server-slug" v-model="form.slug" required :maxlength="32" placeholder="node-2" />
        </OpsField>
        <OpsField id="server-name" label="Name" optional>
          <UiInput id="server-name" v-model="form.name" :maxlength="100" placeholder="Node 2" />
        </OpsField>
        <OpsField
          id="server-domain"
          label="Base domain"
          optional
          hint="Platform hostnames of its environments; default the instance base domain."
        >
          <UiInput id="server-domain" v-model="form.baseDomain" placeholder="node-2.example.com" />
        </OpsField>
        <OpsField
          id="server-endpoint-host"
          label="Agent host"
          optional
          hint="The only host its agent may join from; any host when empty."
        >
          <UiInput id="server-endpoint-host" v-model="form.endpointHost" placeholder="node-2.example.com" />
        </OpsField>
        <OpsFormError :failure="create.failure.value" />
      </form>
      <template #footer>
        <UiButton v-if="created" variant="outline" @click="adding = false">Done</UiButton>
        <template v-else>
          <UiButton variant="outline" @click="adding = false">Cancel</UiButton>
          <UiButton type="submit" form="add-server" :disabled="create.pending.value">Add server</UiButton>
        </template>
      </template>
    </OpsDialog>

    <AppPanel>
      <AppListSkeleton v-if="loading" :rows="3" />
      <AppErrorState v-else-if="failure" :failure="failure" :retrying="pending" @retry="refresh()" />
      <AppEmptyState v-else-if="servers.length === 0" :icon="Server" title="No servers">
        Every instance has a local server. Remote Docker nodes join with the token that "Add server" prints.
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
