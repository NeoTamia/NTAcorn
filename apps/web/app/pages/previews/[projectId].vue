<script setup lang="ts">
  import { Check, ExternalLink, GitPullRequest, Lock, Trash2 } from "@lucide/vue";
  import {
    DEFAULT_PREVIEW_MAX_CONCURRENT,
    DEFAULT_PREVIEW_TTL,
    type Preview,
    type PutPreviewPolicy,
  } from "@neotamia/ntacorn-contracts";
  import { describeTtl, shortSha, templateLabel } from "~/lib/git";

  // Preview policy of a project (edit) and its previews: approve a fork's pull request (I34),
  // destroy a preview. The basic auth password is write-only: the API never returns it.
  const route = useRoute();
  const projectId = computed(() => String(route.params.projectId));

  const project = useApiData(
    () => `project:${projectId.value}`,
    api => api.api.v1.projects({ projectId: projectId.value }).get()
  );
  const environments = useApiData(
    () => `project:${projectId.value}:environments`,
    api => api.api.v1.projects({ projectId: projectId.value }).environments.get()
  );
  const policy = useApiData(
    () => `project:${projectId.value}:preview-policy`,
    api => api.api.v1.projects({ projectId: projectId.value })["preview-policy"].get()
  );
  const previews = useApiData(
    () => `project:${projectId.value}:previews`,
    api => api.api.v1.projects({ projectId: projectId.value }).previews.get()
  );
  usePolling(() => previews.data.value !== undefined, previews.refresh, 15_000);

  const title = computed(() => project.data.value?.name ?? "Project");
  useHead({ title: computed(() => `Previews of ${title.value}`) });

  const projectSubject = computed(() => ({ type: "Project" as const, id: projectId.value }));
  const canEdit = useCan("manage", projectSubject);
  const canDeploy = useCan("deploy", () => ({
    type: "Environment" as const,
    project: { id: projectId.value },
    environment: { kind: "preview" as const },
  }));

  const permanent = computed(() =>
    (environments.data.value?.items ?? []).filter(environment => environment.kind !== "preview")
  );
  const templateOptions = computed(() => [
    { value: "", label: "Default (staging, else production)" },
    ...permanent.value.map(environment => ({ value: environment.id, label: environment.name })),
  ]);
  const sorted = computed(() => (previews.data.value?.items ?? []).toSorted((a, b) => b.pullRequest - a.pullRequest));
  /** The environment previews copy (M3-F): the policy's, else staging, else production. */
  const template = computed(() => {
    const chosen = policy.data.value?.templateEnvironmentId;
    if (chosen) return permanent.value.find(environment => environment.id === chosen);
    return (
      permanent.value.find(environment => environment.slug === "staging") ??
      permanent.value.find(environment => environment.slug === "production")
    );
  });

  // The edit form mirrors the policy; PUT replaces it as a whole.
  const editing = ref(false);
  const form = reactive({
    enabled: false,
    templateEnvironmentId: "",
    ttl: DEFAULT_PREVIEW_TTL,
    requireCiPass: true,
    maxConcurrent: DEFAULT_PREVIEW_MAX_CONCURRENT as number | "",
    basicAuth: false,
    user: "",
    password: "",
  });
  const save = useMutation((api, body: PutPreviewPolicy) =>
    api.api.v1.projects({ projectId: projectId.value })["preview-policy"].put(body)
  );
  function openEdit() {
    const current = policy.data.value;
    Object.assign(form, {
      enabled: current?.enabled ?? false,
      templateEnvironmentId: current?.templateEnvironmentId ?? "",
      ttl: current?.ttl ?? DEFAULT_PREVIEW_TTL,
      requireCiPass: current?.requireCiPass ?? true,
      maxConcurrent: current?.maxConcurrent ?? DEFAULT_PREVIEW_MAX_CONCURRENT,
      basicAuth: Boolean(current?.basicAuth),
      user: current?.basicAuth?.user ?? "",
      password: "",
    });
    save.reset();
    editing.value = true;
  }
  /** The stored password stays when the user is unchanged and no new one is typed. */
  const keepsPassword = computed(
    () => form.basicAuth && form.user.trim() !== "" && form.user.trim() === policy.data.value?.basicAuth?.user
  );
  async function submit() {
    const body: PutPreviewPolicy = {
      enabled: form.enabled,
      ...(form.templateEnvironmentId ? { templateEnvironmentId: form.templateEnvironmentId } : {}),
      ttl: form.ttl.trim(),
      requireCiPass: form.requireCiPass,
      maxConcurrent: Number(form.maxConcurrent),
      basicAuth: form.basicAuth
        ? { user: form.user.trim(), ...(form.password ? { password: form.password } : {}) }
        : null,
    };
    const result = await save.run(body);
    form.password = "";
    if (!result) return;
    editing.value = false;
    void policy.refresh();
  }

  // NTA-114: the approval covers the head shown in the row, the one reviewed; a newer push answers
  // 409 and waits for its own approval.
  const act = useMutation((api, preview: Preview) =>
    api.api.v1
      .projects({ projectId: projectId.value })
      .previews({ pr: String(preview.pullRequest) })
      .approve.post({ headSha: preview.headSha })
  );
  async function approve(preview: Preview) {
    const result = await act.run(preview);
    if (result) void previews.refresh();
  }

  const doomed = ref<Preview>();
  const destroying = ref(false);
  const destruction = useMutation((api, pr: number) =>
    api.api.v1
      .projects({ projectId: projectId.value })
      .previews({ pr: String(pr) })
      .delete()
  );
  function openDestroy(preview: Preview) {
    doomed.value = preview;
    destruction.reset();
    destroying.value = true;
  }
  async function destroy() {
    const pr = doomed.value?.pullRequest;
    if (pr === undefined) return;
    const result = await destruction.run(pr);
    if (!result) return;
    destroying.value = false;
    void previews.refresh();
  }
</script>

<template>
  <div class="space-y-6">
    <AppBreadcrumbs :items="[{ label: 'Previews', to: '/previews' }, { label: title }]" />
    <AppPanel v-if="project.failure.value">
      <AppErrorState :failure="project.failure.value" :retrying="project.pending.value" @retry="project.refresh()" />
    </AppPanel>
    <template v-else>
      <AppPageHeader :title="`Previews of ${title}`">
        <NuxtLink :to="`/projects/${projectId}`" class="text-[0.8125rem] underline underline-offset-4"
          >Open the project</NuxtLink
        >
        <template #actions>
          <AppRefreshButton :pending="previews.pending.value" @refresh="previews.refresh()" />
        </template>
      </AppPageHeader>

      <AppPanel title="Policy" description="When a pull request gets its own environment, and how long it lives.">
        <template v-if="canEdit && policy.data.value" #actions>
          <UiButton variant="outline" size="sm" @click="openEdit">Edit policy</UiButton>
        </template>
        <AppListSkeleton v-if="policy.loading.value" :rows="1" />
        <AppErrorState
          v-else-if="policy.failure.value"
          :failure="policy.failure.value"
          :retrying="policy.pending.value"
          @retry="policy.refresh()"
        />
        <dl
          v-else-if="policy.data.value"
          aria-label="Preview policy"
          class="grid grid-cols-2 gap-x-6 gap-y-3 px-4 py-3.5 md:grid-cols-3 lg:grid-cols-6"
        >
          <div>
            <dt class="text-xs text-slate-500">Previews</dt>
            <dd class="mt-0.5 text-[0.8125rem] font-medium text-slate-900">
              {{ policy.data.value.enabled ? "Enabled" : "Disabled" }}
            </dd>
          </div>
          <div class="min-w-0">
            <dt class="text-xs text-slate-500">Template</dt>
            <dd class="mt-0.5 truncate text-[0.8125rem] text-slate-900">
              {{ templateLabel(policy.data.value, environments.data.value?.items ?? []) }}
            </dd>
          </div>
          <div>
            <dt class="text-xs text-slate-500">Removed after</dt>
            <dd class="mt-0.5 text-[0.8125rem] text-slate-900">{{ describeTtl(policy.data.value.ttl) }} idle</dd>
          </div>
          <div>
            <dt class="text-xs text-slate-500">CI</dt>
            <dd class="mt-0.5 text-[0.8125rem] text-slate-900">
              {{ policy.data.value.requireCiPass ? "Must pass first" : "Ignored" }}
            </dd>
          </div>
          <div class="min-w-0">
            <dt class="text-xs text-slate-500">Basic auth</dt>
            <dd class="mt-0.5 flex items-center gap-1.5 text-[0.8125rem] text-slate-900">
              <template v-if="policy.data.value.basicAuth">
                <Lock aria-hidden="true" class="size-3.5 shrink-0 text-slate-400" />
                <span class="truncate"
                  >user <span class="font-mono">{{ policy.data.value.basicAuth.user }}</span></span
                >
              </template>
              <template v-else>None</template>
            </dd>
          </div>
          <div>
            <dt class="text-xs text-slate-500">At most</dt>
            <dd class="mt-0.5 text-[0.8125rem] text-slate-900 tabular-nums">
              {{ policy.data.value.maxConcurrent }} at a time
            </dd>
          </div>
        </dl>
      </AppPanel>

      <OpsPreviewSeed :project-id="projectId" :template="template" :can-edit="canEdit" />

      <AppPanel title="Previews">
        <AppListSkeleton v-if="previews.loading.value" :rows="2" />
        <AppErrorState
          v-else-if="previews.failure.value"
          :failure="previews.failure.value"
          :retrying="previews.pending.value"
          @retry="previews.refresh()"
        />
        <AppEmptyState v-else-if="sorted.length === 0" :icon="GitPullRequest" title="No previews">
          {{
            policy.data.value?.enabled
              ? "Each open pull request of a linked repository gets one."
              : "Previews are disabled for this project."
          }}
        </AppEmptyState>
        <ul v-else class="divide-y divide-slate-100" aria-label="Previews">
          <li
            v-for="preview in sorted"
            :key="preview.pullRequest"
            class="grid gap-x-6 gap-y-2 px-4 py-3 lg:grid-cols-[7rem_minmax(0,1fr)_minmax(0,1.2fr)_auto] lg:items-center"
          >
            <div class="flex items-center gap-2">
              <span class="font-medium text-slate-950">PR #{{ preview.pullRequest }}</span>
              <span
                v-if="preview.fork"
                class="rounded border border-slate-200 px-1.5 text-[0.6875rem] leading-5 text-slate-600"
                >fork</span
              >
            </div>
            <span class="min-w-0 truncate font-mono text-xs text-slate-600">
              {{ preview.headRef }}<span class="text-slate-400">@</span>{{ shortSha(preview.headSha) }}
            </span>
            <span class="min-w-0">
              <a
                v-if="preview.url"
                :href="preview.url"
                target="_blank"
                rel="noopener noreferrer"
                class="inline-flex max-w-full items-center gap-1 font-mono text-xs text-slate-900 underline-offset-4 hover:underline"
              >
                <span class="truncate">{{ preview.url.replace(/^https?:\/\//, "") }}</span>
                <ExternalLink aria-hidden="true" class="size-3.5 shrink-0 text-slate-400" />
                <span class="sr-only">(opens in a new tab)</span>
              </a>
              <span v-else class="text-xs text-slate-500">no URL yet</span>
            </span>
            <div class="flex flex-wrap items-center gap-2">
              <AppStatusBadge kind="preview" :status="preview.state" />
              <UiButton
                v-if="canDeploy && preview.state === 'awaiting_approval'"
                size="sm"
                :disabled="act.pending.value"
                :aria-label="`Approve PR #${preview.pullRequest}`"
                :title="`Approve commit ${shortSha(preview.headSha)} only`"
                @click="approve(preview)"
                ><Check /> Approve</UiButton
              >
              <UiButton
                v-if="canEdit && preview.state !== 'deleting'"
                variant="danger"
                size="sm"
                :aria-label="`Destroy the preview of PR #${preview.pullRequest}`"
                @click="openDestroy(preview)"
                ><Trash2 /> Destroy</UiButton
              >
            </div>
          </li>
        </ul>
        <div v-if="act.failure.value" class="px-4 pb-3"><OpsFormError :failure="act.failure.value" /></div>
      </AppPanel>
    </template>

    <OpsDialog v-model:open="editing" title="Preview policy" description="Applies to the next pull request events.">
      <form id="preview-policy" class="space-y-4" @submit.prevent="submit">
        <label class="flex items-center gap-2 text-[0.8125rem] font-medium text-slate-800">
          <input v-model="form.enabled" type="checkbox" class="size-4 accent-slate-900" />
          Create a preview for each pull request
        </label>
        <OpsField
          id="policy-template"
          label="Template environment"
          hint="Its linked resources and variables are copied."
        >
          <OpsSelect id="policy-template" v-model="form.templateEnvironmentId" :options="templateOptions" />
        </OpsField>
        <div class="grid gap-4 sm:grid-cols-2">
          <OpsField id="policy-ttl" label="Removed after idle" hint="A duration: 168h, 90m...">
            <UiInput id="policy-ttl" v-model="form.ttl" required :maxlength="16" />
          </OpsField>
          <OpsField id="policy-max" label="At most at a time">
            <input
              id="policy-max"
              v-model.number="form.maxConcurrent"
              type="number"
              min="1"
              max="100"
              required
              class="h-9 w-full rounded-md border border-slate-300 bg-white px-2.5 text-sm text-slate-950 outline-none focus:border-slate-700 focus:ring-2 focus:ring-slate-200"
            />
          </OpsField>
        </div>
        <label class="flex items-center gap-2 text-[0.8125rem] text-slate-800">
          <input v-model="form.requireCiPass" type="checkbox" class="size-4 accent-slate-900" />
          Wait for the CI to pass before deploying
        </label>
        <fieldset class="space-y-3 rounded-md border border-slate-200 px-3 py-3">
          <legend class="px-1 text-[0.8125rem] font-medium text-slate-800">Basic auth</legend>
          <label class="flex items-center gap-2 text-[0.8125rem] text-slate-800">
            <input v-model="form.basicAuth" type="checkbox" class="size-4 accent-slate-900" />
            Protect the preview URLs with a password
          </label>
          <div v-if="form.basicAuth" class="grid gap-4 sm:grid-cols-2">
            <OpsField id="policy-user" label="User">
              <UiInput id="policy-user" v-model="form.user" required :maxlength="100" />
            </OpsField>
            <OpsField
              id="policy-password"
              label="Password"
              :optional="keepsPassword"
              :hint="keepsPassword ? 'Empty keeps the stored password.' : 'At least 8 characters.'"
            >
              <UiInput
                id="policy-password"
                v-model="form.password"
                type="password"
                :required="!keepsPassword"
                :maxlength="256"
              />
            </OpsField>
          </div>
        </fieldset>
        <OpsFormError :failure="save.failure.value" />
      </form>
      <template #footer>
        <UiButton variant="outline" @click="editing = false">Cancel</UiButton>
        <UiButton type="submit" form="preview-policy" :disabled="save.pending.value">Save policy</UiButton>
      </template>
    </OpsDialog>

    <AppConfirm
      v-model:open="destroying"
      :title="`Destroy the preview of PR #${doomed?.pullRequest ?? ''}?`"
      description="Its environment, containers and URL go. A new push to the pull request creates it again."
      action="Destroy preview"
      destructive
      :pending="destruction.pending.value"
      :failure="destruction.failure.value"
      @confirm="destroy"
    />
  </div>
</template>
