<script setup lang="ts">
  import { Globe, ExternalLink } from "@lucide/vue";

  const props = defineProps<{ resourceId: string; exposed: boolean }>();

  const { data, failure, loading, pending, refresh } = useApiData(
    () => `resource:${props.resourceId}:domains`,
    api => api.api.v1.resources({ resourceId: props.resourceId }).domains.get()
  );
  // Primary first, then platform hostnames, then custom domains by name.
  const domains = computed(() =>
    (data.value?.items ?? []).toSorted(
      (a, b) =>
        Number(b.primary) - Number(a.primary) ||
        Number(b.origin === "platform") - Number(a.origin === "platform") ||
        a.host.localeCompare(b.host)
    )
  );
</script>

<template>
  <AppListSkeleton v-if="loading" :rows="2" />
  <AppErrorState v-else-if="failure" :failure="failure" :retrying="pending" @retry="refresh()" />
  <AppEmptyState
    v-else-if="domains.length === 0"
    :icon="Globe"
    :title="exposed ? 'No domains yet' : 'Not exposed'"
    :command="exposed ? 'acorn domain add <resource> <host>' : undefined"
  >
    <template v-if="exposed"
      >The platform hostname is attached on the first deployment; custom domains are added with the CLI.</template
    >
    <template v-else>Only a resource with an HTTP port gets domains and a route through Caddy.</template>
  </AppEmptyState>
  <div v-else>
    <div
      class="hidden grid-cols-[minmax(0,1fr)_9rem_12rem] gap-x-6 border-b border-slate-100 px-4 py-2 text-xs font-medium text-slate-500 md:grid"
    >
      <span>Host</span><span>TLS strategy</span><span>Certificate</span>
    </div>
    <ul class="divide-y divide-slate-100">
      <li
        v-for="domain in domains"
        :key="domain.id"
        class="grid gap-x-6 gap-y-1.5 px-4 py-3 md:grid-cols-[minmax(0,1fr)_9rem_12rem] md:items-center"
      >
        <div class="min-w-0">
          <div class="flex flex-wrap items-center gap-x-2 gap-y-1">
            <a
              :href="`https://${domain.host}`"
              target="_blank"
              rel="noopener noreferrer"
              class="inline-flex min-w-0 items-center gap-1 rounded-sm font-mono text-[0.8125rem] font-medium break-all text-slate-950 hover:underline underline-offset-4 focus-visible:outline-2 focus-visible:outline-slate-900"
            >
              {{ domain.host }}
              <ExternalLink aria-hidden="true" class="size-3.5 shrink-0 text-slate-400" />
              <span class="sr-only">(opens in a new tab)</span>
            </a>
            <span
              v-if="domain.primary"
              class="rounded bg-slate-900 px-1.5 text-[0.6875rem] leading-5 font-medium text-white"
              >primary</span
            >
            <span class="rounded border border-slate-200 px-1.5 text-[0.6875rem] leading-5 text-slate-600">{{
              domain.origin
            }}</span>
          </div>
          <p v-if="domain.redirectTo" class="mt-0.5 font-mono text-xs text-slate-500">
            redirects {{ domain.redirectPermanent ? "permanently" : "temporarily" }} to {{ domain.redirectTo }}
          </p>
          <p v-if="domain.certificate.error" class="mt-0.5 text-xs text-red-700">{{ domain.certificate.error }}</p>
        </div>
        <span class="font-mono text-xs text-slate-600">
          <span class="text-slate-500 md:hidden">TLS </span>{{ domain.tls ?? "inherited" }}
        </span>
        <div class="flex flex-wrap items-center gap-x-2 gap-y-1">
          <AppStatusBadge kind="certificate" :status="domain.certificate.status" />
          <span v-if="domain.certificate.notAfter" class="text-xs text-slate-500">
            expires <AppTime :value="domain.certificate.notAfter" />
          </span>
        </div>
      </li>
    </ul>
  </div>
</template>
