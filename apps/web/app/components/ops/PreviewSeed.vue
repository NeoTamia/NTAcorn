<script setup lang="ts">
  import { DatabaseZap } from "@lucide/vue";
  import {
    isExecutableDatabase,
    type BackupPolicy,
    type Environment,
    type PutSeedPolicy,
    type SeedPolicy,
    type SeedSource,
  } from "@neotamia/ntacorn-contracts";
  import { formatAbsolute } from "~/lib/format";

  // The seed of preview databases (M5-K, NTA-104): what the postgres database of each new preview
  // starts with, a dump of the template environment's database taken when the preview is seeded, or
  // a backup of it. Set on the project's preview policy (PUT replaces it), removed with DELETE.
  const props = defineProps<{
    projectId: string;
    /** The environment previews copy, where the seeded database and its backups live. */
    template: Environment | undefined;
    canEdit: boolean;
  }>();

  const seed = useApiData(
    () => `project:${props.projectId}:preview-seed`,
    async api => {
      // A project whose previews start empty answers 404: no seed is not a failure here.
      const answer = await api.api.v1.projects({ projectId: props.projectId })["preview-policy"].seed.get();
      return answer.error?.status === 404 ? { data: null, error: null } : answer;
    }
  );
  const current = computed<SeedPolicy | null>(() => seed.data.value ?? null);

  // The postgres databases of the template environment: the seed restores into the preview's copy.
  const resources = useApiData(
    () => `environment:${props.template?.id ?? "none"}:resources`,
    async api =>
      props.template
        ? api.api.v1.environments({ environmentId: props.template.id }).resources.get()
        : { data: { items: [] }, error: null }
  );
  const databases = computed(() =>
    (resources.data.value?.items ?? []).filter(resource => isExecutableDatabase(resource.spec))
  );
  const destinations = useApiData("backup-destinations", api => api.api.v1["backup-destinations"].get());

  const editing = ref(false);
  const form = reactive({
    resourceSlug: "",
    kind: "prod-snapshot" as SeedSource["kind"],
    policyId: "",
    runId: "",
    enabled: true,
  });
  const chosen = computed(() => databases.value.find(resource => resource.slug === form.resourceSlug));

  const policies = useApiData(
    () => `resource:${chosen.value?.id ?? "none"}:backup-policies`,
    async api =>
      chosen.value
        ? api.api.v1.resources({ resourceId: chosen.value.id })["backup-policies"].get()
        : { data: { items: [] }, error: null }
  );
  const runs = useApiData(
    () => `backup-policy:${form.policyId || "none"}:runs`,
    async api =>
      form.policyId
        ? api.api.v1["backup-policies"]({ policyId: form.policyId }).runs.get()
        : { data: { items: [] }, error: null }
  );

  const destinationName = (id: string) =>
    destinations.data.value?.items.find(destination => destination.id === id)?.name ?? "a destination";
  const policyLabel = (policy: BackupPolicy) =>
    `${policy.source.kind === "postgres" ? "Dump" : `Volume ${policy.source.kind === "volume" ? policy.source.volume : ""}`} to ${destinationName(policy.destinationId)}, ${policy.schedule} UTC`;

  const databaseOptions = computed(() =>
    databases.value.map(resource => ({ value: resource.slug, label: `${resource.name} (${resource.slug})` }))
  );
  const KIND_OPTIONS: { value: SeedSource["kind"]; label: string }[] = [
    { value: "prod-snapshot", label: "A dump of the template's database, taken at each seed" },
    { value: "s3", label: "A backup of the template's database" },
  ];
  const policyOptions = computed(() =>
    (policies.data.value?.items ?? [])
      .filter(policy => policy.source.kind === "postgres")
      .map(policy => ({ value: policy.id, label: policyLabel(policy) }))
  );
  const runOptions = computed(() => [
    { value: "", label: "The latest successful backup, at each seed" },
    ...(runs.data.value?.items ?? [])
      .filter(run => run.status === "succeeded")
      .toSorted((a, b) => b.createdAt.getTime() - a.createdAt.getTime())
      .map(run => ({ value: run.id, label: `The backup of ${formatAbsolute(run.createdAt)}` })),
  ]);

  // Keep the chosen policy only while it is offered (another database has other policies); else
  // propose the first one, also when the dialog opens on a snapshot seed.
  function choosePolicy() {
    if (!policyOptions.value.some(option => option.value === form.policyId))
      form.policyId = policyOptions.value[0]?.value ?? "";
  }
  watch(policyOptions, () => {
    if (editing.value) choosePolicy();
  });

  function describeSource(source: SeedSource): string {
    if (source.kind === "prod-snapshot") return "A dump of the template's database, taken when each preview is seeded";
    if (source.runId) {
      const run = runs.data.value?.items.find(entry => entry.id === source.runId);
      return run ? `The backup of ${formatAbsolute(run.createdAt)}` : `The backup run ${source.runId.slice(0, 8)}`;
    }
    return "The latest successful backup of its policy, at each seed";
  }

  const save = useMutation((api, body: PutSeedPolicy) =>
    api.api.v1.projects({ projectId: props.projectId })["preview-policy"].seed.put(body)
  );
  function openEdit() {
    const existing = current.value;
    Object.assign(form, {
      resourceSlug: existing?.resourceSlug ?? databases.value[0]?.slug ?? "",
      kind: existing?.source.kind ?? "prod-snapshot",
      policyId: existing?.source.kind === "s3" ? (existing.source.policyId ?? "") : "",
      runId: existing?.source.kind === "s3" ? (existing.source.runId ?? "") : "",
      enabled: existing?.enabled ?? true,
    });
    choosePolicy();
    save.reset();
    editing.value = true;
  }
  async function submit() {
    const previous = current.value?.source;
    const source: SeedSource =
      form.kind === "prod-snapshot"
        ? // A source database chosen from the CLI or the API stays.
          {
            kind: "prod-snapshot",
            ...(previous?.kind === "prod-snapshot" && previous.resourceId ? { resourceId: previous.resourceId } : {}),
          }
        : { kind: "s3", policyId: form.policyId, ...(form.runId ? { runId: form.runId } : {}) };
    const result = await save.run({ resourceSlug: form.resourceSlug, source, enabled: form.enabled });
    if (!result) return;
    editing.value = false;
    useToasts().notify({
      tone: "success",
      title: "Preview seed saved",
      description: "It applies to the next previews.",
    });
    void seed.refresh();
  }

  const removing = ref(false);
  const removal = useMutation(api =>
    api.api.v1.projects({ projectId: props.projectId })["preview-policy"].seed.delete()
  );
  function openRemove() {
    removal.reset();
    removing.value = true;
  }
  async function remove() {
    if (!(await removal.run())) return;
    removing.value = false;
    void seed.refresh();
  }

  // An s3 seed needs a policy that dumps the database.
  const canSave = computed(
    () => form.resourceSlug !== "" && (form.kind === "prod-snapshot" || form.policyId !== "") && !save.pending.value
  );
</script>

<template>
  <AppPanel title="Database seed" description="What the PostgreSQL database of each new preview starts with.">
    <template v-if="canEdit && !seed.loading.value && !seed.failure.value" #actions>
      <UiButton variant="outline" size="sm" @click="openEdit">{{ current ? "Edit seed" : "Seed previews" }}</UiButton>
      <UiButton v-if="current" variant="danger" size="sm" @click="openRemove">Remove seed</UiButton>
    </template>
    <AppListSkeleton v-if="seed.loading.value" :rows="1" />
    <AppErrorState
      v-else-if="seed.failure.value"
      :failure="seed.failure.value"
      :retrying="seed.pending.value"
      @retry="seed.refresh()"
    />
    <AppEmptyState
      v-else-if="!current"
      :icon="DatabaseZap"
      title="Previews start with an empty database"
      command="acorn preview seed set --database <slug> --from snapshot"
    >
      Seed them from a dump of the template environment's database, or from one of its backups.
    </AppEmptyState>
    <dl
      v-else
      aria-label="Preview seed"
      class="grid grid-cols-2 gap-x-6 gap-y-3 px-4 py-3.5 md:grid-cols-[auto_auto_minmax(0,1fr)]"
    >
      <div>
        <dt class="text-xs text-slate-500">Seed</dt>
        <dd class="mt-0.5 text-[0.8125rem] font-medium text-slate-900">
          {{ current.enabled ? "Enabled" : "Disabled" }}
        </dd>
      </div>
      <div>
        <dt class="text-xs text-slate-500">Database</dt>
        <dd class="mt-0.5 font-mono text-[0.8125rem] text-slate-900">{{ current.resourceSlug }}</dd>
      </div>
      <div class="col-span-2 min-w-0 md:col-span-1">
        <dt class="text-xs text-slate-500">From</dt>
        <dd class="mt-0.5 text-[0.8125rem] text-slate-900">{{ describeSource(current.source) }}</dd>
      </div>
    </dl>

    <OpsDialog
      v-model:open="editing"
      title="Preview seed"
      description="Each new preview restores it into its copy of the database before its applications start."
    >
      <form id="preview-seed" class="space-y-4" @submit.prevent="submit">
        <p v-if="databaseOptions.length === 0" class="text-[0.8125rem] text-slate-600" role="status">
          The template environment{{ template ? ` ${template.name}` : "" }} has no PostgreSQL database to seed.
        </p>
        <template v-else>
          <OpsField
            id="seed-database"
            label="Database"
            hint="Its slug is the same in the template and in each preview."
          >
            <OpsSelect id="seed-database" v-model="form.resourceSlug" :options="databaseOptions" />
          </OpsField>
          <OpsField id="seed-kind" label="Seed from">
            <OpsSelect id="seed-kind" v-model="form.kind" :options="KIND_OPTIONS" />
          </OpsField>
          <template v-if="form.kind === 's3'">
            <p v-if="policyOptions.length === 0" class="text-[0.8125rem] text-slate-600" role="status">
              {{ chosen?.name ?? "This database" }} has no backup policy that dumps it. Add one in its Backups tab.
            </p>
            <template v-else>
              <OpsField id="seed-policy" label="Backup policy">
                <OpsSelect id="seed-policy" v-model="form.policyId" :options="policyOptions" />
              </OpsField>
              <OpsField id="seed-run" label="Backup">
                <OpsSelect id="seed-run" v-model="form.runId" :options="runOptions" />
              </OpsField>
            </template>
          </template>
          <label class="flex items-center gap-2 text-[0.8125rem] text-slate-800">
            <input v-model="form.enabled" type="checkbox" class="size-4 accent-slate-900" />
            Seed the new previews
          </label>
        </template>
        <OpsFormError :failure="save.failure.value" />
      </form>
      <template #footer>
        <UiButton variant="outline" @click="editing = false">Cancel</UiButton>
        <UiButton type="submit" form="preview-seed" :disabled="!canSave">Save seed</UiButton>
      </template>
    </OpsDialog>

    <AppConfirm
      v-model:open="removing"
      title="Stop seeding previews?"
      description="New previews start with an empty database. The previews already seeded keep their data."
      action="Remove seed"
      destructive
      :pending="removal.pending.value"
      :failure="removal.failure.value"
      @confirm="remove"
    />
  </AppPanel>
</template>
