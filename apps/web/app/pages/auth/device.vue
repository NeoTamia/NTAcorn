<script setup lang="ts">
  import { CircleCheck, LoaderCircle, Terminal } from "@lucide/vue";
  import { API_TOKEN_SCOPES, DEVICE_CODE_TTL_MS, type ApiTokenScope } from "@neotamia/ntacorn-contracts";

  // `acorn login` (M4-C): the CLI shows a short code and opens this page with it (`?code=`). The
  // signed-in user approves it, which hands the CLI a personal API token, or denies it.
  useHead({ title: "Approve a CLI sign-in" });

  const USER_CODE = /^[A-Z0-9]{4}-[A-Z0-9]{4}$/;
  const EXPIRIES = [
    { value: "30", label: "30 days" },
    { value: "90", label: "90 days" },
    { value: "365", label: "1 year" },
    { value: "never", label: "Never" },
  ];

  const route = useRoute();
  const session = useSession();
  onMounted(() => void session.ensure());

  /** Upper case, the dash put back: `abcdefgh` and `abcd efgh` give `ABCD-EFGH`. */
  function normalizeCode(value: string): string {
    const raw = value.toUpperCase().replace(/[^A-Z0-9]/g, "");
    return raw.length > 4 ? `${raw.slice(0, 4)}-${raw.slice(4, 8)}` : raw;
  }

  const code = ref(normalizeCode(typeof route.query.code === "string" ? route.query.code : ""));
  const name = ref("acorn CLI");
  const expiry = ref("90");
  const scope = ref<string>("*");
  const done = ref<"approved" | "denied">();

  const approve = useMutation((api, approved: boolean) =>
    api.api.v1.tokens.device.approve.post({
      userCode: normalizeCode(code.value),
      approve: approved,
      ...(approved
        ? {
            name: name.value.trim() || "acorn CLI",
            // The select only offers API_TOKEN_SCOPES.
            scopes: [scope.value as ApiTokenScope],
            ...(expiry.value === "never"
              ? {}
              : { expiresAt: new Date(Date.now() + Number(expiry.value) * 86_400_000).toISOString() }),
          }
        : {}),
    })
  );

  const invalidCode = ref(false);
  async function submit(approved: boolean) {
    invalidCode.value = !USER_CODE.test(normalizeCode(code.value));
    if (invalidCode.value) return;
    const result = await approve.run(approved);
    if (result) done.value = approved ? "approved" : "denied";
  }
</script>

<template>
  <div class="mx-auto max-w-lg space-y-6">
    <AppPageHeader title="Approve a CLI sign-in" />

    <UiAlert v-if="done === 'approved'" tone="success" title="The CLI is signed in">
      Go back to your terminal: <code class="font-mono text-xs">acorn</code> received a personal API token, listed with
      your other tokens.
    </UiAlert>
    <UiAlert v-else-if="done === 'denied'" tone="info" title="Sign-in denied"
      >The CLI gets no token. You can close this page.</UiAlert
    >

    <AppPanel v-else>
      <form class="space-y-5 px-4 py-5" novalidate @submit.prevent="submit(true)">
        <p class="flex items-start gap-3 text-sm leading-6 text-slate-700">
          <Terminal aria-hidden="true" class="mt-1 size-4 shrink-0 text-slate-500" />
          <span>
            Check that the code matches the one <code class="font-mono text-xs">acorn login</code> shows
            <template v-if="session.displayName.value">. The token will act as {{ session.displayName.value }}</template
            >. Codes expire after {{ DEVICE_CODE_TTL_MS / 60_000 }} minutes.
          </span>
        </p>
        <div class="space-y-1.5">
          <UiLabel for="code">Code</UiLabel>
          <UiInput
            id="code"
            :model-value="code"
            autocomplete="off"
            spellcheck="false"
            maxlength="9"
            class="h-12 text-center font-mono text-xl tracking-[0.3em] uppercase"
            :aria-invalid="invalidCode ? 'true' : undefined"
            aria-describedby="code-hint"
            @update:model-value="value => (code = normalizeCode(value))"
          />
          <p id="code-hint" :class="['text-xs', invalidCode ? 'text-red-700' : 'text-slate-500']">
            {{
              invalidCode
                ? "The code has 8 letters or digits, such as ABCD-EFGH."
                : "8 letters or digits, such as ABCD-EFGH."
            }}
          </p>
        </div>
        <div class="grid gap-4 sm:grid-cols-2">
          <div class="space-y-1.5">
            <UiLabel for="token-name">Token name</UiLabel>
            <UiInput id="token-name" v-model="name" maxlength="100" class="h-10 text-sm" />
          </div>
          <div class="space-y-1.5">
            <UiLabel for="expiry">Expires after</UiLabel>
            <UiNativeSelect id="expiry" v-model="expiry">
              <option v-for="option in EXPIRIES" :key="option.value" :value="option.value">{{ option.label }}</option>
            </UiNativeSelect>
          </div>
        </div>
        <div class="space-y-1.5">
          <UiLabel for="scope">Scope</UiLabel>
          <UiNativeSelect id="scope" v-model="scope" aria-describedby="scope-hint">
            <option v-for="option in API_TOKEN_SCOPES" :key="option" :value="option">
              {{ option === "*" ? "Everything you may do" : option }}
            </option>
          </UiNativeSelect>
          <p id="scope-hint" class="text-xs text-slate-500">
            A scope narrows the token; it never grants more than your role.
          </p>
        </div>
        <AppProblem v-if="approve.failure.value" :failure="approve.failure.value" />
        <div class="flex flex-col-reverse gap-2 sm:flex-row sm:justify-end">
          <UiButton type="button" variant="outline" :disabled="approve.pending.value" @click="submit(false)"
            >Deny</UiButton
          >
          <UiButton type="submit" :disabled="approve.pending.value">
            <LoaderCircle v-if="approve.pending.value" class="animate-spin" />
            <CircleCheck v-else />
            Approve
          </UiButton>
        </div>
      </form>
    </AppPanel>
  </div>
</template>
