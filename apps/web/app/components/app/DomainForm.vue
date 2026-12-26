<script setup lang="ts">
  import { LoaderCircle } from "@lucide/vue";
  import type { Domain, TlsStrategy } from "@neotamia/ntacorn-contracts";
  import { hostProblem, TLS_OPTIONS } from "~/lib/forms";

  // Adds a custom domain, or edits one (TLS strategy, redirect). The host of an attached domain is
  // fixed; a platform hostname only changes its TLS and redirect.
  const props = defineProps<{ resourceId: string; domain?: Domain | undefined; others: readonly Domain[] }>();
  const emit = defineEmits<{ saved: [domain: Domain] }>();
  const open = defineModel<boolean>("open", { default: false });

  const host = ref("");
  const tls = ref<string>("");
  const primary = ref(false);
  const redirectTo = ref("");
  const redirectPermanent = ref(true);
  const tried = ref(false);

  watch(open, isOpen => {
    if (!isOpen) return;
    host.value = props.domain?.host ?? "";
    tls.value = props.domain?.tls ?? "";
    primary.value = props.domain?.primary ?? false;
    redirectTo.value = props.domain?.redirectTo ?? "";
    redirectPermanent.value = props.domain?.redirectPermanent ?? true;
    tried.value = false;
    save.reset();
  });

  const hostError = computed(() => (props.domain ? undefined : hostProblem(host.value.trim().toLowerCase())));
  const targets = computed(() => props.others.filter(other => other.id !== props.domain?.id && !other.redirectTo));

  const save = useMutation(api => {
    // The select only offers TLS_STRATEGIES, or "" for inherited.
    const strategy = (tls.value || undefined) as TlsStrategy | undefined;
    if (props.domain) {
      return api.api.v1.domains({ domainId: props.domain.id }).patch({
        tls: strategy ?? null,
        redirectTo: redirectTo.value || null,
        redirectPermanent: redirectPermanent.value,
      });
    }
    return api.api.v1.resources({ resourceId: props.resourceId }).domains.post({
      host: host.value.trim().toLowerCase(),
      ...(strategy ? { tls: strategy } : {}),
      ...(primary.value && !redirectTo.value ? { primary: true } : {}),
      ...(redirectTo.value ? { redirectTo: redirectTo.value, redirectPermanent: redirectPermanent.value } : {}),
    });
  });

  async function submit() {
    tried.value = true;
    if (hostError.value) return;
    const domain = await save.run();
    if (!domain) return;
    open.value = false;
    emit("saved", domain);
  }
</script>

<template>
  <UiDialog v-model:open="open">
    <UiDialogContent>
      <UiDialogHeader>
        <UiDialogTitle>{{ domain ? `Edit ${domain.host}` : "Add a domain" }}</UiDialogTitle>
        <UiDialogDescription>
          {{
            domain
              ? "The next routing update applies the change; no deployment is needed."
              : "Point the hostname's DNS at this server first, so that the certificate can be issued."
          }}
        </UiDialogDescription>
      </UiDialogHeader>
      <form class="space-y-4" novalidate @submit.prevent="submit">
        <div v-if="!domain" class="space-y-1.5">
          <UiLabel for="domain-host">Hostname</UiLabel>
          <UiInput
            id="domain-host"
            v-model="host"
            autocomplete="off"
            spellcheck="false"
            placeholder="shop.example.com"
            class="h-10 font-mono text-sm"
            :aria-invalid="tried && hostError ? 'true' : undefined"
            aria-describedby="domain-host-hint"
          />
          <p id="domain-host-hint" :class="['text-xs', tried && hostError ? 'text-red-700' : 'text-slate-500']">
            {{ tried && hostError ? hostError : "Without the scheme or a path." }}
          </p>
        </div>
        <div class="space-y-1.5">
          <UiLabel for="domain-tls">TLS strategy</UiLabel>
          <UiNativeSelect id="domain-tls" v-model="tls">
            <option value="">Inherited from the environment</option>
            <option v-for="option in TLS_OPTIONS" :key="option.value" :value="option.value">{{ option.label }}</option>
          </UiNativeSelect>
        </div>
        <div class="space-y-1.5">
          <UiLabel for="domain-redirect">Redirect</UiLabel>
          <UiNativeSelect id="domain-redirect" v-model="redirectTo">
            <option value="">Serve the resource</option>
            <option v-for="target in targets" :key="target.id" :value="target.host">
              Redirect to {{ target.host }}
            </option>
          </UiNativeSelect>
        </div>
        <div v-if="redirectTo" class="flex items-center gap-2">
          <UiCheckbox id="domain-permanent" v-model="redirectPermanent" />
          <UiLabel for="domain-permanent" class="font-normal text-slate-700"
            >Permanent redirect (308), cached by browsers</UiLabel
          >
        </div>
        <div v-if="!domain && !redirectTo" class="flex items-center gap-2">
          <UiCheckbox id="domain-primary" v-model="primary" />
          <UiLabel for="domain-primary" class="font-normal text-slate-700">Primary domain of the resource</UiLabel>
        </div>
        <AppProblem v-if="save.failure.value" :failure="save.failure.value" />
        <UiDialogFooter>
          <UiButton type="button" variant="outline" @click="open = false">Cancel</UiButton>
          <UiButton type="submit" :disabled="save.pending.value">
            <LoaderCircle v-if="save.pending.value" class="animate-spin" />
            {{ domain ? "Save" : "Add the domain" }}
          </UiButton>
        </UiDialogFooter>
      </form>
    </UiDialogContent>
  </UiDialog>
</template>
