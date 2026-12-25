<script setup lang="ts">
  import { ExternalLink, GitBranch, GitFork } from "@lucide/vue";
  import { isUnlinked, repositoryUrl } from "~/lib/git";

  // The repository a resource builds from and the triggers that deploy it (M3, spec M3 2).
  const props = defineProps<{ resourceId: string; resourceSlug: string }>();

  const link = useApiData(
    () => `resource:${props.resourceId}:repository`,
    api => api.api.v1.resources({ resourceId: props.resourceId }).repository.get()
  );
  const triggers = useApiData(
    () => `resource:${props.resourceId}:triggers`,
    api => api.api.v1.resources({ resourceId: props.resourceId }).triggers.get()
  );

  const unlinked = computed(() => isUnlinked(link.failure.value));
  // Branches first, then tags, each by pattern.
  const sortedTriggers = computed(() =>
    (triggers.data.value?.items ?? []).toSorted(
      (a, b) => Number(a.kind === "tag") - Number(b.kind === "tag") || a.pattern.localeCompare(b.pattern)
    )
  );
</script>

<template>
  <div class="space-y-4">
    <AppPanel title="Repository" description="Pushes to this GitHub repository can deploy the resource.">
      <AppListSkeleton v-if="link.loading.value" :rows="1" />
      <AppEmptyState
        v-else-if="unlinked"
        :icon="GitFork"
        title="Not linked to a repository"
        :command="`acorn resource link ${resourceSlug} <owner/repo>`"
      >
        Link a repository the GitHub App can reach to build this resource from it and deploy it on push.
      </AppEmptyState>
      <AppErrorState
        v-else-if="link.failure.value"
        :failure="link.failure.value"
        :retrying="link.pending.value"
        @retry="link.refresh()"
      />
      <dl
        v-else-if="link.data.value"
        aria-label="Linked repository"
        class="grid grid-cols-2 gap-x-6 gap-y-3 px-4 py-3.5 md:grid-cols-[minmax(0,2fr)_repeat(3,minmax(0,1fr))]"
      >
        <div class="col-span-2 min-w-0 md:col-span-1">
          <dt class="text-xs text-slate-500">Repository</dt>
          <dd class="mt-0.5">
            <a
              :href="repositoryUrl(link.data.value)"
              target="_blank"
              rel="noopener noreferrer"
              class="inline-flex min-w-0 items-center gap-1 rounded-sm font-mono text-[0.8125rem] font-medium break-all text-slate-950 hover:underline underline-offset-4 focus-visible:outline-2 focus-visible:outline-slate-900"
            >
              {{ link.data.value.owner }}/{{ link.data.value.repo }}
              <ExternalLink aria-hidden="true" class="size-3.5 shrink-0 text-slate-400" />
              <span class="sr-only">(opens in a new tab)</span>
            </a>
          </dd>
        </div>
        <div>
          <dt class="text-xs text-slate-500">Path</dt>
          <dd class="mt-0.5 font-mono text-[0.8125rem] break-all text-slate-900">
            {{ link.data.value.path ?? "repository root" }}
          </dd>
        </div>
        <div>
          <dt class="text-xs text-slate-500">Default branch</dt>
          <dd class="mt-0.5 font-mono text-[0.8125rem] text-slate-900">{{ link.data.value.defaultBranch }}</dd>
        </div>
        <div>
          <dt class="text-xs text-slate-500">Linked</dt>
          <dd class="mt-0.5 text-[0.8125rem] text-slate-900"><AppTime :value="link.data.value.createdAt" /></dd>
        </div>
      </dl>
    </AppPanel>

    <AppPanel title="Triggers" description="Branches and tags whose pushes deploy this resource's environment.">
      <AppListSkeleton v-if="triggers.loading.value" :rows="2" />
      <AppErrorState
        v-else-if="triggers.failure.value"
        :failure="triggers.failure.value"
        :retrying="triggers.pending.value"
        @retry="triggers.refresh()"
      />
      <AppEmptyState
        v-else-if="sortedTriggers.length === 0"
        :icon="GitBranch"
        title="No triggers"
        :command="`acorn trigger add ${resourceSlug} --branch main`"
      >
        <template v-if="unlinked">Link a repository first; a trigger then deploys on each matching push.</template>
        <template v-else>Without a trigger, pushes to the repository deploy nothing.</template>
      </AppEmptyState>
      <ul v-else class="divide-y divide-slate-100" aria-label="Triggers">
        <li
          v-for="trigger in sortedTriggers"
          :key="trigger.id"
          class="grid gap-x-6 gap-y-1 px-4 py-3 sm:grid-cols-[5rem_minmax(0,1fr)_auto] sm:items-center"
        >
          <span class="text-xs text-slate-500">{{ trigger.kind }}</span>
          <span class="font-mono text-[0.8125rem] font-medium break-all text-slate-950">{{ trigger.pattern }}</span>
          <span class="flex flex-wrap items-center gap-2 text-xs text-slate-600">
            <span>{{ trigger.requireCiPass ? "waits for the CI" : "ignores the CI" }}</span>
            <span
              v-if="!trigger.enabled"
              class="rounded border border-slate-200 px-1.5 text-[0.6875rem] leading-5 text-slate-600"
              >disabled</span
            >
          </span>
        </li>
      </ul>
    </AppPanel>
  </div>
</template>
