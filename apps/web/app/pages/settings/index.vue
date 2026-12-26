<script setup lang="ts">
  import { KeyRound, Mail, ShieldCheck } from "@lucide/vue";
  import type { UpdateInstanceSettings } from "@neotamia/ntacorn-contracts";
  import { useAction } from "~/lib/ops/action";
  import { SETTINGS_SECTIONS } from "~/lib/ops/settings";

  // Instance settings (PATCH /instance/settings, field by field): domains, and the authentication
  // rules of M4-B (public sign-up, second factor for admins). The sign-in providers are configured
  // in the API's environment (lot U); GET /auth-config shows which ones are on.
  useHead({ title: "Settings" });

  const settings = useApiData("instance:settings", api => api.api.v1.instance.settings.get());
  const authConfig = useApiData("auth-config", api => api.api.v1["auth-config"].get());
  const canManage = useCan("manageInstance", "InstanceSettings");

  const form = reactive({ baseDomain: "", previewDomain: "", registrationEnabled: false, requireTwoFactor: false });
  watch(
    () => settings.data.value,
    value => {
      if (!value) return;
      Object.assign(form, {
        baseDomain: value.baseDomain,
        previewDomain: value.previewDomain ?? "",
        registrationEnabled: value.auth?.registrationEnabled ?? false,
        requireTwoFactor: value.auth?.requireTwoFactorForAdmins ?? false,
      });
    },
    { immediate: true }
  );

  /** Only what changed: PATCH applies the fields it is given. */
  const changes = computed<Partial<UpdateInstanceSettings>>(() => {
    const value = settings.data.value;
    if (!value) return {};
    const baseDomain = form.baseDomain.trim().toLowerCase();
    const previewDomain = form.previewDomain.trim().toLowerCase();
    const auth = {
      ...(form.registrationEnabled !== (value.auth?.registrationEnabled ?? false)
        ? { registrationEnabled: form.registrationEnabled }
        : {}),
      ...(form.requireTwoFactor !== (value.auth?.requireTwoFactorForAdmins ?? false)
        ? { requireTwoFactorForAdmins: form.requireTwoFactor }
        : {}),
    };
    return {
      ...(baseDomain && baseDomain !== value.baseDomain ? { baseDomain } : {}),
      ...(previewDomain && previewDomain !== (value.previewDomain ?? "") ? { previewDomain } : {}),
      ...(Object.keys(auth).length > 0 ? { auth } : {}),
    };
  });
  const dirty = computed(() => Object.keys(changes.value).length > 0);

  const save = useAction();
  const saved = ref(false);
  async function submit() {
    saved.value = false;
    const result = await save.run(api => api.api.v1.instance.settings.patch(changes.value as UpdateInstanceSettings));
    if (!result) return;
    saved.value = true;
    void settings.refresh();
    void authConfig.refresh();
  }
</script>

<template>
  <div class="space-y-6">
    <AppPageHeader title="Settings">
      <span v-if="settings.data.value" class="font-mono text-xs">instance {{ settings.data.value.instanceId }}</span>
    </AppPageHeader>
    <OpsSectionNav label="Settings" :links="SETTINGS_SECTIONS" />

    <AppPanel v-if="settings.failure.value">
      <AppErrorState :failure="settings.failure.value" :retrying="settings.pending.value" @retry="settings.refresh()" />
    </AppPanel>
    <AppPanel v-else-if="settings.loading.value"><AppListSkeleton :rows="3" /></AppPanel>
    <form v-else-if="settings.data.value" class="space-y-6" @submit.prevent="submit">
      <AppPanel title="Domains" description="Platform hostnames: <resource>-<environment>-<project>.<base domain>.">
        <div class="grid gap-4 px-4 py-4 sm:grid-cols-2">
          <OpsField id="settings-base-domain" label="Base domain" hint="Existing domains keep their names.">
            <UiInput id="settings-base-domain" v-model="form.baseDomain" required :disabled="!canManage" />
          </OpsField>
          <OpsField id="settings-preview-domain" label="Preview domain" optional hint="Default: the base domain.">
            <UiInput id="settings-preview-domain" v-model="form.previewDomain" :disabled="!canManage" />
          </OpsField>
        </div>
      </AppPanel>

      <AppPanel title="Authentication" description="Who may create an account, and how they sign in.">
        <div class="space-y-4 px-4 py-4">
          <label class="flex items-start gap-2.5 text-[0.8125rem] text-slate-800">
            <input
              v-model="form.registrationEnabled"
              type="checkbox"
              class="mt-0.5 size-4 accent-slate-900"
              :disabled="!canManage"
            />
            <span>
              <span class="font-medium">Public sign-up</span>
              <span class="block text-xs text-slate-600">Off: people join only through an invitation.</span>
            </span>
          </label>
          <label class="flex items-start gap-2.5 text-[0.8125rem] text-slate-800">
            <input
              v-model="form.requireTwoFactor"
              type="checkbox"
              class="mt-0.5 size-4 accent-slate-900"
              :disabled="!canManage"
            />
            <span>
              <span class="font-medium">Second factor required for owners and admins</span>
              <span class="block text-xs text-slate-600">TOTP or a passkey, before they can act.</span>
            </span>
          </label>

          <div class="border-t border-slate-100 pt-4">
            <h3 class="text-[0.8125rem] font-medium text-slate-900">Sign-in methods</h3>
            <AppListSkeleton v-if="authConfig.loading.value" :rows="1" />
            <OpsFormError v-else-if="authConfig.failure.value" :failure="authConfig.failure.value" />
            <ul
              v-else-if="authConfig.data.value"
              class="mt-2 space-y-1.5 text-[0.8125rem] text-slate-700"
              aria-label="Sign-in methods"
            >
              <li class="flex items-center gap-2">
                <Mail aria-hidden="true" class="size-4 text-slate-400" />
                Email and password: {{ authConfig.data.value.emailPassword ? "on" : "off" }}
              </li>
              <li class="flex items-center gap-2">
                <KeyRound aria-hidden="true" class="size-4 text-slate-400" />
                Passkeys: {{ authConfig.data.value.passkeys ? "on" : "off" }}
              </li>
              <li
                v-for="provider in authConfig.data.value.providers"
                :key="provider.id"
                class="flex items-center gap-2"
              >
                <ShieldCheck aria-hidden="true" class="size-4 text-slate-400" />
                {{ provider.name }} <span class="font-mono text-xs text-slate-500">{{ provider.kind }}</span>
              </li>
              <li v-if="authConfig.data.value.providers.length === 0" class="text-xs text-slate-500">
                No OAuth or OIDC provider: set them in the API's environment.
              </li>
            </ul>
          </div>
        </div>
      </AppPanel>

      <div v-if="canManage" class="space-y-3">
        <OpsFormError :failure="save.failure.value" />
        <div class="flex items-center gap-3">
          <UiButton type="submit" :disabled="!dirty || save.pending.value">Save settings</UiButton>
          <span v-if="saved && !dirty" role="status" class="text-[0.8125rem] text-emerald-700">Saved</span>
        </div>
      </div>
    </form>
  </div>
</template>
