<script setup lang="ts">
  import { LoaderCircle } from "@lucide/vue";
  import type { Resource, ResourceSpec } from "@neotamia/ntacorn-contracts";
  import { slugify, slugProblem } from "~/lib/forms";

  // Creates a resource in an environment, or edits one. Editing sends `If-Match: <specVersion>`: when
  // someone else changed the resource meanwhile the API answers SPEC_VERSION_CONFLICT (412) and the
  // form offers to reload rather than overwrite. A database or cache only changes its name here.
  const props = defineProps<{ environmentId?: string | undefined; resource?: Resource | undefined }>();
  const emit = defineEmits<{ saved: [resource: Resource]; reload: [] }>();
  const open = defineModel<boolean>("open", { default: false });

  const name = ref("");
  const slug = ref("");
  const slugTouched = ref(false);
  /** application, container or worker: the types this form creates. */
  const type = ref<string>("application");
  const sourceKind = ref<"image" | "git">("image");
  const image = ref("");
  const repository = ref("");
  const gitRef = ref("");
  const path = ref("");
  const port = ref("");
  const tried = ref(false);

  const buildable = computed(() => !props.resource || "source" in props.resource.spec);
  const exposable = computed(() => type.value !== "worker");

  watch(open, isOpen => {
    if (!isOpen) return;
    tried.value = false;
    save.reset();
    const resource = props.resource;
    name.value = resource?.name ?? "";
    slug.value = resource?.slug ?? "";
    slugTouched.value = Boolean(resource);
    const spec = resource?.spec;
    type.value =
      spec && (spec.type === "application" || spec.type === "container" || spec.type === "worker")
        ? spec.type
        : "application";
    if (spec && "source" in spec) {
      sourceKind.value = spec.source.kind;
      image.value = spec.source.kind === "image" ? spec.source.image : "";
      repository.value = spec.source.kind === "git" ? spec.source.repository.url : "";
      gitRef.value = spec.source.kind === "git" ? (spec.source.repository.ref ?? "") : "";
      path.value = spec.source.kind === "git" ? (spec.source.repository.path ?? "") : "";
    } else {
      sourceKind.value = "image";
      image.value = repository.value = gitRef.value = path.value = "";
    }
    port.value = spec && "exposure" in spec && spec.exposure ? String(spec.exposure.http.port) : resource ? "" : "3000";
  });
  watch(name, value => {
    if (!slugTouched.value) slug.value = slugify(value);
  });

  const problems = computed(() => {
    const list: Record<string, string> = {};
    if (!name.value.trim()) list.name = "Enter a name.";
    if (!props.resource) {
      const problem = slugProblem(slug.value);
      if (problem) list.slug = problem;
    }
    if (buildable.value) {
      if (sourceKind.value === "image" && !image.value.trim()) list.source = "Enter an image reference.";
      if (sourceKind.value === "git" && !/^(https?:\/\/|git@|file:\/\/)/.test(repository.value.trim()))
        list.source = "Enter the repository URL (https://...).";
      if (
        exposable.value &&
        port.value &&
        !(Number(port.value) >= 1 && Number(port.value) <= 65535 && Number.isInteger(Number(port.value)))
      )
        list.port = "Enter a port between 1 and 65535, or leave it empty.";
    }
    return list;
  });

  function buildSpec(): ResourceSpec | undefined {
    if (!buildable.value) return undefined;
    const source =
      sourceKind.value === "image"
        ? ({ kind: "image", image: image.value.trim() } as const)
        : ({
            kind: "git",
            repository: {
              url: repository.value.trim(),
              ...(gitRef.value.trim() ? { ref: gitRef.value.trim() } : {}),
              ...(path.value.trim() ? { path: path.value.trim() } : {}),
            },
          } as const);
    const previous = props.resource?.spec;
    const base = previous && "source" in previous ? { ...previous } : { type: type.value };
    // Keeps every field this form does not show (volumes, health check, bindings...).
    const spec: Record<string, unknown> = { ...base, type: previous?.type ?? type.value, source };
    if (spec.type !== "worker" && spec.type !== "cron") {
      const http = previous && "exposure" in previous ? previous.exposure?.http : undefined;
      if (port.value) spec.exposure = { http: { ...http, port: Number(port.value) } };
      else delete spec.exposure;
    }
    // Shaped like ResourceSpec by construction; the API validates it against ResourceSpecSchema.
    return spec as ResourceSpec;
  }

  const save = useMutation(api => {
    const spec = buildSpec();
    if (props.resource) {
      return api.api.v1
        .resources({ resourceId: props.resource.id })
        .patch(
          { name: name.value.trim(), ...(spec ? { spec } : {}) },
          { headers: { "if-match": String(props.resource.specVersion) } }
        );
    }
    return api.api.v1.environments({ environmentId: props.environmentId ?? "" }).resources.post({
      slug: slug.value,
      name: name.value.trim(),
      spec: spec as ResourceSpec,
    });
  });
  const conflict = computed(() => save.failure.value?.code === "SPEC_VERSION_CONFLICT");

  async function submit() {
    tried.value = true;
    if (Object.keys(problems.value).length) return;
    const resource = await save.run();
    if (!resource) return;
    open.value = false;
    emit("saved", resource);
  }

  function reload() {
    open.value = false;
    emit("reload");
  }
</script>

<template>
  <UiDialog v-model:open="open">
    <UiDialogContent class="sm:max-w-xl">
      <UiDialogHeader>
        <UiDialogTitle>{{ resource ? `Edit ${resource.name}` : "New resource" }}</UiDialogTitle>
        <UiDialogDescription>
          {{
            resource
              ? "Changes apply to the next deployment; the running one keeps its configuration."
              : "An application or container this environment runs. Deploy it once created."
          }}
        </UiDialogDescription>
      </UiDialogHeader>
      <form class="space-y-4" novalidate @submit.prevent="submit">
        <div class="grid gap-4 sm:grid-cols-2">
          <div class="space-y-1.5">
            <UiLabel for="resource-name">Name</UiLabel>
            <UiInput
              id="resource-name"
              v-model="name"
              maxlength="100"
              class="h-10 text-sm"
              :aria-invalid="tried && problems.name ? 'true' : undefined"
            />
            <p v-if="tried && problems.name" class="text-xs text-red-700">{{ problems.name }}</p>
          </div>
          <div v-if="!resource" class="space-y-1.5">
            <UiLabel for="resource-slug">Slug</UiLabel>
            <UiInput
              id="resource-slug"
              v-model="slug"
              maxlength="32"
              spellcheck="false"
              class="h-10 font-mono text-sm"
              :aria-invalid="tried && problems.slug ? 'true' : undefined"
              aria-describedby="resource-slug-hint"
              @input="slugTouched = true"
            />
            <p id="resource-slug-hint" :class="['text-xs', tried && problems.slug ? 'text-red-700' : 'text-slate-500']">
              {{ tried && problems.slug ? problems.slug : "Names its containers and its platform hostname." }}
            </p>
          </div>
        </div>
        <template v-if="buildable">
          <div v-if="!resource" class="space-y-1.5">
            <UiLabel for="resource-type">Type</UiLabel>
            <UiNativeSelect id="resource-type" v-model="type">
              <option value="application">Application (built or pulled, can be exposed)</option>
              <option value="container">Container (an image as is)</option>
              <option value="worker">Worker (no HTTP)</option>
            </UiNativeSelect>
          </div>
          <fieldset class="space-y-3">
            <legend class="text-sm font-medium text-slate-900">Source</legend>
            <div
              class="inline-flex rounded-md border border-slate-300 bg-slate-50 p-0.5"
              role="radiogroup"
              aria-label="Source kind"
            >
              <button
                v-for="option in [
                  { value: 'image', label: 'Image' },
                  { value: 'git', label: 'Git repository' },
                ] as const"
                :key="option.value"
                type="button"
                role="radio"
                :aria-checked="sourceKind === option.value"
                class="h-7 rounded px-2.5 text-xs font-medium text-slate-600 transition-colors hover:text-slate-950 focus-visible:outline-2 focus-visible:outline-slate-900 aria-checked:bg-white aria-checked:text-slate-950 aria-checked:shadow-[0_1px_2px_rgb(15_23_42/0.08)]"
                @click="sourceKind = option.value"
              >
                {{ option.label }}
              </button>
            </div>
            <div v-if="sourceKind === 'image'" class="space-y-1.5">
              <UiLabel for="resource-image">Image</UiLabel>
              <UiInput
                id="resource-image"
                v-model="image"
                spellcheck="false"
                placeholder="ghcr.io/acme/shop:1.4.2"
                class="h-10 font-mono text-sm"
                :aria-invalid="tried && problems.source ? 'true' : undefined"
              />
            </div>
            <div v-else class="grid gap-3 sm:grid-cols-[minmax(0,2fr)_minmax(0,1fr)_minmax(0,1fr)]">
              <div class="space-y-1.5">
                <UiLabel for="resource-repository">Repository URL</UiLabel>
                <UiInput
                  id="resource-repository"
                  v-model="repository"
                  spellcheck="false"
                  placeholder="https://github.com/acme/shop"
                  class="h-10 font-mono text-sm"
                  :aria-invalid="tried && problems.source ? 'true' : undefined"
                />
              </div>
              <div class="space-y-1.5">
                <UiLabel for="resource-ref">Branch or tag</UiLabel>
                <UiInput
                  id="resource-ref"
                  v-model="gitRef"
                  spellcheck="false"
                  placeholder="main"
                  class="h-10 font-mono text-sm"
                />
              </div>
              <div class="space-y-1.5">
                <UiLabel for="resource-path">Path</UiLabel>
                <UiInput
                  id="resource-path"
                  v-model="path"
                  spellcheck="false"
                  placeholder="."
                  class="h-10 font-mono text-sm"
                />
              </div>
            </div>
            <p v-if="tried && problems.source" class="text-xs text-red-700">{{ problems.source }}</p>
          </fieldset>
          <div v-if="exposable" class="space-y-1.5">
            <UiLabel for="resource-port">HTTP port</UiLabel>
            <UiInput
              id="resource-port"
              v-model="port"
              inputmode="numeric"
              class="h-10 w-32 font-mono text-sm"
              :aria-invalid="tried && problems.port ? 'true' : undefined"
              aria-describedby="resource-port-hint"
            />
            <p id="resource-port-hint" :class="['text-xs', tried && problems.port ? 'text-red-700' : 'text-slate-500']">
              {{
                tried && problems.port
                  ? problems.port
                  : "The port the container listens on. Empty: not exposed, no domain."
              }}
            </p>
          </div>
        </template>
        <UiAlert v-if="conflict" tone="warning" title="This resource changed since you opened it">
          Someone saved another version meanwhile. Reload it to see their change, then edit again.
          <template #actions
            ><UiButton type="button" size="sm" variant="outline" @click="reload">Reload</UiButton></template
          >
        </UiAlert>
        <AppProblem v-else-if="save.failure.value" :failure="save.failure.value" />
        <UiDialogFooter>
          <UiButton type="button" variant="outline" @click="open = false">Cancel</UiButton>
          <UiButton type="submit" :disabled="save.pending.value">
            <LoaderCircle v-if="save.pending.value" class="animate-spin" />
            {{ resource ? "Save" : "Create the resource" }}
          </UiButton>
        </UiDialogFooter>
      </form>
    </UiDialogContent>
  </UiDialog>
</template>
