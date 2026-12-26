<script setup lang="ts">
  import { GitPullRequest } from "@lucide/vue";
  import { unwrap } from "@neotamia/ntacorn-api-client";
  import { describeTtl } from "~/lib/git";

  // Pull request previews of every project (NTA-15, M3-F): the policy at a glance and how many
  // previews run or wait, each project leading to its own page.
  useHead({ title: "Previews" });

  const rows = useApiData("previews:projects", async api => {
    const { items: projects } = await unwrap(api.api.v1.projects.get());
    const items = await Promise.all(
      projects.map(async project => {
        const [policy, previews] = await Promise.all([
          unwrap(api.api.v1.projects({ projectId: project.id })["preview-policy"].get()),
          unwrap(api.api.v1.projects({ projectId: project.id }).previews.get()),
        ]);
        return {
          project,
          policy,
          active: previews.items.filter(preview => preview.state === "active").length,
          waiting: previews.items.filter(preview => preview.state !== "active").length,
          approvals: previews.items.filter(preview => preview.state === "awaiting_approval").length,
        };
      })
    );
    return { data: { items: items.toSorted((a, b) => a.project.name.localeCompare(b.project.name)) }, error: null };
  });
  const items = computed(() => rows.data.value?.items ?? []);
</script>

<template>
  <div class="space-y-6">
    <AppPageHeader title="Previews">
      <span>One environment per pull request, removed when idle</span>
      <template #actions><AppRefreshButton :pending="rows.pending.value" @refresh="rows.refresh()" /></template>
    </AppPageHeader>

    <AppPanel>
      <AppListSkeleton v-if="rows.loading.value" :rows="3" />
      <AppErrorState
        v-else-if="rows.failure.value"
        :failure="rows.failure.value"
        :retrying="rows.pending.value"
        @retry="rows.refresh()"
      />
      <AppEmptyState v-else-if="items.length === 0" :icon="GitPullRequest" title="No projects yet" />
      <ul v-else class="divide-y divide-slate-100" aria-label="Projects">
        <li v-for="item in items" :key="item.project.id">
          <NuxtLink
            :to="`/previews/${item.project.id}`"
            class="group grid gap-x-6 gap-y-1.5 px-4 py-3.5 transition-colors duration-150 hover:bg-slate-50 focus-visible:bg-slate-50 focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-slate-900 sm:grid-cols-[minmax(0,1fr)_auto] sm:items-center"
          >
            <div class="min-w-0">
              <span class="font-medium text-slate-950 group-hover:underline underline-offset-4">{{
                item.project.name
              }}</span>
              <p class="text-xs text-slate-600">
                <template v-if="item.policy.enabled">
                  Enabled, removed after {{ describeTtl(item.policy.ttl) }} idle, at most
                  {{ item.policy.maxConcurrent }}
                </template>
                <template v-else>Disabled</template>
              </p>
            </div>
            <span class="flex flex-wrap items-center gap-2 text-xs text-slate-600">
              <span class="tabular-nums">{{ item.active }} active</span>
              <span v-if="item.waiting" class="tabular-nums">{{ item.waiting }} waiting</span>
              <span
                v-if="item.approvals"
                class="inline-flex h-6 items-center rounded-full bg-amber-50 px-2 font-medium text-amber-900 ring-1 ring-amber-600/25 ring-inset"
                >{{ item.approvals }} to approve</span
              >
            </span>
          </NuxtLink>
        </li>
      </ul>
    </AppPanel>
  </div>
</template>
