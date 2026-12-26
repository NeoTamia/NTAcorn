<script setup lang="ts">
  import { Copy, Fingerprint, KeyRound, LoaderCircle, ShieldCheck, Trash2 } from "@lucide/vue";
  import type { ApiFailure } from "~/lib/api-error";
  import {
    deletePasskey,
    disableTwoFactor,
    enableTwoFactor,
    listPasskeys,
    passkeysSupported,
    regenerateBackupCodes,
    registerPasskey,
    verifyTotp,
    type Passkey,
  } from "~/lib/auth-client";

  // The signed-in user's second factors (M4-B): TOTP with its backup codes, and passkeys.
  useHead({ title: "Sign-in and security" });

  const session = useSession();
  const route = useRoute();
  onMounted(() => void session.ensure());
  /** The instance requires a second factor for owners and admins, and this one has none yet. */
  const required = computed(() => route.query.required === "1" || session.state.value.status === "two-factor-required");
  const user = computed(() => session.current.value?.user);
  const notify = useToasts().notify;

  /** The shared secret of an otpauth:// URI, for authenticator apps without a camera. */
  function totpSecret(uri: string): string | undefined {
    try {
      return new URL(uri).searchParams.get("secret") ?? undefined;
    } catch {
      return undefined;
    }
  }

  // TOTP enrolment: the password unlocks the secret, then one valid code confirms the app has it.
  const password = ref("");
  const enrolment = ref<{ totpURI: string; backupCodes: string[] }>();
  const backupCodes = ref<string[]>();
  const confirmCode = ref("");
  const totpBusy = ref<"enable" | "confirm" | "disable" | "codes" | null>(null);
  const totpFailure = ref<ApiFailure>();

  async function startEnable() {
    totpBusy.value = "enable";
    totpFailure.value = undefined;
    const result = await enableTwoFactor(password.value);
    totpBusy.value = null;
    if (!result.ok) {
      totpFailure.value = result.failure;
      return;
    }
    enrolment.value = result.data;
    password.value = "";
  }

  async function confirmEnable() {
    totpBusy.value = "confirm";
    totpFailure.value = undefined;
    const result = await verifyTotp({ code: confirmCode.value.replace(/\s+/g, ""), trustDevice: false });
    totpBusy.value = null;
    if (!result.ok) {
      totpFailure.value = { ...result.failure, title: "This code is not valid. Try the current one." };
      return;
    }
    backupCodes.value = enrolment.value?.backupCodes;
    enrolment.value = undefined;
    confirmCode.value = "";
    const state = await session.refresh();
    notify({ tone: "success", title: "Two-factor authentication is on" });
    if (required.value && state.status === "signed-in") await navigateTo({ query: {} });
  }

  async function disable() {
    totpBusy.value = "disable";
    totpFailure.value = undefined;
    const result = await disableTwoFactor(password.value);
    totpBusy.value = null;
    if (!result.ok) {
      totpFailure.value = result.failure;
      return;
    }
    password.value = "";
    backupCodes.value = undefined;
    await session.refresh();
    notify({ tone: "info", title: "Two-factor authentication is off" });
  }

  async function newCodes() {
    totpBusy.value = "codes";
    totpFailure.value = undefined;
    const result = await regenerateBackupCodes(password.value);
    totpBusy.value = null;
    if (!result.ok) {
      totpFailure.value = result.failure;
      return;
    }
    password.value = "";
    backupCodes.value = result.data.backupCodes;
  }

  async function copyCodes() {
    if (!backupCodes.value) return;
    await navigator.clipboard?.writeText(backupCodes.value.join("\n"));
    notify({ tone: "success", title: "Backup codes copied" });
  }

  // Passkeys.
  const supported = ref(false);
  const passkeys = ref<Passkey[]>([]);
  const passkeyFailure = ref<ApiFailure>();
  const passkeyName = ref("");
  const passkeyBusy = ref<string | null>(null);
  async function loadPasskeys() {
    const result = await listPasskeys();
    if (result.ok) passkeys.value = result.data ?? [];
    else passkeyFailure.value = result.failure;
  }
  onMounted(() => {
    supported.value = passkeysSupported();
    void loadPasskeys();
  });

  async function addPasskey() {
    passkeyBusy.value = "add";
    passkeyFailure.value = undefined;
    const result = await registerPasskey(passkeyName.value.trim() || "Passkey");
    passkeyBusy.value = null;
    if (!result.ok) {
      passkeyFailure.value = result.failure;
      return;
    }
    passkeyName.value = "";
    await loadPasskeys();
    notify({ tone: "success", title: "Passkey added" });
    if (required.value && (await session.refresh()).status === "signed-in") await navigateTo({ query: {} });
  }

  async function removePasskey(id: string) {
    passkeyBusy.value = id;
    const result = await deletePasskey(id);
    passkeyBusy.value = null;
    if (!result.ok) passkeyFailure.value = result.failure;
    else await loadPasskeys();
  }
</script>

<template>
  <div class="space-y-6">
    <AppPageHeader title="Sign-in and security">
      <span v-if="user">{{ user.email }}</span>
    </AppPageHeader>

    <UiAlert v-if="required" tone="warning" title="Set up a second factor to continue">
      This instance requires owners and administrators to sign in with a second factor. Set up an authenticator app or
      add a passkey; the rest of NTAcorn opens once it is done.
    </UiAlert>

    <UiAlert v-if="session.state.value.status === 'signed-in' && !user" tone="info">
      You are signed in with the administrator token: it has no second factor. Sign in with an account to manage these.
    </UiAlert>

    <template v-else>
      <AppPanel
        title="Two-factor authentication"
        description="A code from an authenticator app at each sign-in, with backup codes for when the phone is away."
      >
        <div class="space-y-4 px-4 py-4">
          <p class="flex items-center gap-2 text-sm">
            <ShieldCheck aria-hidden="true" class="size-4 text-slate-500" />
            <span v-if="user?.twoFactorEnabled" class="font-medium text-slate-950">On</span>
            <span v-else class="text-slate-700">Off</span>
          </p>

          <div v-if="enrolment" class="space-y-4">
            <ol class="list-inside list-decimal space-y-2 text-sm leading-6 text-slate-700">
              <li>
                Add NTAcorn to your authenticator app: open
                <a :href="enrolment.totpURI" class="font-medium text-slate-950 underline underline-offset-4"
                  >the setup link</a
                >
                on this device, or type the key below.
              </li>
              <li>Enter the 6-digit code the app shows to finish.</li>
            </ol>
            <p
              v-if="totpSecret(enrolment.totpURI)"
              class="rounded-md border border-slate-200 bg-slate-50 px-3 py-2 font-mono text-sm break-all text-slate-900 select-all"
            >
              {{ totpSecret(enrolment.totpURI) }}
            </p>
            <form class="flex flex-col gap-2 sm:flex-row sm:items-end" @submit.prevent="confirmEnable">
              <div class="flex-1 space-y-1.5">
                <UiLabel for="confirm-code">Code from the app</UiLabel>
                <UiInput
                  id="confirm-code"
                  v-model="confirmCode"
                  inputmode="numeric"
                  autocomplete="one-time-code"
                  maxlength="7"
                  class="h-10 font-mono tracking-widest"
                />
              </div>
              <UiButton type="submit" :disabled="totpBusy !== null || !confirmCode">
                <LoaderCircle v-if="totpBusy === 'confirm'" class="animate-spin" />
                Turn on
              </UiButton>
            </form>
          </div>

          <form
            v-else
            class="flex flex-col gap-2 sm:flex-row sm:items-end"
            @submit.prevent="user?.twoFactorEnabled ? disable() : startEnable()"
          >
            <div class="flex-1 space-y-1.5">
              <UiLabel for="current-password">Your password</UiLabel>
              <UiInput
                id="current-password"
                v-model="password"
                type="password"
                autocomplete="current-password"
                class="h-10 text-sm"
              />
            </div>
            <template v-if="user?.twoFactorEnabled">
              <UiButton type="button" variant="outline" :disabled="totpBusy !== null || !password" @click="newCodes">
                <LoaderCircle v-if="totpBusy === 'codes'" class="animate-spin" />
                New backup codes
              </UiButton>
              <UiButton type="submit" variant="destructive" :disabled="totpBusy !== null || !password">
                <LoaderCircle v-if="totpBusy === 'disable'" class="animate-spin" />
                Turn off
              </UiButton>
            </template>
            <UiButton v-else type="submit" :disabled="totpBusy !== null || !password">
              <LoaderCircle v-if="totpBusy === 'enable'" class="animate-spin" />
              <KeyRound v-else />
              Set up
            </UiButton>
          </form>

          <AppProblem v-if="totpFailure" :failure="totpFailure" />

          <div v-if="backupCodes?.length" class="space-y-3 rounded-lg border border-amber-200 bg-amber-50 px-4 py-3">
            <p class="text-sm font-medium text-amber-950">Save these backup codes now: they are shown once.</p>
            <ul
              class="grid grid-cols-2 gap-x-6 gap-y-1 font-mono text-sm text-amber-950 sm:grid-cols-3"
              aria-label="Backup codes"
            >
              <li v-for="item in backupCodes" :key="item">{{ item }}</li>
            </ul>
            <UiButton size="sm" variant="outline" @click="copyCodes"><Copy /> Copy</UiButton>
          </div>
        </div>
      </AppPanel>

      <AppPanel
        title="Passkeys"
        description="Sign in with the device's lock screen or a security key, without a password."
      >
        <div class="space-y-4 px-4 py-4">
          <ul
            v-if="passkeys.length"
            class="divide-y divide-slate-100 rounded-lg border border-slate-200"
            aria-label="Passkeys"
          >
            <li
              v-for="item in passkeys"
              :key="item.id"
              class="flex items-center justify-between gap-3 px-3 py-2.5 text-sm"
            >
              <span class="flex min-w-0 items-center gap-2">
                <Fingerprint aria-hidden="true" class="size-4 shrink-0 text-slate-500" />
                <span class="truncate text-slate-900">{{ item.name || "Passkey" }}</span>
                <span v-if="item.deviceType" class="text-xs text-slate-500">{{ item.deviceType }}</span>
              </span>
              <UiButton
                variant="danger"
                size="sm"
                :disabled="passkeyBusy !== null"
                :aria-label="`Remove the passkey ${item.name || ''}`"
                @click="removePasskey(item.id)"
              >
                <Trash2 />
                Remove
              </UiButton>
            </li>
          </ul>
          <p v-else class="text-sm text-slate-600">No passkey yet.</p>
          <form v-if="supported" class="flex flex-col gap-2 sm:flex-row sm:items-end" @submit.prevent="addPasskey">
            <div class="flex-1 space-y-1.5">
              <UiLabel for="passkey-name">Name</UiLabel>
              <UiInput
                id="passkey-name"
                v-model="passkeyName"
                placeholder="Work laptop"
                maxlength="100"
                class="h-10 text-sm"
              />
            </div>
            <UiButton type="submit" variant="outline" :disabled="passkeyBusy !== null">
              <LoaderCircle v-if="passkeyBusy === 'add'" class="animate-spin" />
              <Fingerprint v-else />
              Add a passkey
            </UiButton>
          </form>
          <p v-else class="text-sm text-slate-600">This browser cannot create passkeys.</p>
          <AppProblem v-if="passkeyFailure" :failure="passkeyFailure" />
        </div>
      </AppPanel>
    </template>
  </div>
</template>
