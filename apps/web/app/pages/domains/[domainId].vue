<script setup lang="ts">
  import { BarChart3 } from "@lucide/vue";
  import { errorRate, formatBytes, formatMs, statsByHour, statsTotals } from "~/lib/stats";

  // Statistics of one domain (lot AB, M5-G): hourly aggregates of the edge's access log, per hour
  // over the chosen window, every server together.
  const route = useRoute();
  const domainId = computed(() => String(route.params.domainId));

  const WINDOWS = [
    { hours: 24, label: "24 hours" },
    { hours: 168, label: "7 days" },
    { hours: 720, label: "30 days" },
  ] as const;
  const windowHours = ref<number>(24);

  // The API has no GET /domains/:id: the domain comes from its resource's list (`?resource=`).
  const resourceId = computed(() => (typeof route.query.resource === "string" ? route.query.resource : undefined));
  const domains = useApiData(
    () => `resource:${resourceId.value ?? "none"}:domains`,
    async api =>
      resourceId.value
        ? api.api.v1.resources({ resourceId: resourceId.value }).domains.get()
        : { data: { items: [] }, error: null }
  );
  const domain = computed(() => domains.data.value?.items.find(item => item.id === domainId.value));
  const stats = useApiData(
    () => `domain:${domainId.value}:stats:${windowHours.value}`,
    api =>
      api.api.v1.domains({ domainId: domainId.value }).stats.get({
        query: { since: new Date(Date.now() - windowHours.value * 3_600_000).toISOString() },
      })
  );
  usePolling(() => true, stats.refresh, 60_000);

  const resource = useApiData(
    () => `resource:${resourceId.value ?? "none"}`,
    async api =>
      resourceId.value ? api.api.v1.resources({ resourceId: resourceId.value }).get() : { data: null, error: null }
  );
  const trail = useResourceTrail(() => resource.data.value?.environmentId);

  const hours = computed(() => statsByHour(stats.data.value?.items ?? []));
  const totals = computed(() => statsTotals(hours.value));
  const peak = computed(() => Math.max(1, ...hours.value.map(hour => hour.requests)));
  const clock = new Intl.DateTimeFormat("en-GB", {
    day: "2-digit",
    month: "short",
    hour: "2-digit",
    minute: "2-digit",
  });

  const title = computed(() => domain.value?.host ?? "Domain");
  useHead({ title: () => `Statistics of ${title.value}` });
  const breadcrumbs = computed(() => [
    ...trail.value,
    ...(resource.data.value ? [{ label: resource.data.value.name, to: `/resources/${resource.data.value.id}` }] : []),
    { label: title.value },
  ]);
</script>

<template>
  <div class="space-y-6">
    <AppBreadcrumbs :items="breadcrumbs" />

    <AppPageHeader :title="title">
      <span class="text-xs">Traffic seen by the edge, per hour</span>
      <template #actions>
        <AppRefreshButton :pending="stats.pending.value" @refresh="stats.refresh()" />
        <div
          role="radiogroup"
          aria-label="Window"
          class="inline-flex rounded-md border border-slate-200 bg-white p-0.5"
        >
          <button
            v-for="option in WINDOWS"
            :key="option.hours"
            type="button"
            role="radio"
            :aria-checked="windowHours === option.hours"
            class="rounded px-2.5 py-1 text-xs font-medium focus-visible:outline-2 focus-visible:outline-slate-900"
            :class="windowHours === option.hours ? 'bg-slate-900 text-white' : 'text-slate-600 hover:text-slate-900'"
            @click="windowHours = option.hours"
          >
            {{ option.label }}
          </button>
        </div>
      </template>
    </AppPageHeader>

    <AppPanel v-if="stats.failure.value">
      <AppErrorState :failure="stats.failure.value" :retrying="stats.pending.value" @retry="stats.refresh()" />
    </AppPanel>
    <AppListSkeleton v-else-if="stats.loading.value" :rows="3" />
    <template v-else>
      <dl
        class="grid grid-cols-2 gap-x-6 gap-y-3.5 rounded-lg border border-slate-200 bg-white px-4 py-4 md:grid-cols-5"
        aria-label="Totals"
      >
        <div>
          <dt class="text-xs text-slate-500">Requests</dt>
          <dd class="mt-0.5 font-mono text-[0.8125rem] text-slate-900 tabular-nums">
            {{ totals.requests.toLocaleString("en-GB") }}
          </dd>
        </div>
        <div>
          <dt class="text-xs text-slate-500">Errors (4xx, 5xx)</dt>
          <dd class="mt-0.5 font-mono text-[0.8125rem] text-slate-900 tabular-nums">{{ errorRate(totals) }}</dd>
        </div>
        <div>
          <dt class="text-xs text-slate-500">Server errors (5xx)</dt>
          <dd class="mt-0.5 font-mono text-[0.8125rem] text-slate-900 tabular-nums">
            {{ totals.status5xx.toLocaleString("en-GB") }}
          </dd>
        </div>
        <div>
          <dt class="text-xs text-slate-500">Sent</dt>
          <dd class="mt-0.5 font-mono text-[0.8125rem] text-slate-900 tabular-nums">
            {{ formatBytes(totals.bytesOut) }}
          </dd>
        </div>
        <div>
          <dt class="text-xs text-slate-500">Highest hourly p95</dt>
          <dd class="mt-0.5 font-mono text-[0.8125rem] text-slate-900 tabular-nums">{{ formatMs(totals.p95Ms) }}</dd>
        </div>
      </dl>

      <AppPanel title="Per hour">
        <AppEmptyState v-if="hours.length === 0" :icon="BarChart3" title="No traffic yet">
          The edge has not routed a request to this domain in this window, or its statistics are not collected yet
          (every minute).
        </AppEmptyState>
        <table v-else class="w-full text-left text-[0.8125rem]">
          <thead class="border-b border-slate-100 text-xs text-slate-500">
            <tr>
              <th scope="col" class="px-4 py-2 font-medium">Hour</th>
              <th scope="col" class="w-2/5 px-4 py-2 font-medium">Requests</th>
              <th scope="col" class="px-4 py-2 text-right font-medium">2xx</th>
              <th scope="col" class="px-4 py-2 text-right font-medium">3xx</th>
              <th scope="col" class="px-4 py-2 text-right font-medium">4xx</th>
              <th scope="col" class="px-4 py-2 text-right font-medium">5xx</th>
              <th scope="col" class="px-4 py-2 text-right font-medium">Sent</th>
              <th scope="col" class="px-4 py-2 text-right font-medium">p95</th>
            </tr>
          </thead>
          <tbody class="divide-y divide-slate-100 font-mono tabular-nums">
            <tr v-for="hour in hours.toReversed()" :key="hour.hour.getTime()">
              <td class="px-4 py-2 font-sans whitespace-nowrap text-slate-600">{{ clock.format(hour.hour) }}</td>
              <td class="px-4 py-2">
                <div class="flex items-center gap-2">
                  <span
                    aria-hidden="true"
                    class="h-2 rounded-sm bg-slate-800"
                    :style="{ width: `${Math.max(2, (hour.requests / peak) * 100)}%` }"
                  />
                  <span class="text-slate-900">{{ hour.requests.toLocaleString("en-GB") }}</span>
                </div>
              </td>
              <td class="px-4 py-2 text-right text-slate-700">{{ hour.status2xx }}</td>
              <td class="px-4 py-2 text-right text-slate-700">{{ hour.status3xx }}</td>
              <td class="px-4 py-2 text-right" :class="hour.status4xx > 0 ? 'text-amber-700' : 'text-slate-700'">
                {{ hour.status4xx }}
              </td>
              <td class="px-4 py-2 text-right" :class="hour.status5xx > 0 ? 'text-red-700' : 'text-slate-700'">
                {{ hour.status5xx }}
              </td>
              <td class="px-4 py-2 text-right text-slate-700">{{ formatBytes(hour.bytesOut) }}</td>
              <td class="px-4 py-2 text-right text-slate-700">{{ formatMs(hour.p95Ms) }}</td>
            </tr>
          </tbody>
        </table>
      </AppPanel>
    </template>
  </div>
</template>
