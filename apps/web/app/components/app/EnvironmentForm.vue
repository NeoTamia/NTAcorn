<script setup lang="ts">
  import { LoaderCircle } from "@lucide/vue";
  import { LOCAL_SERVER_ID, type Environment, type EnvironmentDefaults } from "@neotamia/ntacorn-contracts";
  import { slugify, slugProblem, TLS_OPTIONS } from "~/lib/forms";

  // Creates a permanent environment, or edits one: name, defaults and the server it deploys to.
  // Moving to another server is refused while the environment has deployments (I20).
  const props = defineProps<{ projectId?: string | undefined; environment?: Environment | undefined }>();
  const emit = defineEmits<{ saved: [environment: Environment] }>();
  const open = defineModel<boolean>("open", { default: false });

  const { servers } = useServerDirectory();
  const serverOptions = computed(() => servers.data.value?.items ?? []);

  const name = ref("");
  const slug = ref("");
  const slugTouched = ref(false);
  const serverId = ref("");
  const tls = ref("");
  const strategy = ref("");
  const tried = ref(false);

  watch(open, isOpen => {
    if (!isOpen) return;
    tried.value = false;
    save.reset();
    name.value = props.environment?.name ?? "";
    slug.value = props.environment?.slug ?? "";
    slugTouched.value = Boolean(props.environment);
    serverId.value = props.environment?.serverId ?? LOCAL_SERVER_ID;
    tls.value = props.environment?.defaults.tls?.strategy ?? "";
    strategy.value = props.environment?.defaults.strategy ?? "";
  });
  watch(name, value => {
    if (!slugTouched.value) slug.value = slugify(value);
  });

  const nameProblem = computed(() => (name.value.trim() ? undefined : "Enter a name."));
  const slugError = computed(() => (props.environment ? undefined : slugProblem(slug.value)));

  function defaults(): EnvironmentDefaults {
    const current = props.environment?.defaults ?? {};
    const next: Record<string, unknown> = { ...current };
    if (tls.value) next.tls = { ...current.tls, strategy: tls.value };
    else delete next.tls;
    if (strategy.value) next.strategy = strategy.value;
    else delete next.strategy;
    // The selects only offer valid values.
    return next as EnvironmentDefaults;
  }

  const save = useMutation(api => {
    const server = serverOptions.value.length ? { serverId: serverId.value } : {};
    if (props.environment) {
      const moved = serverId.value !== (props.environment.serverId ?? LOCAL_SERVER_ID);
      return api.api.v1.environments({ environmentId: props.environment.id }).patch({
        name: name.value.trim(),
        defaults: defaults(),
        ...(moved ? server : {}),
      });
    }
    return api.api.v1.projects({ projectId: props.projectId ?? "" }).environments.post({
      slug: slug.value,
      name: name.value.trim(),
      defaults: defaults(),
      ...server,
    });
  });

  async function submit() {
    tried.value = true;
    if (nameProblem.value || slugError.value) return;
    const environment = await save.run();
    if (!environment) return;
    open.value = false;
    emit("saved", environment);
  }
</script>

<template>
  <UiDialog v-model:open="open">
    <UiDialogContent>
      <UiDialogHeader>
        <UiDialogTitle>{{ environment ? `Edit ${environment.name}` : "New environment" }}</UiDialogTitle>
        <UiDialogDescription>
          {{
            environment
              ? "Defaults apply to the next deployment of its resources."
              : "A permanent environment such as staging. Previews are created by pull requests."
          }}
        </UiDialogDescription>
      </UiDialogHeader>
      <form class="space-y-4" novalidate @submit.prevent="submit">
        <div class="grid gap-4 sm:grid-cols-2">
          <div class="space-y-1.5">
            <UiLabel for="environment-name">Name</UiLabel>
            <UiInput
              id="environment-name"
              v-model="name"
              maxlength="100"
              class="h-10 text-sm"
              :aria-invalid="tried && nameProblem ? 'true' : undefined"
            />
            <p v-if="tried && nameProblem" class="text-xs text-red-700">{{ nameProblem }}</p>
          </div>
          <div v-if="!environment" class="space-y-1.5">
            <UiLabel for="environment-slug">Slug</UiLabel>
            <UiInput
              id="environment-slug"
              v-model="slug"
              maxlength="32"
              spellcheck="false"
              class="h-10 font-mono text-sm"
              :aria-invalid="tried && slugError ? 'true' : undefined"
              @input="slugTouched = true"
            />
            <p v-if="tried && slugError" class="text-xs text-red-700">{{ slugError }}</p>
          </div>
        </div>
        <div v-if="serverOptions.length" class="space-y-1.5">
          <UiLabel for="environment-server">Server</UiLabel>
          <UiNativeSelect id="environment-server" v-model="serverId" aria-describedby="environment-server-hint">
            <option v-for="server in serverOptions" :key="server.id" :value="server.id">
              {{ server.name }} ({{ server.status }})
            </option>
          </UiNativeSelect>
          <p id="environment-server-hint" class="text-xs text-slate-500">
            {{ environment ? "An environment that already deployed cannot move." : "Where its resources run." }}
          </p>
        </div>
        <div class="grid gap-4 sm:grid-cols-2">
          <div class="space-y-1.5">
            <UiLabel for="environment-tls">TLS</UiLabel>
            <UiNativeSelect id="environment-tls" v-model="tls">
              <option value="">From the project</option>
              <option v-for="option in TLS_OPTIONS" :key="option.value" :value="option.value">
                {{ option.label }}
              </option>
            </UiNativeSelect>
          </div>
          <div class="space-y-1.5">
            <UiLabel for="environment-strategy">Strategy</UiLabel>
            <UiNativeSelect id="environment-strategy" v-model="strategy">
              <option value="">From the project</option>
              <option value="recreate">Recreate</option>
              <option value="start-first">Start first</option>
            </UiNativeSelect>
          </div>
        </div>
        <AppProblem v-if="save.failure.value" :failure="save.failure.value" />
        <UiDialogFooter>
          <UiButton type="button" variant="outline" @click="open = false">Cancel</UiButton>
          <UiButton type="submit" :disabled="save.pending.value">
            <LoaderCircle v-if="save.pending.value" class="animate-spin" />
            {{ environment ? "Save" : "Create the environment" }}
          </UiButton>
        </UiDialogFooter>
      </form>
    </UiDialogContent>
  </UiDialog>
</template>
