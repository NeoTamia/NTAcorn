<script setup lang="ts">
  import { BarChart3, ExternalLink, Globe, KeyRound, MoreHorizontal, Pencil, Plus, Star, Trash2 } from "@lucide/vue";
  import type { AuthzTarget, Domain } from "@neotamia/ntacorn-contracts";
  import { DropdownMenuRoot, DropdownMenuTrigger } from "reka-ui";
  import { TLS_STRATEGY_LABELS } from "~/lib/forms";

  const props = defineProps<{ resourceId: string; exposed: boolean; subject: AuthzTarget }>();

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
  const canManage = useCan("manage", () => props.subject);
  const { notify } = useToasts();

  const formOpen = ref(false);
  const editing = ref<Domain>();
  function openForm(domain?: Domain) {
    editing.value = domain;
    formOpen.value = true;
  }
  async function onSaved(domain: Domain) {
    await refresh();
    void refreshNuxtData(`resource:${props.resourceId}:effective-config`);
    notify({ tone: "success", title: editing.value ? `${domain.host} updated` : `${domain.host} added` });
  }

  const makePrimary = useMutation((api, domain: Domain) =>
    api.api.v1.domains({ domainId: domain.id }).patch({ primary: true })
  );
  async function setPrimary(domain: Domain) {
    if (await makePrimary.run(domain)) {
      await refresh();
      notify({ tone: "success", title: `${domain.host} is the primary domain` });
    } else if (makePrimary.failure.value) {
      notify({ tone: "danger", title: makePrimary.failure.value.title, description: makePrimary.failure.value.detail });
    }
  }

  // M5-L: the manual certificate of a domain, uploaded, replaced or removed in its own dialog.
  const certificateOpen = ref(false);
  const certificateOf = ref<Domain>();
  function openCertificate(domain: Domain) {
    certificateOf.value = domain;
    certificateOpen.value = true;
  }
  async function onCertificateChanged() {
    await refresh();
    void refreshNuxtData(`resource:${props.resourceId}:effective-config`);
    certificateOf.value = domains.value.find(domain => domain.id === certificateOf.value?.id) ?? certificateOf.value;
  }

  const removing = ref<Domain>();
  const removeOpen = ref(false);
  const remove = useMutation((api, domain: Domain) => api.api.v1.domains({ domainId: domain.id }).delete());
  function askRemove(domain: Domain) {
    removing.value = domain;
    remove.reset();
    removeOpen.value = true;
  }
  async function confirmRemove() {
    const domain = removing.value;
    if (!domain || !(await remove.run(domain))) return;
    removeOpen.value = false;
    await refresh();
    notify({ tone: "info", title: `${domain.host} removed` });
  }
</script>

<template>
  <div>
    <AppListSkeleton v-if="loading" :rows="2" />
    <AppErrorState v-else-if="failure" :failure="failure" :retrying="pending" @retry="refresh()" />
    <AppEmptyState v-else-if="domains.length === 0" :icon="Globe" :title="exposed ? 'No domains yet' : 'Not exposed'">
      <template v-if="exposed"
        >The platform hostname is attached on the first deployment; add your own domains here.</template
      >
      <template v-else>Only a resource with an HTTP port gets domains and a route through Caddy.</template>
    </AppEmptyState>
    <div v-else>
      <div
        class="hidden grid-cols-[minmax(0,1fr)_10rem_13rem_2rem] gap-x-6 border-b border-slate-100 px-4 py-2 text-xs font-medium text-slate-500 md:grid"
      >
        <span>Host</span><span>TLS strategy</span><span>Certificate</span><span class="sr-only">Actions</span>
      </div>
      <ul class="divide-y divide-slate-100" aria-label="Domains">
        <li
          v-for="domain in domains"
          :key="domain.id"
          class="grid grid-cols-[minmax(0,1fr)_2rem] gap-x-6 gap-y-1.5 px-4 py-3 md:grid-cols-[minmax(0,1fr)_10rem_13rem_2rem] md:items-center"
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
              <UiBadge v-if="domain.primary" variant="solid">primary</UiBadge>
              <UiBadge variant="outline">{{ domain.origin }}</UiBadge>
              <NuxtLink
                :to="`/domains/${domain.id}?resource=${resourceId}`"
                class="inline-flex items-center gap-1 rounded-sm text-xs text-slate-500 hover:text-slate-900 focus-visible:outline-2 focus-visible:outline-slate-900"
                ><BarChart3 aria-hidden="true" class="size-3.5" /> Statistics</NuxtLink
              >
            </div>
            <p v-if="domain.redirectTo" class="mt-0.5 font-mono text-xs text-slate-500">
              redirects {{ domain.redirectPermanent ? "permanently" : "temporarily" }} to {{ domain.redirectTo }}
            </p>
            <p v-if="domain.certificate.error" class="mt-0.5 text-xs text-red-700">{{ domain.certificate.error }}</p>
            <p v-if="domain.tls === 'manual' && !domain.manualCertificateId" class="mt-0.5 text-xs text-amber-800">
              Manual TLS without an uploaded certificate: the next deployment is refused until one is uploaded.
            </p>
          </div>
          <div v-if="canManage" class="row-span-3 justify-self-end md:order-last md:row-span-1">
            <DropdownMenuRoot>
              <DropdownMenuTrigger as-child>
                <UiButton variant="ghost" size="icon" :aria-label="`Actions for ${domain.host}`"
                  ><MoreHorizontal
                /></UiButton>
              </DropdownMenuTrigger>
              <UiDropdownMenuContent>
                <UiDropdownMenuItem v-if="!domain.primary && !domain.redirectTo" @select="setPrimary(domain)"
                  ><Star /> Make primary</UiDropdownMenuItem
                >
                <UiDropdownMenuItem @select="openForm(domain)"><Pencil /> Edit TLS and redirect</UiDropdownMenuItem>
                <UiDropdownMenuItem @select="openCertificate(domain)"
                  ><KeyRound /> Manual certificate</UiDropdownMenuItem
                >
                <UiDropdownMenuItem v-if="domain.origin === 'custom'" class="text-red-700" @select="askRemove(domain)"
                  ><Trash2 /> Remove</UiDropdownMenuItem
                >
              </UiDropdownMenuContent>
            </DropdownMenuRoot>
          </div>
          <span
            class="font-mono text-xs text-slate-600"
            :title="domain.tls ? TLS_STRATEGY_LABELS[domain.tls] : undefined"
          >
            <span class="font-sans text-slate-500 md:hidden">TLS </span>{{ domain.tls ?? "inherited" }}
          </span>
          <div class="min-w-0">
            <div class="flex flex-wrap items-center gap-x-2 gap-y-1">
              <AppStatusBadge kind="certificate" :status="domain.certificate.status" />
              <AppExpiry v-if="domain.certificate.notAfter" :value="domain.certificate.notAfter" class="text-xs" />
            </div>
            <p
              v-if="domain.certificate.issuer"
              class="mt-0.5 truncate text-xs text-slate-500"
              :title="domain.certificate.issuer"
            >
              by {{ domain.certificate.issuer }}
            </p>
          </div>
        </li>
      </ul>
    </div>
    <div v-if="canManage && exposed" class="border-t border-slate-100 px-4 py-3">
      <UiButton variant="outline" size="sm" @click="openForm()"><Plus /> Add a domain</UiButton>
    </div>
    <AppDomainForm
      v-model:open="formOpen"
      :resource-id="resourceId"
      :domain="editing"
      :others="domains"
      @saved="onSaved"
    />
    <AppDomainCertificate v-model:open="certificateOpen" :domain="certificateOf" @changed="onCertificateChanged" />
    <AppConfirm
      v-model:open="removeOpen"
      :title="`Remove ${removing?.host ?? 'this domain'}?`"
      description="The edge stops routing this hostname to the resource. Its certificate is no longer renewed."
      action="Remove"
      destructive
      :pending="remove.pending.value"
      :failure="remove.failure.value"
      @confirm="confirmRemove"
    />
  </div>
</template>
