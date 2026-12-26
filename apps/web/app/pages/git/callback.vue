<script setup lang="ts">
  import { CircleCheck, ExternalLink } from "@lucide/vue";
  import type { GitApp } from "@neotamia/ntacorn-contracts";

  // End of the manifest flow: GitHub redirects here with `code` and `state`; the API converts the
  // code into the App and its secrets, authenticated by the single-use state. Both leave the
  // address bar as soon as they are read.
  useHead({ title: "GitHub App" });

  const route = useRoute();
  const router = useRouter();
  // A refused state answers 401 without saying anything about the stored token.
  const complete = useMutation(
    (api, code: string, state: string) => api.api.v1.git.github.app.callback.get({ query: { code, state } }),
    { keepSessionOn401: true }
  );
  const app = ref<GitApp>();
  const missing = ref(false);

  onMounted(async () => {
    const code = typeof route.query.code === "string" ? route.query.code : "";
    const state = typeof route.query.state === "string" ? route.query.state : "";
    await router.replace({ query: {} });
    if (!code || !state) {
      missing.value = true;
      return;
    }
    const result = await complete.run(code, state);
    if (result) app.value = result;
  });

  const installUrl = computed(() =>
    app.value ? `${app.value.htmlUrl.replace(/\/+$/, "")}/installations/new` : undefined
  );
</script>

<template>
  <div class="space-y-6">
    <AppBreadcrumbs :items="[{ label: 'Git', to: '/git' }, { label: 'GitHub App' }]" />
    <AppPageHeader title="GitHub App" />
    <AppPanel>
      <div v-if="app" class="space-y-4 px-4 py-5" role="status">
        <p class="flex items-center gap-2 text-sm font-medium text-slate-950">
          <CircleCheck aria-hidden="true" class="size-5 text-emerald-600" />
          The App <span class="font-mono">{{ app.slug }}</span> is configured
        </p>
        <p class="text-[0.8125rem] text-slate-600">
          Install it on the accounts whose repositories NTAcorn deploys, then link resources to them.
        </p>
        <div class="flex flex-wrap gap-2">
          <UiButton v-if="installUrl" as="a" :href="installUrl" target="_blank" rel="noopener noreferrer">
            Install the App <ExternalLink />
          </UiButton>
          <UiButton as-child variant="outline"><NuxtLink to="/git">Back to Git</NuxtLink></UiButton>
        </div>
      </div>
      <div v-else-if="missing" class="px-4 py-5 text-[0.8125rem] text-slate-600">
        This page completes the App creation started from <NuxtLink to="/git" class="underline">Git</NuxtLink>; it needs
        the code GitHub sends back.
      </div>
      <div v-else-if="complete.failure.value" class="space-y-3 px-4 py-5">
        <OpsFormError :failure="complete.failure.value" />
        <UiButton as-child variant="outline"><NuxtLink to="/git">Start again</NuxtLink></UiButton>
      </div>
      <p v-else class="px-4 py-5 text-[0.8125rem] text-slate-600" role="status">Saving the App...</p>
    </AppPanel>
  </div>
</template>
