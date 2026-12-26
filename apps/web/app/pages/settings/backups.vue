<script setup lang="ts">
  import { Archive, Plus, Trash2 } from "@lucide/vue";
  import type { BackupDestinationConfig, BackupDestinationSettings } from "@neotamia/ntacorn-contracts";
  import { useAction } from "~/lib/ops/action";
  import { SETTINGS_SECTIONS } from "~/lib/ops/settings";

  // Backup destinations (M5-I, NTA-29): a folder of the node that runs the backup, or an
  // S3-compatible bucket. Credentials go in and never come back: a destination shows its location.
  // Policies are set on each resource, in its Backups tab.
  useHead({ title: "Backups" });

  const destinations = useApiData("backup-destinations", api => api.api.v1["backup-destinations"].get());
  const canManage = useCan("manageInstance", "InstanceSettings");
  const { notify } = useToasts();

  const KIND_OPTIONS = [
    { value: "s3", label: "S3-compatible bucket" },
    { value: "local", label: "Folder of the node" },
  ] as const;
  const adding = ref(false);
  const form = reactive({
    name: "",
    kind: "s3" as "s3" | "local",
    path: "",
    endpoint: "",
    region: "",
    bucket: "",
    prefix: "",
    accessKeyId: "",
    secretAccessKey: "",
    virtualHostedStyle: false,
  });
  const add = useAction();
  function openAdd() {
    Object.assign(form, {
      name: "",
      kind: "s3",
      path: "",
      endpoint: "",
      region: "",
      bucket: "",
      prefix: "",
      accessKeyId: "",
      secretAccessKey: "",
      virtualHostedStyle: false,
    });
    add.reset();
    adding.value = true;
  }
  // The credentials leave memory with the dialog.
  watch(adding, open => {
    if (!open) Object.assign(form, { accessKeyId: "", secretAccessKey: "" });
  });
  const optional = (value: string) => value.trim() || undefined;
  function settingsOf(): BackupDestinationSettings {
    if (form.kind === "local") return { kind: "local", path: form.path.trim() };
    return {
      kind: "s3",
      bucket: form.bucket.trim(),
      accessKeyId: form.accessKeyId.trim(),
      secretAccessKey: form.secretAccessKey,
      ...(optional(form.endpoint) ? { endpoint: form.endpoint.trim() } : {}),
      ...(optional(form.region) ? { region: form.region.trim() } : {}),
      ...(optional(form.prefix) ? { prefix: form.prefix.trim() } : {}),
      ...(form.virtualHostedStyle ? { virtualHostedStyle: true } : {}),
    };
  }
  async function submit() {
    const result = await add.run(api =>
      api.api.v1["backup-destinations"].post({ name: form.name.trim(), settings: settingsOf() })
    );
    if (!result) return;
    adding.value = false;
    notify({ tone: "success", title: `Destination ${result.name} added`, description: result.location });
    void destinations.refresh();
  }

  const doomed = ref<BackupDestinationConfig>();
  const removing = ref(false);
  const removal = useAction();
  function openRemove(destination: BackupDestinationConfig) {
    doomed.value = destination;
    removal.reset();
    removing.value = true;
  }
  async function remove() {
    const destinationId = doomed.value?.id;
    if (!destinationId) return;
    if (!(await removal.run(api => api.api.v1["backup-destinations"]({ destinationId }).delete()))) return;
    removing.value = false;
    void destinations.refresh();
  }
</script>

<template>
  <div class="space-y-6">
    <AppPageHeader title="Settings">
      <span>Where the backups of volumes and PostgreSQL databases go</span>
      <template #actions>
        <AppRefreshButton :pending="destinations.pending.value" @refresh="destinations.refresh()" />
      </template>
    </AppPageHeader>
    <OpsSectionNav label="Settings" :links="SETTINGS_SECTIONS" />

    <AppPanel
      title="Backup destinations"
      description="S3 credentials are stored encrypted and never shown again. A folder is on the server that runs the backup."
    >
      <template v-if="canManage" #actions>
        <UiButton size="sm" @click="openAdd"><Plus /> Add destination</UiButton>
      </template>
      <AppListSkeleton v-if="destinations.loading.value" :rows="2" />
      <AppErrorState
        v-else-if="destinations.failure.value"
        :failure="destinations.failure.value"
        :retrying="destinations.pending.value"
        @retry="destinations.refresh()"
      />
      <AppEmptyState
        v-else-if="(destinations.data.value?.items.length ?? 0) === 0"
        :icon="Archive"
        title="No backup destination"
      >
        Add a bucket or a folder, then a backup policy in the Backups tab of a resource.
      </AppEmptyState>
      <ul v-else class="divide-y divide-slate-100" aria-label="Backup destinations">
        <li
          v-for="destination in destinations.data.value?.items"
          :key="destination.id"
          class="grid gap-x-6 gap-y-1.5 px-4 py-3 md:grid-cols-[minmax(0,1fr)_minmax(0,1.4fr)_auto] md:items-center"
        >
          <p class="flex min-w-0 items-center gap-2 font-medium text-slate-950">
            {{ destination.name }}
            <UiBadge variant="outline">{{ destination.kind }}</UiBadge>
          </p>
          <p class="min-w-0 truncate font-mono text-xs text-slate-600" :title="destination.location">
            {{ destination.location }}
          </p>
          <div v-if="canManage">
            <UiButton
              variant="danger"
              size="sm"
              :aria-label="`Remove ${destination.name}`"
              @click="openRemove(destination)"
              ><Trash2 /> Remove</UiButton
            >
          </div>
        </li>
      </ul>
    </AppPanel>

    <OpsDialog
      v-model:open="adding"
      title="Add a backup destination"
      description="Its credentials are stored encrypted and never shown again."
    >
      <form id="add-destination" class="space-y-4" @submit.prevent="submit">
        <OpsField id="destination-name" label="Name">
          <UiInput id="destination-name" v-model="form.name" required :maxlength="100" />
        </OpsField>
        <OpsField id="destination-kind" label="Kind">
          <OpsSelect id="destination-kind" v-model="form.kind" :options="KIND_OPTIONS" />
        </OpsField>
        <OpsField
          v-if="form.kind === 'local'"
          id="destination-path"
          label="Folder"
          hint="An absolute path on the server of each resource backed up here."
        >
          <UiInput id="destination-path" v-model="form.path" required pattern="/.*" placeholder="/srv/backups" />
        </OpsField>
        <template v-else>
          <OpsField id="destination-endpoint" label="Endpoint" optional hint="Default: AWS for the region.">
            <UiInput id="destination-endpoint" v-model="form.endpoint" type="url" placeholder="https://s3.example" />
          </OpsField>
          <OpsField id="destination-region" label="Region" optional>
            <UiInput id="destination-region" v-model="form.region" :maxlength="64" placeholder="us-east-1" />
          </OpsField>
          <OpsField id="destination-bucket" label="Bucket">
            <UiInput id="destination-bucket" v-model="form.bucket" required :minlength="3" :maxlength="63" />
          </OpsField>
          <OpsField id="destination-prefix" label="Key prefix" optional>
            <UiInput id="destination-prefix" v-model="form.prefix" :maxlength="512" placeholder="acorn" />
          </OpsField>
          <OpsField id="destination-access" label="Access key id">
            <UiInput id="destination-access" v-model="form.accessKeyId" required autocomplete="off" />
          </OpsField>
          <OpsField id="destination-secret" label="Secret access key">
            <UiInput
              id="destination-secret"
              v-model="form.secretAccessKey"
              type="password"
              required
              autocomplete="new-password"
            />
          </OpsField>
          <label class="flex items-center gap-2 text-xs text-slate-700">
            <input v-model="form.virtualHostedStyle" type="checkbox" class="size-4 accent-slate-900" />
            Virtual-hosted style requests (AWS); leave unchecked for MinIO and most self-hosted servers
          </label>
        </template>
        <OpsFormError :failure="add.failure.value" />
      </form>
      <template #footer>
        <UiButton variant="outline" @click="adding = false">Cancel</UiButton>
        <UiButton type="submit" form="add-destination" :disabled="add.pending.value">Add destination</UiButton>
      </template>
    </OpsDialog>

    <OpsConfirmDialog
      v-model:open="removing"
      :title="`Remove ${doomed?.name ?? 'this destination'}?`"
      confirm-label="Remove destination"
      :pending="removal.pending.value"
      :failure="removal.failure.value"
      @confirm="remove"
    >
      A destination still used by a backup policy cannot be removed. The backups it holds stay where they are.
    </OpsConfirmDialog>
  </div>
</template>
