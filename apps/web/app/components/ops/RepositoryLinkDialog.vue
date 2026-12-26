<script setup lang="ts">
  import type { GitInstallation, PutRepositoryLink, RepositoryLink } from "@neotamia/ntacorn-contracts";

  // Links a resource to a repository the GitHub App can reach (PUT /resources/:id/repository). The
  // repositories come from the installations' cache, refreshed by GitHub's webhooks. Below owners and
  // admins, only the installations the resource's project allows are offered (lot J7, M13), with the
  // repository the resource already has; the API refuses the others anyway.
  const props = defineProps<{
    resourceId: string;
    resourceName: string;
    installations: readonly GitInstallation[];
    current?: RepositoryLink | undefined;
    /** The resource's project: without it, every installation is offered. */
    projectId?: string | undefined;
  }>();
  const open = defineModel<boolean>("open", { default: false });
  const emit = defineEmits<{ linked: [link: RepositoryLink] }>();

  const unrestricted = useCan("manageGit", "GitApp");
  const allowed = useApiData(
    () => `project:${props.projectId ?? "none"}:git-installations`,
    async api =>
      props.projectId
        ? api.api.v1.projects({ projectId: props.projectId }).git.installations.get()
        : { data: { items: [] }, error: null }
  );
  const offered = (installation: GitInstallation) =>
    unrestricted.value ||
    !props.projectId ||
    installation.installationId === props.current?.installationId ||
    (allowed.data.value?.items ?? []).some(item => item.installationId === installation.installationId);
  const choices = computed(() =>
    props.installations
      .filter(installation => !installation.suspendedAt && offered(installation))
      .flatMap(installation =>
        installation.repositories.map(repository => ({
          value: `${installation.installationId}:${repository.fullName}`,
          label: `${repository.fullName}${repository.private ? " (private)" : ""}`,
          installationId: installation.installationId,
          owner: repository.owner,
          repo: repository.repo,
        }))
      )
      .toSorted((a, b) => a.label.localeCompare(b.label))
  );
  const selected = ref("");
  const path = ref("");
  const link = useMutation((api, body: PutRepositoryLink) =>
    api.api.v1.resources({ resourceId: props.resourceId }).repository.put(body)
  );

  watch(open, value => {
    if (!value) return;
    link.reset();
    const current = props.current;
    selected.value = current
      ? `${current.installationId}:${current.owner}/${current.repo}`
      : (choices.value[0]?.value ?? "");
    path.value = current?.path ?? "";
  });

  async function submit() {
    const choice = choices.value.find(item => item.value === selected.value);
    if (!choice) return;
    const result = await link.run({
      owner: choice.owner,
      repo: choice.repo,
      installationId: choice.installationId,
      ...(path.value.trim() ? { path: path.value.trim().replace(/^\/+|\/+$/g, "") } : {}),
    });
    if (!result) return;
    open.value = false;
    emit("linked", result);
  }
</script>

<template>
  <OpsDialog
    v-model:open="open"
    :title="`Link ${resourceName} to a repository`"
    description="Pushes to the repository can then deploy the resource through its triggers."
  >
    <p
      v-if="choices.length === 0 && props.installations.length > 0 && !unrestricted"
      class="text-[0.8125rem] text-slate-600"
    >
      No installation of the GitHub App is allowed for this project: an owner or an admin allows one under Repository
      access, on the project's page.
    </p>
    <p v-else-if="choices.length === 0" class="text-[0.8125rem] text-slate-600">
      The GitHub App reaches no repository yet: install it on an account and grant it repositories first.
    </p>
    <form v-else :id="`link-${resourceId}`" class="space-y-4" @submit.prevent="submit">
      <OpsField :id="`link-repo-${resourceId}`" label="Repository">
        <OpsSelect :id="`link-repo-${resourceId}`" v-model="selected" :options="choices" required />
      </OpsField>
      <OpsField
        :id="`link-path-${resourceId}`"
        label="Path"
        optional
        hint="Monorepo directory holding paas.yaml and the build context."
      >
        <UiInput :id="`link-path-${resourceId}`" v-model="path" placeholder="apps/web" :maxlength="1024" />
      </OpsField>
      <OpsFormError :failure="link.failure.value" />
    </form>
    <template #footer>
      <UiButton variant="outline" @click="open = false">Cancel</UiButton>
      <UiButton
        v-if="choices.length > 0"
        type="submit"
        :form="`link-${resourceId}`"
        :disabled="link.pending.value || !selected"
        >Link repository</UiButton
      >
    </template>
  </OpsDialog>
</template>
