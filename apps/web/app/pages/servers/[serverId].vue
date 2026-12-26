<script setup lang="ts">
  import { KeyRound, Layers, Pencil, Trash2 } from "@lucide/vue";
  import { unwrap } from "@neotamia/ntacorn-api-client";
  import { LOCAL_SERVER_ID, type RotateJoinTokenResult } from "@neotamia/ntacorn-contracts";
  import { shortHash } from "~/lib/format";
  import { useAction } from "~/lib/ops/action";

  const route = useRoute();
  const serverId = computed(() => String(route.params.serverId));

  const server = useApiData(
    () => `server:${serverId.value}`,
    api => api.api.v1.servers({ serverId: serverId.value }).get()
  );
  usePolling(() => server.data.value !== undefined, server.refresh, 15_000);

  // The API has no environment listing per server: walk the projects and keep the environments that
  // deploy here. An environment without serverId comes from an M1 API and runs on the local server.
  const environments = useApiData(
    () => `server:${serverId.value}:environments`,
    async api => {
      const { items: projects } = await unwrap(api.api.v1.projects.get());
      const lists = await Promise.all(
        projects.map(async project => {
          const { items } = await unwrap(api.api.v1.projects({ projectId: project.id }).environments.get());
          return items
            .filter(environment => (environment.serverId ?? LOCAL_SERVER_ID) === serverId.value)
            .map(environment => ({ environment, project }));
        })
      );
      const items = lists
        .flat()
        .toSorted(
          (a, b) => a.project.name.localeCompare(b.project.name) || a.environment.name.localeCompare(b.environment.name)
        );
      return { data: { items }, error: null };
    }
  );
  const placed = computed(() => environments.data.value?.items ?? []);

  const title = computed(() => server.data.value?.name ?? "Server");
  useHead({ title });

  // Operations (lot X): a new join token, the name and base domain, removal. The local server is
  // created by the migration and has no token.
  const canManage = useCan("manageServers", () => ({ type: "Server" as const, id: serverId.value }));
  const remote = computed(() => server.data.value !== undefined && server.data.value.kind !== "local");
  usePolling(() => server.data.value?.status === "pending", server.refresh, 3000);

  const rotation = ref<RotateJoinTokenResult>();
  const rotating = ref(false);
  const rotate = useAction();
  async function newToken() {
    rotation.value = undefined;
    rotating.value = true;
    const result = await rotate.run(api => api.api.v1.servers({ serverId: serverId.value })["join-token"].post());
    if (result) rotation.value = result;
  }
  watch(rotating, open => {
    if (!open) rotation.value = undefined;
  });

  const editing = ref(false);
  const editForm = reactive({ name: "", baseDomain: "" });
  const edit = useAction();
  function openEdit() {
    editForm.name = server.data.value?.name ?? "";
    editForm.baseDomain = server.data.value?.baseDomain ?? "";
    edit.reset();
    editing.value = true;
  }
  async function saveEdit() {
    const baseDomain = editForm.baseDomain.trim().toLowerCase();
    const result = await edit.run(api =>
      api.api.v1.servers({ serverId: serverId.value }).patch({
        name: editForm.name.trim(),
        baseDomain: baseDomain === "" ? null : baseDomain,
      })
    );
    if (!result) return;
    editing.value = false;
    void server.refresh();
  }

  const removing = ref(false);
  const removal = useAction();
  async function remove() {
    const result = await removal.run(api => api.api.v1.servers({ serverId: serverId.value }).delete());
    if (!result) return;
    removing.value = false;
    await navigateTo("/servers");
  }

  function refreshAll() {
    void server.refresh();
    void environments.refresh();
  }
</script>

<template>
  <div class="space-y-6">
    <AppBreadcrumbs :items="[{ label: 'Servers', to: '/servers' }, { label: title }]" />

    <AppPanel v-if="server.failure.value">
      <AppErrorState :failure="server.failure.value" :retrying="server.pending.value" @retry="server.refresh()" />
    </AppPanel>

    <template v-else>
      <div v-if="server.loading.value" class="space-y-3" role="status" aria-label="Loading">
        <UiSkeleton class="h-6 w-48" />
        <UiSkeleton class="h-4 w-80 max-w-full" />
      </div>
      <template v-else-if="server.data.value">
        <AppPageHeader :title="server.data.value.name">
          <span class="font-mono text-xs">{{ server.data.value.slug }}</span>
          <AppStatusBadge kind="server" :status="server.data.value.status" />
          <span class="text-xs">{{ server.data.value.kind }}</span>
          <span class="text-xs">
            Last seen
            <AppTime v-if="server.data.value.lastSeenAt" :value="server.data.value.lastSeenAt" />
            <template v-else>never</template>
          </span>
          <template #actions>
            <AppRefreshButton :pending="server.pending.value || environments.pending.value" @refresh="refreshAll" />
            <template v-if="canManage && remote">
              <UiButton variant="outline" size="sm" @click="newToken"><KeyRound /> New join token</UiButton>
              <UiButton variant="outline" size="sm" @click="openEdit"><Pencil /> Edit</UiButton>
              <UiButton variant="danger" size="sm" @click="removing = true"><Trash2 /> Remove</UiButton>
            </template>
          </template>
        </AppPageHeader>

        <AppPanel v-if="server.data.value.status === 'pending'">
          <AppEmptyState title="Waiting for the agent to join">
            Run the join command shown when the server was added on the node. A lost or expired token is replaced with
            "New join token"; this page follows the agent until it is online.
          </AppEmptyState>
        </AppPanel>

        <UiDialog
          v-model:open="rotating"
          :title="`New join token for ${server.data.value.name}`"
          description="The previous unused tokens of this server are revoked."
        >
          <div v-if="rotation" class="space-y-3">
            <OpsOneTimeSecret label="Join command" :value="rotation.joinCommand" multiline />
            <p class="text-xs text-slate-600">The token expires <AppTime :value="rotation.expiresAt" />.</p>
          </div>
          <OpsFormError v-else-if="rotate.failure.value" :failure="rotate.failure.value" />
          <p v-else class="text-[0.8125rem] text-slate-600" role="status">Issuing a token...</p>
          <template #footer><UiButton variant="outline" @click="rotating = false">Done</UiButton></template>
        </UiDialog>

        <UiDialog v-model:open="editing" :title="`Edit ${server.data.value.name}`">
          <form id="edit-server" class="space-y-4" @submit.prevent="saveEdit">
            <OpsField id="edit-server-name" label="Name">
              <UiInput id="edit-server-name" v-model="editForm.name" required :maxlength="100" />
            </OpsField>
            <OpsField
              id="edit-server-domain"
              label="Base domain"
              optional
              hint="Empty: the instance base domain. Attached domains keep their names."
            >
              <UiInput id="edit-server-domain" v-model="editForm.baseDomain" />
            </OpsField>
            <OpsFormError :failure="edit.failure.value" />
          </form>
          <template #footer>
            <UiButton variant="outline" @click="editing = false">Cancel</UiButton>
            <UiButton type="submit" form="edit-server" :disabled="edit.pending.value">Save</UiButton>
          </template>
        </UiDialog>

        <OpsConfirmDialog
          v-model:open="removing"
          :title="`Remove ${server.data.value.name}?`"
          confirm-label="Remove server"
          :pending="removal.pending.value"
          :failure="removal.failure.value"
          @confirm="remove"
        >
          The control plane forgets this node and its certificate. A server that still hosts environments cannot be
          removed: move them first.
        </OpsConfirmDialog>

        <dl
          class="grid grid-cols-2 gap-x-6 gap-y-3 rounded-lg border border-slate-200 bg-white px-4 py-3.5 md:grid-cols-[minmax(0,2fr)_repeat(3,minmax(0,1fr))]"
        >
          <div class="col-span-2 min-w-0 md:col-span-1">
            <dt class="text-xs text-slate-500">Endpoint</dt>
            <dd class="mt-0.5 truncate font-mono text-[0.8125rem] text-slate-900" :title="server.data.value.endpoint">
              {{
                server.data.value.endpoint ?? (server.data.value.kind === "local" ? "in-process agent" : "not joined")
              }}
            </dd>
          </div>
          <div>
            <dt class="text-xs text-slate-500">Agent version</dt>
            <dd class="mt-0.5 font-mono text-[0.8125rem] text-slate-900">
              {{ server.data.value.agentVersion ?? "-" }}
            </dd>
          </div>
          <div>
            <dt class="text-xs text-slate-500">Docker version</dt>
            <dd class="mt-0.5 font-mono text-[0.8125rem] text-slate-900">
              {{ server.data.value.dockerVersion ?? "-" }}
            </dd>
          </div>
          <div>
            <dt class="text-xs text-slate-500">Agent certificate</dt>
            <dd class="mt-0.5 text-[0.8125rem]">
              <AppExpiry
                v-if="server.data.value.certificateExpiresAt"
                :value="server.data.value.certificateExpiresAt"
              />
              <span v-else class="text-slate-600">none</span>
            </dd>
          </div>
          <div class="min-w-0">
            <dt class="text-xs text-slate-500">Base domain</dt>
            <dd class="mt-0.5 truncate font-mono text-[0.8125rem] text-slate-900">
              {{ server.data.value.baseDomain ?? "instance default" }}
            </dd>
          </div>
          <div class="col-span-2 min-w-0">
            <dt class="text-xs text-slate-500">Certificate SHA-256</dt>
            <dd
              class="mt-0.5 truncate font-mono text-[0.8125rem] text-slate-900"
              :title="server.data.value.certificateFingerprint"
            >
              {{
                server.data.value.certificateFingerprint
                  ? shortHash(server.data.value.certificateFingerprint, 24)
                  : "not pinned"
              }}
            </dd>
          </div>
          <div>
            <dt class="text-xs text-slate-500">Created</dt>
            <dd class="mt-0.5 text-[0.8125rem] text-slate-900"><AppTime :value="server.data.value.createdAt" /></dd>
          </div>
        </dl>

        <AppPanel title="Environments" description="Environments that deploy to this server.">
          <AppListSkeleton v-if="environments.loading.value" :rows="2" />
          <AppErrorState
            v-else-if="environments.failure.value"
            :failure="environments.failure.value"
            :retrying="environments.pending.value"
            @retry="environments.refresh()"
          />
          <AppEmptyState
            v-else-if="placed.length === 0"
            :icon="Layers"
            title="No environments on this server"
            :command="`acorn env create <slug> --server ${server.data.value.slug}`"
          >
            An environment deploys to one server, chosen when it is created or moved with
            <code class="font-mono">acorn env update</code>.
          </AppEmptyState>
          <ul v-else class="divide-y divide-slate-100" aria-label="Environments on this server">
            <li v-for="{ environment, project } in placed" :key="environment.id">
              <NuxtLink
                :to="`/projects/${project.id}?env=${environment.slug}`"
                class="group grid gap-x-6 gap-y-1 px-4 py-3.5 transition-colors duration-150 hover:bg-slate-50 focus-visible:bg-slate-50 focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-slate-900 sm:grid-cols-[minmax(0,1fr)_auto] sm:items-center"
              >
                <div class="min-w-0">
                  <div class="flex flex-wrap items-baseline gap-x-2.5 gap-y-0.5">
                    <span class="font-medium text-slate-950 group-hover:underline underline-offset-4">{{
                      environment.name
                    }}</span>
                    <span class="font-mono text-xs text-slate-500">{{ environment.slug }}</span>
                    <span class="text-xs text-slate-500">{{ environment.kind }}</span>
                    <AppStatusBadge
                      v-if="environment.status !== 'active'"
                      kind="lifecycle"
                      :status="environment.status"
                    />
                  </div>
                  <p class="mt-0.5 truncate text-[0.8125rem] text-slate-600">
                    {{ project.name }} <span class="font-mono text-xs text-slate-500">{{ project.slug }}</span>
                  </p>
                </div>
                <span class="text-xs text-slate-500">Updated <AppTime :value="environment.updatedAt" /></span>
              </NuxtLink>
            </li>
          </ul>
        </AppPanel>
      </template>
    </template>
  </div>
</template>
