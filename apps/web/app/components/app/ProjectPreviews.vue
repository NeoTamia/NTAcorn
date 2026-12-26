<script setup lang="ts">
  import type { Environment } from "@neotamia/ntacorn-contracts";
  import { ExternalLink, GitPullRequest, Lock } from "@lucide/vue";
  import { describeTtl, shortSha, templateLabel } from "~/lib/git";

  // Preview policy and pull request previews of a project (NTA-15, M3-F). The basic auth password is
  // stored encrypted and never returned: only its user is shown.
  const props = defineProps<{ projectId: string; projectSlug: string; environments: readonly Environment[] }>();

  const policy = useApiData(
    () => `project:${props.projectId}:preview-policy`,
    api => api.api.v1.projects({ projectId: props.projectId })["preview-policy"].get()
  );
  const previews = useApiData(
    () => `project:${props.projectId}:previews`,
    api => api.api.v1.projects({ projectId: props.projectId }).previews.get()
  );
  const sortedPreviews = computed(() =>
    (previews.data.value?.items ?? []).toSorted((a, b) => b.pullRequest - a.pullRequest)
  );
  // Previews move on their own (CI gate, deployment, TTL sweeper) while the page is open.
  usePolling(() => previews.data.value !== undefined, previews.refresh, 15_000);
</script>

<template>
  <div class="space-y-4">
    <AppPanel title="Preview policy" description="When a pull request gets its own environment, and how long it lives.">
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
            {{ templateLabel(policy.data.value, environments) }}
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

    <AppPanel title="Previews">
      <AppListSkeleton v-if="previews.loading.value" :rows="2" />
      <AppErrorState
        v-else-if="previews.failure.value"
        :failure="previews.failure.value"
        :retrying="previews.pending.value"
        @retry="previews.refresh()"
      />
      <AppEmptyState
        v-else-if="sortedPreviews.length === 0"
        :icon="GitPullRequest"
        title="No previews"
        :command="policy.data.value?.enabled ? undefined : `acorn preview policy ${projectSlug} --enable`"
      >
        <template v-if="policy.data.value?.enabled">Each open pull request of a linked repository gets one.</template>
        <template v-else>Previews are disabled for this project.</template>
      </AppEmptyState>
      <div v-else>
        <div
          class="hidden grid-cols-[6rem_minmax(0,1fr)_minmax(0,1.3fr)_8rem_10rem] gap-x-6 border-b border-slate-100 px-4 py-2 text-xs font-medium text-slate-500 lg:grid"
        >
          <span>Pull request</span><span>Head</span><span>URL</span><span>Expires</span
          ><span class="justify-self-end">Status</span>
        </div>
        <ul class="divide-y divide-slate-100" aria-label="Previews">
          <li
            v-for="preview in sortedPreviews"
            :key="preview.pullRequest"
            class="grid grid-cols-2 gap-x-6 gap-y-1.5 px-4 py-3 lg:grid-cols-[6rem_minmax(0,1fr)_minmax(0,1.3fr)_8rem_10rem] lg:items-center"
          >
            <div class="flex items-center gap-2">
              <NuxtLink
                v-if="preview.environmentId"
                :to="{ query: { env: preview.slug } }"
                class="rounded-sm font-medium text-slate-950 hover:underline underline-offset-4 focus-visible:outline-2 focus-visible:outline-slate-900"
                >PR #{{ preview.pullRequest }}</NuxtLink
              >
              <span v-else class="font-medium text-slate-950">PR #{{ preview.pullRequest }}</span>
              <span
                v-if="preview.fork"
                class="rounded border border-slate-200 px-1.5 text-[0.6875rem] leading-5 text-slate-600"
                >fork</span
              >
            </div>
            <span class="justify-self-end lg:order-last"
              ><AppStatusBadge kind="preview" :status="preview.state"
            /></span>
            <span class="col-span-2 min-w-0 truncate font-mono text-xs text-slate-600 lg:col-span-1">
              {{ preview.headRef }}<span class="text-slate-400">@</span>{{ shortSha(preview.headSha) }}
            </span>
            <span class="col-span-2 min-w-0 lg:col-span-1">
              <a
                v-if="preview.url"
                :href="preview.url"
                target="_blank"
                rel="noopener noreferrer"
                class="inline-flex max-w-full items-center gap-1 rounded-sm font-mono text-xs text-slate-900 hover:underline underline-offset-4 focus-visible:outline-2 focus-visible:outline-slate-900"
              >
                <span class="truncate">{{ preview.url.replace(/^https?:\/\//, "") }}</span>
                <ExternalLink aria-hidden="true" class="size-3.5 shrink-0 text-slate-400" />
                <span class="sr-only">(opens in a new tab)</span>
              </a>
              <span v-else-if="preview.state === 'awaiting_approval'" class="text-xs text-slate-600">
                Fork:
                <code class="font-mono"
                  >acorn preview approve {{ preview.pullRequest }} --sha {{ preview.headSha }}</code
                >
              </span>
              <span v-else class="text-xs text-slate-500">no URL yet</span>
            </span>
            <span class="col-span-2 text-xs text-slate-600 lg:col-span-1">
              <template v-if="preview.expiresAt"
                ><span class="text-slate-500 lg:hidden">Expires </span><AppTime :value="preview.expiresAt"
              /></template>
              <span v-else class="text-slate-500">no expiry yet</span>
            </span>
          </li>
        </ul>
      </div>
    </AppPanel>
  </div>
</template>
