<script setup lang="ts">
  import { LoaderCircle } from "@lucide/vue";
  import type { ApiFailure } from "~/lib/api-error";
  import { verifyBackupCode, verifyTotp } from "~/lib/auth-client";
  import { safeNextPath } from "~/lib/navigation";

  // Second step of a sign-in (M4-B): Better Auth keeps the first step in a signed cookie and waits
  // for a TOTP code, or one of the backup codes given when the second factor was enabled.
  definePageMeta({ layout: "auth" });
  useHead({ title: "Two-factor authentication" });

  const route = useRoute();
  const session = useSession();
  const method = ref<"totp" | "backup">("totp");
  const code = ref("");
  const trustDevice = ref(false);
  const pending = ref(false);
  const failure = ref<ApiFailure>();

  const normalized = computed(() => (method.value === "totp" ? code.value.replace(/\s+/g, "") : code.value.trim()));
  const valid = computed(() =>
    method.value === "totp" ? /^\d{6}$/.test(normalized.value) : normalized.value.length >= 6
  );

  function switchMethod(next: "totp" | "backup") {
    method.value = next;
    code.value = "";
    failure.value = undefined;
  }

  async function submit() {
    if (!valid.value) {
      failure.value = {
        status: 0,
        title:
          method.value === "totp" ? "Enter the 6 digits of your authenticator app." : "Enter one of your backup codes.",
      };
      return;
    }
    pending.value = true;
    failure.value = undefined;
    const input = { code: normalized.value, trustDevice: trustDevice.value };
    const result = method.value === "totp" ? await verifyTotp(input) : await verifyBackupCode(input);
    pending.value = false;
    if (!result.ok) {
      failure.value =
        result.failure.status === 401 || result.failure.status === 400
          ? {
              ...result.failure,
              title:
                method.value === "totp"
                  ? "This code is not valid. Try the current one."
                  : "This backup code is not valid or was already used.",
            }
          : result.failure;
      return;
    }
    await session.refresh();
    await navigateTo(safeNextPath(route.query.next));
  }
</script>

<template>
  <div>
    <h1 class="text-lg font-semibold text-slate-950">Two-factor authentication</h1>
    <p class="mt-1 text-sm leading-6 text-slate-600">
      {{
        method === "totp"
          ? "Enter the code your authenticator app shows for NTAcorn."
          : "Enter one of the backup codes you saved. Each code works once."
      }}
    </p>

    <form class="mt-6 space-y-4" novalidate @submit.prevent="submit">
      <div class="space-y-1.5">
        <UiLabel for="code">{{ method === "totp" ? "Authentication code" : "Backup code" }}</UiLabel>
        <UiInput
          id="code"
          v-model="code"
          :inputmode="method === 'totp' ? 'numeric' : 'text'"
          :autocomplete="method === 'totp' ? 'one-time-code' : 'off'"
          :maxlength="method === 'totp' ? 7 : 32"
          spellcheck="false"
          class="h-11 font-mono text-base tracking-widest"
          :aria-invalid="failure ? 'true' : undefined"
          required
        />
      </div>
      <div class="flex items-center gap-2">
        <UiCheckbox id="trust" v-model="trustDevice" />
        <UiLabel for="trust" class="font-normal text-slate-700">Trust this device for 30 days</UiLabel>
      </div>
      <AppProblem v-if="failure" :failure="failure" />
      <UiButton type="submit" size="lg" class="w-full" :disabled="pending">
        <LoaderCircle v-if="pending" class="animate-spin" />
        {{ pending ? "Checking" : "Verify" }}
      </UiButton>
    </form>

    <div class="mt-6 flex flex-wrap items-center justify-between gap-2 text-sm">
      <button
        type="button"
        class="rounded-sm font-medium text-slate-700 underline underline-offset-4 hover:text-slate-950 focus-visible:outline-2 focus-visible:outline-slate-900"
        @click="switchMethod(method === 'totp' ? 'backup' : 'totp')"
      >
        {{ method === "totp" ? "Use a backup code" : "Use the authenticator app" }}
      </button>
      <NuxtLink
        to="/auth/login"
        class="rounded-sm text-slate-600 hover:text-slate-950 focus-visible:outline-2 focus-visible:outline-slate-900"
        >Start over</NuxtLink
      >
    </div>
  </div>
</template>
