<script setup lang="ts">
  import { Eye, EyeOff, LoaderCircle, Lock, Pencil, Plus, Trash2, Variable } from "@lucide/vue";
  import type { AuthzTarget, VariableProfile } from "@neotamia/ntacorn-contracts";
  import {
    draftProblems,
    draftsChanged,
    emptyDraft,
    keepsStoredSecret,
    liveDeploymentNotice,
    toDrafts,
    toVariableInputs,
    type LiveDeployment,
    type VariableDraft,
  } from "~/lib/variables";

  // Variables of one level: a resource, or an environment with its profile (`preview` applies over
  // `default` in the previews copied from the template environment, M3). Saving replaces the level
  // (PUT) and only changes the next deployment: a deployment in flight keeps the configuration it
  // froze when it started, so the change shows as pending (NTA-44).
  const props = defineProps<{
    resourceId?: string | undefined;
    environmentId?: string | undefined;
    profile?: VariableProfile | undefined;
    subject: AuthzTarget;
    /** Revision of the resource's deployment in flight, to say it is not affected. */
    liveRevision?: number | undefined;
    /** The deployments in flight of an environment's resources (NTA-100), for the same purpose. */
    liveDeployments?: readonly LiveDeployment[] | undefined;
  }>();
  const emit = defineEmits<{ saved: []; editing: [] }>();
  const live = computed<readonly LiveDeployment[]>(() =>
    props.liveRevision ? [{ revision: props.liveRevision }] : (props.liveDeployments ?? [])
  );

  const key = computed(() =>
    props.resourceId
      ? `resource:${props.resourceId}:variables`
      : `environment:${props.environmentId}:variables:${props.profile ?? "default"}`
  );
  const { data, failure, loading, pending, refresh } = useApiData(key, api =>
    props.resourceId
      ? api.api.v1.resources({ resourceId: props.resourceId }).variables.get()
      : api.api.v1.environments({ environmentId: props.environmentId ?? "" }).variables.get({
          query: props.profile === "preview" ? { profile: "preview" } : {},
        })
  );
  const variables = computed(() => (data.value?.items ?? []).toSorted((a, b) => a.key.localeCompare(b.key)));
  const canEdit = useCan("manage", () => props.subject);

  const editing = ref(false);
  const drafts = ref<VariableDraft[]>([]);
  const revealed = ref(new Set<number>());
  const tried = ref(false);
  const savedWhileLive = ref<readonly LiveDeployment[]>([]);
  const problems = computed(() => draftProblems(drafts.value));
  const changed = computed(() => draftsChanged(drafts.value, variables.value));

  function startEditing() {
    drafts.value = toDrafts(variables.value);
    if (drafts.value.length === 0) drafts.value.push(emptyDraft());
    revealed.value = new Set();
    tried.value = false;
    save.reset();
    editing.value = true;
    emit("editing");
  }

  function addRow() {
    drafts.value.push(emptyDraft());
    void nextTick(() => document.getElementById(`variable-key-${drafts.value.at(-1)?.id}`)?.focus());
  }

  function removeRow(id: number) {
    drafts.value = drafts.value.filter(draft => draft.id !== id);
  }

  function toggleReveal(id: number) {
    const next = new Set(revealed.value);
    if (next.has(id)) next.delete(id);
    else next.add(id);
    revealed.value = next;
  }

  const save = useMutation(api => {
    const body = { variables: toVariableInputs(drafts.value) };
    return props.resourceId
      ? api.api.v1.resources({ resourceId: props.resourceId }).variables.put(body)
      : api.api.v1.environments({ environmentId: props.environmentId ?? "" }).variables.put(body, {
          query: props.profile === "preview" ? { profile: "preview" } : {},
        });
  });

  async function submit() {
    tried.value = true;
    if (problems.value.size > 0) return;
    const result = await save.run();
    if (!result) return;
    editing.value = false;
    savedWhileLive.value = live.value;
    await refresh();
    emit("saved");
    useToasts().notify({
      tone: "success",
      title: "Variables saved",
      description: "They apply to the next deployment.",
    });
  }
</script>

<template>
  <div>
    <AppListSkeleton v-if="loading" :rows="3" />
    <AppErrorState v-else-if="failure" :failure="failure" :retrying="pending" @retry="refresh()" />

    <form v-else-if="editing" class="space-y-3 px-4 py-4" novalidate @submit.prevent="submit">
      <div
        class="hidden grid-cols-[minmax(10rem,14rem)_minmax(0,1fr)_6rem_2rem] gap-x-3 text-xs font-medium text-slate-500 md:grid"
      >
        <span>Name</span><span>Value</span><span>Secret</span><span class="sr-only">Remove</span>
      </div>
      <ul class="space-y-3 md:space-y-2" aria-label="Variables being edited">
        <li
          v-for="draft in drafts"
          :key="draft.id"
          class="grid gap-x-3 gap-y-1.5 rounded-lg border border-slate-200 p-3 md:grid-cols-[minmax(10rem,14rem)_minmax(0,1fr)_6rem_2rem] md:items-start md:border-0 md:p-0"
        >
          <div>
            <label :for="`variable-key-${draft.id}`" class="mb-1 block text-xs text-slate-500 md:sr-only">Name</label>
            <UiInput
              :id="`variable-key-${draft.id}`"
              v-model="draft.key"
              autocomplete="off"
              spellcheck="false"
              class="h-9 font-mono text-[0.8125rem]"
              :aria-invalid="tried && problems.has(draft.id) ? 'true' : undefined"
              :aria-describedby="tried && problems.has(draft.id) ? `variable-problem-${draft.id}` : undefined"
            />
          </div>
          <div class="min-w-0">
            <label :for="`variable-value-${draft.id}`" class="mb-1 block text-xs text-slate-500 md:sr-only"
              >Value of {{ draft.key || "the variable" }}</label
            >
            <div
              v-if="keepsStoredSecret(draft)"
              class="flex h-9 items-center gap-2 rounded-lg border border-dashed border-slate-300 px-3 text-xs text-slate-600"
            >
              <Lock aria-hidden="true" class="size-3.5 shrink-0" />
              <span class="flex-1 truncate">{{
                draft.secretRef
                  ? `From provider ${draft.secretRef.provider}: ${draft.secretRef.key}`
                  : "Stored secret, kept as is"
              }}</span>
              <button
                :id="`variable-value-${draft.id}`"
                type="button"
                class="rounded-sm font-medium text-slate-900 underline underline-offset-2 focus-visible:outline-2 focus-visible:outline-slate-900"
                @click="draft.replace = true"
              >
                Replace
              </button>
            </div>
            <div v-else class="relative">
              <UiInput
                :id="`variable-value-${draft.id}`"
                v-model="draft.value"
                :type="draft.isSecret && !revealed.has(draft.id) ? 'password' : 'text'"
                autocomplete="off"
                spellcheck="false"
                :placeholder="draft.isSecret ? 'New secret value' : ''"
                :class="['h-9 font-mono text-[0.8125rem]', draft.isSecret ? 'pr-10' : '']"
              />
              <button
                v-if="draft.isSecret"
                type="button"
                class="absolute top-1/2 right-1.5 -translate-y-1/2 rounded p-1 text-slate-500 hover:text-slate-950 focus-visible:outline-2 focus-visible:outline-slate-900"
                :aria-label="revealed.has(draft.id) ? 'Hide the value' : 'Show the value'"
                :aria-pressed="revealed.has(draft.id)"
                @click="toggleReveal(draft.id)"
              >
                <EyeOff v-if="revealed.has(draft.id)" aria-hidden="true" class="size-4" />
                <Eye v-else aria-hidden="true" class="size-4" />
              </button>
            </div>
          </div>
          <div class="flex h-9 items-center gap-2">
            <UiCheckbox :id="`variable-secret-${draft.id}`" v-model="draft.isSecret" />
            <label :for="`variable-secret-${draft.id}`" class="text-xs text-slate-700">Secret</label>
          </div>
          <UiButton
            type="button"
            variant="ghost"
            size="icon"
            class="justify-self-end md:justify-self-auto"
            :aria-label="`Remove ${draft.key || 'this variable'}`"
            @click="removeRow(draft.id)"
          >
            <Trash2 />
          </UiButton>
          <div v-if="draft.isSecret" class="md:col-span-4 md:col-start-2 md:max-w-md">
            <label :for="`variable-mount-${draft.id}`" class="mb-1 block text-xs text-slate-500"
              >File path (optional): mounted as a read-only file instead of an environment variable</label
            >
            <UiInput
              :id="`variable-mount-${draft.id}`"
              v-model="draft.mountPath"
              autocomplete="off"
              spellcheck="false"
              placeholder="/run/secrets/name"
              class="h-8 font-mono text-xs"
            />
          </div>
          <p
            v-if="tried && problems.has(draft.id)"
            :id="`variable-problem-${draft.id}`"
            class="text-xs text-red-700 md:col-span-4"
          >
            {{ problems.get(draft.id) }}
          </p>
        </li>
      </ul>
      <UiButton type="button" variant="outline" size="sm" @click="addRow"><Plus /> Add a variable</UiButton>
      <AppProblem v-if="save.failure.value" :failure="save.failure.value" />
      <UiAlert v-if="live.length > 0" tone="info">{{ liveDeploymentNotice(live, "editing") }}</UiAlert>
      <div class="flex flex-col-reverse gap-2 border-t border-slate-100 pt-3 sm:flex-row sm:justify-end">
        <UiButton type="button" variant="outline" :disabled="save.pending.value" @click="editing = false"
          >Cancel</UiButton
        >
        <UiButton type="submit" :disabled="save.pending.value || !changed">
          <LoaderCircle v-if="save.pending.value" class="animate-spin" />
          Save variables
        </UiButton>
      </div>
    </form>

    <template v-else>
      <div v-if="savedWhileLive.length > 0" class="px-4 pt-4">
        <UiAlert tone="info" title="Saved as a pending change">{{
          liveDeploymentNotice(savedWhileLive, "saved")
        }}</UiAlert>
      </div>
      <AppEmptyState v-if="variables.length === 0" :icon="Variable" title="No variables at this level">
        <template v-if="resourceId"
          >Environment variables still apply; the configuration tab lists every effective one.</template
        >
        <template v-else-if="profile === 'preview'"
          >Preview variables apply over the default ones in pull request previews.</template
        >
        <template v-else>Every resource of the environment gets these, unless it sets its own.</template>
      </AppEmptyState>
      <ul v-else class="divide-y divide-slate-100" aria-label="Variables">
        <li
          v-for="variable in variables"
          :key="variable.key"
          class="grid gap-x-6 gap-y-0.5 px-4 py-2.5 sm:grid-cols-[minmax(10rem,16rem)_minmax(0,1fr)_auto] sm:items-baseline"
        >
          <span class="font-mono text-[0.8125rem] font-medium break-all text-slate-950">{{ variable.key }}</span>
          <span v-if="variable.isSecret" class="inline-flex items-center gap-1.5 text-xs text-slate-500">
            <Lock aria-hidden="true" class="size-3.5" />
            <span aria-hidden="true" class="font-mono tracking-widest">••••••••</span>
            {{ variable.secretRef ? `From provider: ${variable.secretRef.key}` : "Secret, never shown" }}
            <span v-if="variable.mountPath" class="font-mono">file {{ variable.mountPath }}</span>
          </span>
          <span v-else class="font-mono text-[0.8125rem] break-all text-slate-700">{{ variable.value }}</span>
          <span class="text-xs text-slate-500"><AppTime :value="variable.updatedAt" /></span>
        </li>
      </ul>
      <div v-if="canEdit" class="border-t border-slate-100 px-4 py-3">
        <UiButton variant="outline" size="sm" @click="startEditing"><Pencil /> Edit variables</UiButton>
      </div>
    </template>
  </div>
</template>
