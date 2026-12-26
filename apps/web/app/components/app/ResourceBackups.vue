<script setup lang="ts">
  import { Archive, Play, Plus, RotateCcw, Trash2 } from "@lucide/vue";
  import type {
    AuthzTarget,
    BackupPolicy,
    BackupRun,
    CreateBackupPolicy,
    ResourceSpec,
    RestoreBackup,
  } from "@neotamia/ntacorn-contracts";

  // Backups of a resource (lot AD, M5-I): its policies (source, destination, cron schedule in UTC,
  // retention, client-side encryption, backup before production deployments), their runs with
  // size, duration and error, a run started now, and the restore of a run into the resource or a
  // new volume of it. Every restore is audited by the API.
  const props = defineProps<{ resourceId: string; resourceSlug: string; spec: ResourceSpec; subject: AuthzTarget }>();

  const policies = useApiData(
    () => `resource:${props.resourceId}:backup-policies`,
    api => api.api.v1.resources({ resourceId: props.resourceId })["backup-policies"].get()
  );
  const destinations = useApiData("backup-destinations", api => api.api.v1["backup-destinations"].get());
  const canManage = useCan("manage", () => props.subject);
  const canRun = useCan("deploy", () => props.subject);
  const { notify } = useToasts();

  // The runs of every policy, most recent first; refreshed while one is in flight.
  const runs = useApiData(
    () =>
      `resource:${props.resourceId}:backup-runs:${(policies.data.value?.items ?? []).map(entry => entry.id).join(",")}`,
    async api => {
      const items: BackupRun[] = [];
      for (const policy of policies.data.value?.items ?? []) {
        // oxlint-disable-next-line no-await-in-loop -- a handful of policies per resource
        const { data, error } = await api.api.v1["backup-policies"]({ policyId: policy.id }).runs.get();
        if (error) return { data: null, error };
        items.push(...(data?.items ?? []));
      }
      return { data: { items: items.toSorted((a, b) => b.createdAt.getTime() - a.createdAt.getTime()) }, error: null };
    }
  );
  const inFlight = computed(() =>
    (runs.data.value?.items ?? []).some(run => run.status === "queued" || run.status === "running")
  );
  usePolling(() => inFlight.value, runs.refresh);

  const isDatabase = computed(() => props.spec.type === "database" && props.spec.engine === "postgres");
  const volumeKeys = computed(() => {
    const declared = "volumes" in props.spec ? (props.spec.volumes ?? []).map(volume => volume.name) : [];
    return isDatabase.value && declared.length === 0 ? ["data"] : declared;
  });
  const destinationName = (id: string) =>
    destinations.data.value?.items.find(destination => destination.id === id)?.name ?? id.slice(0, 8);
  const sourceLabel = (policy: BackupPolicy) =>
    policy.source.kind === "volume"
      ? `volume ${policy.source.volume}`
      : `PostgreSQL ${policy.source.database ?? "postgres"}`;
  const retentionLabel = (policy: BackupPolicy) =>
    [
      policy.retention.count === undefined ? "" : `last ${policy.retention.count}`,
      policy.retention.maxAge === undefined ? "" : `younger than ${policy.retention.maxAge}`,
    ]
      .filter(Boolean)
      .join(", ");
  const policyOf = (run: BackupRun) => policies.data.value?.items.find(policy => policy.id === run.policyId);
  function size(bytes: number | undefined): string {
    if (bytes === undefined) return "-";
    const units = ["B", "kB", "MB", "GB", "TB"];
    let value = bytes;
    let unit = 0;
    while (value >= 1000 && unit < units.length - 1) {
      value /= 1000;
      unit += 1;
    }
    return unit === 0 ? `${value} B` : `${value.toFixed(1)} ${units[unit]}`;
  }
  const duration = (ms: number | undefined) => (ms === undefined ? "-" : `${(ms / 1000).toFixed(1)} s`);
  const RUN_TONES: Record<BackupRun["status"], "neutral" | "success" | "danger" | "warning"> = {
    queued: "neutral",
    running: "warning",
    succeeded: "success",
    failed: "danger",
  };

  // A new policy.
  const adding = ref(false);
  const form = reactive({
    source: "volume" as "volume" | "postgres",
    volume: "",
    destinationId: "",
    schedule: "0 3 * * *",
    count: "7",
    maxAge: "",
    encrypt: false,
    preDeploy: false,
  });
  const destinationOptions = computed(() =>
    (destinations.data.value?.items ?? []).map(destination => ({
      value: destination.id,
      label: `${destination.name} (${destination.location})`,
    }))
  );
  const sourceOptions = computed(() => [
    ...(isDatabase.value ? [{ value: "postgres" as const, label: "PostgreSQL dump (pg_dump)" }] : []),
    { value: "volume" as const, label: "Volume archive (tar)" },
  ]);
  const add = useMutation((api, body: CreateBackupPolicy) =>
    api.api.v1.resources({ resourceId: props.resourceId })["backup-policies"].post(body)
  );
  function openAdd() {
    Object.assign(form, {
      source: isDatabase.value ? "postgres" : "volume",
      volume: volumeKeys.value[0] ?? "",
      destinationId: destinationOptions.value[0]?.value ?? "",
      schedule: "0 3 * * *",
      count: "7",
      maxAge: "",
      encrypt: false,
      preDeploy: false,
    });
    add.reset();
    adding.value = true;
  }
  async function submit() {
    const count = Number(form.count);
    const body: CreateBackupPolicy = {
      source: form.source === "postgres" ? { kind: "postgres" } : { kind: "volume", volume: form.volume.trim() },
      destinationId: form.destinationId,
      schedule: form.schedule.trim(),
      retention: {
        ...(form.count.trim() && Number.isInteger(count) ? { count } : {}),
        ...(form.maxAge.trim() ? { maxAge: form.maxAge.trim() } : {}),
      },
      encrypt: form.encrypt,
      preDeploy: form.preDeploy,
    };
    const result = await add.run(body);
    if (!result) return;
    adding.value = false;
    void policies.refresh();
  }

  // One request at a time on the policies: run now, enable or disable, remove.
  const start = useMutation((api, policy: BackupPolicy) =>
    api.api.v1["backup-policies"]({ policyId: policy.id }).run.post()
  );
  const change = useMutation((api, policy: BackupPolicy) =>
    api.api.v1["backup-policies"]({ policyId: policy.id }).patch({ enabled: !policy.enabled })
  );
  const removal = useMutation((api, policy: BackupPolicy) =>
    api.api.v1["backup-policies"]({ policyId: policy.id }).delete()
  );
  // The panel shows the failure of the last of them only.
  const policyFailure = computed(() => start.failure.value ?? change.failure.value ?? removal.failure.value);
  function resetPolicyActions() {
    start.reset();
    change.reset();
    removal.reset();
  }
  async function runNow(policy: BackupPolicy) {
    resetPolicyActions();
    const result = await start.run(policy);
    if (!result) return;
    notify({
      tone: "success",
      title: "Backup started",
      description: `${sourceLabel(policy)} of ${props.resourceSlug}`,
    });
    void runs.refresh();
  }
  async function toggle(policy: BackupPolicy) {
    resetPolicyActions();
    if (await change.run(policy)) void policies.refresh();
  }
  async function remove(policy: BackupPolicy) {
    resetPolicyActions();
    if (await removal.run(policy)) void policies.refresh();
  }

  // Restoring a run.
  const restoring = ref(false);
  const restoreTarget = ref<BackupRun>();
  const restoreVolume = ref("");
  const restore = useMutation((api, run: BackupRun, body: RestoreBackup) =>
    api.api.v1["backup-runs"]({ runId: run.id }).restore.post(body)
  );
  function openRestore(run: BackupRun) {
    restoreTarget.value = run;
    restoreVolume.value = "";
    restore.reset();
    restoring.value = true;
  }
  async function confirmRestore() {
    const run = restoreTarget.value;
    if (!run) return;
    const volume = restoreVolume.value.trim();
    const result = await restore.run(run, volume ? { volume } : {});
    if (!result) return;
    restoring.value = false;
    notify({
      tone: "success",
      title: "Restore started",
      description: volume ? `Into the new volume ${volume}` : `Into ${props.resourceSlug}`,
    });
  }
</script>

<template>
  <div class="space-y-4">
    <AppPanel
      title="Backup policies"
      description="Schedules are cron expressions in UTC. Encrypted backups use the backup key of the instance."
    >
      <template v-if="canManage" #actions>
        <UiButton size="sm" :disabled="destinationOptions.length === 0" @click="openAdd"><Plus /> Add policy</UiButton>
      </template>
      <AppListSkeleton v-if="policies.loading.value" :rows="1" />
      <AppErrorState
        v-else-if="policies.failure.value"
        :failure="policies.failure.value"
        :retrying="policies.pending.value"
        @retry="policies.refresh()"
      />
      <AppEmptyState
        v-else-if="(policies.data.value?.items.length ?? 0) === 0"
        :icon="Archive"
        title="No backup policy"
      >
        {{
          destinationOptions.length === 0
            ? "Add a backup destination in Settings, Backups, then a policy here."
            : "Add a policy to back this resource up on a schedule."
        }}
      </AppEmptyState>
      <ul v-else class="divide-y divide-slate-100" aria-label="Backup policies">
        <li
          v-for="policy in policies.data.value?.items"
          :key="policy.id"
          class="grid gap-x-6 gap-y-1.5 px-4 py-3 md:grid-cols-[minmax(0,1fr)_minmax(0,1fr)_auto] md:items-center"
        >
          <div class="min-w-0">
            <p class="flex flex-wrap items-center gap-2 font-medium text-slate-950">
              {{ sourceLabel(policy) }}
              <UiBadge v-if="policy.encrypt" variant="outline">encrypted</UiBadge>
              <UiBadge v-if="policy.preDeploy" variant="outline">before deployments</UiBadge>
              <UiBadge v-if="!policy.enabled" variant="warning">disabled</UiBadge>
            </p>
            <p class="text-xs text-slate-600">
              to {{ destinationName(policy.destinationId) }}, keeps {{ retentionLabel(policy) }}
            </p>
          </div>
          <p class="text-xs text-slate-600">
            <span class="font-mono">{{ policy.schedule }}</span>
            <template v-if="policy.nextRunAt">, next <AppTime :value="policy.nextRunAt" /></template>
          </p>
          <div class="flex flex-wrap gap-2">
            <UiButton v-if="canRun" variant="outline" size="sm" @click="runNow(policy)"><Play /> Back up now</UiButton>
            <template v-if="canManage">
              <UiButton variant="outline" size="sm" @click="toggle(policy)">{{
                policy.enabled ? "Disable" : "Enable"
              }}</UiButton>
              <UiButton variant="danger" size="sm" aria-label="Remove policy" @click="remove(policy)"
                ><Trash2 /> Remove</UiButton
              >
            </template>
          </div>
        </li>
      </ul>
      <div v-if="policyFailure" class="px-4 pb-3">
        <OpsFormError :failure="policyFailure" />
      </div>
    </AppPanel>

    <AppPanel v-if="(policies.data.value?.items.length ?? 0) > 0" title="Backups" description="Most recent first.">
      <AppListSkeleton v-if="runs.loading.value" :rows="2" />
      <AppErrorState
        v-else-if="runs.failure.value"
        :failure="runs.failure.value"
        :retrying="runs.pending.value"
        @retry="runs.refresh()"
      />
      <p v-else-if="(runs.data.value?.items.length ?? 0) === 0" class="px-4 py-3 text-sm text-slate-600">
        No backup yet.
      </p>
      <div v-else class="overflow-x-auto">
        <table class="w-full text-left text-[0.8125rem]" aria-label="Backup runs">
          <thead class="text-xs text-slate-500">
            <tr>
              <th class="px-4 py-2 font-medium">Started</th>
              <th class="px-4 py-2 font-medium">Source</th>
              <th class="px-4 py-2 font-medium">Status</th>
              <th class="px-4 py-2 font-medium">Trigger</th>
              <th class="px-4 py-2 text-right font-medium">Size</th>
              <th class="px-4 py-2 text-right font-medium">Duration</th>
              <th class="px-4 py-2"><span class="sr-only">Actions</span></th>
            </tr>
          </thead>
          <tbody class="divide-y divide-slate-100">
            <tr v-for="run in runs.data.value?.items" :key="run.id">
              <td class="px-4 py-2"><AppTime :value="run.createdAt" /></td>
              <td class="px-4 py-2">{{ policyOf(run) ? sourceLabel(policyOf(run) as BackupPolicy) : "-" }}</td>
              <td class="px-4 py-2">
                <UiBadge :variant="RUN_TONES[run.status]">{{ run.status }}</UiBadge>
                <p v-if="run.error" class="mt-1 text-xs text-red-800">{{ run.error.code }}: {{ run.error.message }}</p>
              </td>
              <td class="px-4 py-2 text-slate-600">{{ run.trigger.replace("_", "-") }}</td>
              <td class="px-4 py-2 text-right font-mono tabular-nums">{{ size(run.sizeBytes) }}</td>
              <td class="px-4 py-2 text-right font-mono tabular-nums">{{ duration(run.durationMs) }}</td>
              <td class="px-4 py-2 text-right">
                <UiButton
                  v-if="canManage && run.status === 'succeeded'"
                  variant="outline"
                  size="sm"
                  :aria-label="`Restore the backup of ${run.createdAt.toISOString()}`"
                  @click="openRestore(run)"
                  ><RotateCcw /> Restore</UiButton
                >
              </td>
            </tr>
          </tbody>
        </table>
      </div>
    </AppPanel>

    <OpsDialog
      v-model:open="adding"
      title="Add a backup policy"
      description="The backup runs on the server of the resource and streams to the destination."
    >
      <form id="add-backup-policy" class="space-y-4" @submit.prevent="submit">
        <OpsField id="policy-source" label="What to back up">
          <OpsSelect id="policy-source" v-model="form.source" :options="sourceOptions" />
        </OpsField>
        <OpsField
          v-if="form.source === 'volume'"
          id="policy-volume"
          label="Volume"
          hint="A volume key of the resource."
        >
          <UiInput id="policy-volume" v-model="form.volume" required pattern="[a-z0-9]([a-z0-9-]*[a-z0-9])?" />
        </OpsField>
        <OpsField id="policy-destination" label="Destination">
          <OpsSelect id="policy-destination" v-model="form.destinationId" :options="destinationOptions" required />
        </OpsField>
        <OpsField id="policy-schedule" label="Schedule" hint="Minute hour day month weekday, UTC, or @daily.">
          <UiInput id="policy-schedule" v-model="form.schedule" required class="font-mono" />
        </OpsField>
        <div class="grid grid-cols-2 gap-4">
          <OpsField id="policy-count" label="Keep the last" optional>
            <UiInput id="policy-count" v-model="form.count" type="number" min="1" max="1000" />
          </OpsField>
          <OpsField id="policy-age" label="Keep those younger than" optional hint="For instance 720h.">
            <UiInput id="policy-age" v-model="form.maxAge" pattern="[0-9]+(ms|s|m|h)" placeholder="720h" />
          </OpsField>
        </div>
        <label class="flex items-center gap-2 text-xs text-slate-700">
          <input v-model="form.encrypt" type="checkbox" class="size-4 accent-slate-900" />
          Encrypt on the server before upload (AES-256-GCM, the instance's backup key)
        </label>
        <label class="flex items-center gap-2 text-xs text-slate-700">
          <input v-model="form.preDeploy" type="checkbox" class="size-4 accent-slate-900" />
          Back up before each production deployment
        </label>
        <OpsFormError :failure="add.failure.value" />
      </form>
      <template #footer>
        <UiButton variant="outline" @click="adding = false">Cancel</UiButton>
        <UiButton
          type="submit"
          form="add-backup-policy"
          :disabled="add.pending.value || !form.destinationId || (!form.count.trim() && !form.maxAge.trim())"
          >Add policy</UiButton
        >
      </template>
    </OpsDialog>

    <AppConfirm
      v-model:open="restoring"
      title="Restore this backup?"
      :description="
        policyOf(restoreTarget as BackupRun)?.source.kind === 'postgres'
          ? 'The dump replaces the objects it holds in the database.'
          : 'The archive replaces the content of the volume. Leave the name empty to restore into the volume itself, or name a new volume.'
      "
      action="Restore"
      destructive
      :pending="restore.pending.value"
      :failure="restore.failure.value"
      @confirm="confirmRestore"
    >
      <template v-if="policyOf(restoreTarget as BackupRun)?.source.kind === 'volume'" #body>
        <OpsField id="restore-volume" label="New volume" optional>
          <UiInput id="restore-volume" v-model="restoreVolume" pattern="[a-z0-9]([a-z0-9-]*[a-z0-9])?" />
        </OpsField>
      </template>
    </AppConfirm>
  </div>
</template>
