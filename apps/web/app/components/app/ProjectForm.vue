<script setup lang="ts">
  import { LoaderCircle } from "@lucide/vue";
  import type { Project, ProjectDefaults } from "@neotamia/ntacorn-contracts";
  import { slugify, slugProblem, TLS_OPTIONS } from "~/lib/forms";

  // Creates a project (with its production environment, I2), or edits its name, description and
  // the defaults its environments and resources inherit.
  const props = defineProps<{ project?: Project | undefined }>();
  const emit = defineEmits<{ saved: [project: Project] }>();
  const open = defineModel<boolean>("open", { default: false });

  const name = ref("");
  const slug = ref("");
  const slugTouched = ref(false);
  const description = ref("");
  const tls = ref("");
  const strategy = ref("");
  const networkScope = ref("");
  const tried = ref(false);

  watch(open, isOpen => {
    if (!isOpen) return;
    tried.value = false;
    save.reset();
    name.value = props.project?.name ?? "";
    slug.value = props.project?.slug ?? "";
    slugTouched.value = Boolean(props.project);
    description.value = props.project?.description ?? "";
    tls.value = props.project?.defaults.tls?.strategy ?? "";
    strategy.value = props.project?.defaults.strategy ?? "";
    networkScope.value = props.project?.defaults.network?.scope ?? "";
  });
  watch(name, value => {
    if (!slugTouched.value) slug.value = slugify(value);
  });

  const nameProblem = computed(() => (name.value.trim() ? undefined : "Enter a name."));
  const slugError = computed(() => (props.project ? undefined : slugProblem(slug.value)));

  function defaults(): ProjectDefaults {
    // Keeps what the form does not show (limits, a DNS provider); the selects only offer valid values.
    const current = props.project?.defaults ?? {};
    const next: Record<string, unknown> = { ...current };
    if (tls.value) next.tls = { ...current.tls, strategy: tls.value };
    else delete next.tls;
    if (strategy.value) next.strategy = strategy.value;
    else delete next.strategy;
    if (networkScope.value) next.network = { scope: networkScope.value };
    else delete next.network;
    return next as ProjectDefaults;
  }

  const save = useMutation(api =>
    props.project
      ? api.api.v1.projects({ projectId: props.project.id }).patch({
          name: name.value.trim(),
          description: description.value.trim(),
          defaults: defaults(),
        })
      : api.api.v1.projects.post({
          slug: slug.value,
          name: name.value.trim(),
          ...(description.value.trim() ? { description: description.value.trim() } : {}),
        })
  );

  async function submit() {
    tried.value = true;
    if (nameProblem.value || slugError.value) return;
    const project = await save.run();
    if (!project) return;
    open.value = false;
    emit("saved", project);
  }
</script>

<template>
  <UiDialog v-model:open="open">
    <UiDialogContent>
      <UiDialogHeader>
        <UiDialogTitle>{{ project ? "Edit the project" : "New project" }}</UiDialogTitle>
        <UiDialogDescription>
          {{
            project
              ? "Defaults apply to the next deployment of each resource that does not set its own."
              : "It starts with a production environment."
          }}
        </UiDialogDescription>
      </UiDialogHeader>
      <form class="space-y-4" novalidate @submit.prevent="submit">
        <div class="space-y-1.5">
          <UiLabel for="project-name">Name</UiLabel>
          <UiInput
            id="project-name"
            v-model="name"
            maxlength="100"
            class="h-10 text-sm"
            :aria-invalid="tried && nameProblem ? 'true' : undefined"
          />
          <p v-if="tried && nameProblem" class="text-xs text-red-700">{{ nameProblem }}</p>
        </div>
        <div v-if="!project" class="space-y-1.5">
          <UiLabel for="project-slug">Slug</UiLabel>
          <UiInput
            id="project-slug"
            v-model="slug"
            maxlength="32"
            spellcheck="false"
            class="h-10 font-mono text-sm"
            :aria-invalid="tried && slugError ? 'true' : undefined"
            aria-describedby="project-slug-hint"
            @input="slugTouched = true"
          />
          <p id="project-slug-hint" :class="['text-xs', tried && slugError ? 'text-red-700' : 'text-slate-500']">
            {{
              tried && slugError
                ? slugError
                : "Unique on the instance; it names containers and hostnames, and cannot change."
            }}
          </p>
        </div>
        <div class="space-y-1.5">
          <UiLabel for="project-description">Description</UiLabel>
          <UiTextarea id="project-description" v-model="description" :rows="2" />
        </div>
        <fieldset v-if="project" class="grid gap-4 sm:grid-cols-3">
          <legend class="mb-2 text-sm font-medium text-slate-900">Defaults</legend>
          <div class="space-y-1.5">
            <UiLabel for="project-tls" class="text-xs text-slate-600">TLS</UiLabel>
            <UiNativeSelect id="project-tls" v-model="tls">
              <option value="">From the instance</option>
              <option v-for="option in TLS_OPTIONS" :key="option.value" :value="option.value">
                {{ option.label }}
              </option>
            </UiNativeSelect>
          </div>
          <div class="space-y-1.5">
            <UiLabel for="project-strategy" class="text-xs text-slate-600">Strategy</UiLabel>
            <UiNativeSelect id="project-strategy" v-model="strategy">
              <option value="">From the instance</option>
              <option value="recreate">Recreate</option>
              <option value="start-first">Start first</option>
            </UiNativeSelect>
          </div>
          <div class="space-y-1.5">
            <UiLabel for="project-network" class="text-xs text-slate-600">Network scope</UiLabel>
            <UiNativeSelect id="project-network" v-model="networkScope">
              <option value="">From the instance</option>
              <option value="environment">Per environment</option>
              <option value="project">Whole project</option>
            </UiNativeSelect>
          </div>
        </fieldset>
        <AppProblem v-if="save.failure.value" :failure="save.failure.value" />
        <UiDialogFooter>
          <UiButton type="button" variant="outline" @click="open = false">Cancel</UiButton>
          <UiButton type="submit" :disabled="save.pending.value">
            <LoaderCircle v-if="save.pending.value" class="animate-spin" />
            {{ project ? "Save" : "Create the project" }}
          </UiButton>
        </UiDialogFooter>
      </form>
    </UiDialogContent>
  </UiDialog>
</template>
