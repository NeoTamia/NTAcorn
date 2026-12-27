<script setup lang="ts">
  import { CircleCheck, LoaderCircle, Terminal } from "@lucide/vue";
  import {
    CAPABILITIES,
    DEVICE_CODE_TTL_MS,
    type ApiTokenScope,
    type DeviceLoginRequest,
  } from "@neotamia/ntacorn-contracts";
  import { formatAbsolute, formatRelative } from "~/lib/format";

  // `acorn login` (M4-C): the CLI shows a short code and opens this page. The signed-in user types
  // the code, sees which client asked for it and when, then approves it, which hands the CLI a
  // personal API token, or denies it. The page never takes the code from its URL (security review
  // L1): a link sent by an attacker would otherwise approve their `acorn login` in one click.
  useHead({ title: "Approve a CLI sign-in" });

  const USER_CODE = /^[A-Z0-9]{4}-[A-Z0-9]{4}$/;
  const EXPIRIES = [
    { value: "30", label: "30 days" },
    { value: "90", label: "90 days" },
    { value: "365", label: "1 year" },
    { value: "never", label: "Never" },
  ];
  /** Narrower than `*` by default (L1): what the CLI needs to read and deploy. */
  const DEFAULT_SCOPES: readonly ApiTokenScope[] = ["read", "deploy"];

  const session = useSession();
  onMounted(() => void session.ensure());

  /** Upper case, the dash put back: `abcdefgh` and `abcd efgh` give `ABCD-EFGH`. */
  function normalizeCode(value: string): string {
    const raw = value.toUpperCase().replace(/[^A-Z0-9]/g, "");
    return raw.length > 4 ? `${raw.slice(0, 4)}-${raw.slice(4, 8)}` : raw;
  }

  const code = ref("");
  const request = ref<DeviceLoginRequest>();
  const name = ref("acorn CLI");
  const expiry = ref("90");
  const everything = ref(false);
  const scopes = ref<ApiTokenScope[]>([...DEFAULT_SCOPES]);
  const done = ref<"approved" | "denied">();

  function hasScope(scope: ApiTokenScope): boolean {
    return scopes.value.includes(scope);
  }
  function setScope(scope: ApiTokenScope, on: boolean): void {
    scopes.value = on ? [...new Set([...scopes.value, scope])] : scopes.value.filter(item => item !== scope);
  }

  const inspect = useMutation(api => api.api.v1.tokens.device.inspect.post({ userCode: normalizeCode(code.value) }));
  const approve = useMutation((api, approved: boolean) =>
    api.api.v1.tokens.device.approve.post({
      userCode: normalizeCode(code.value),
      approve: approved,
      ...(approved
        ? {
            name: name.value.trim() || "acorn CLI",
            scopes: everything.value ? ["*"] : scopes.value,
            ...(expiry.value === "never"
              ? {}
              : { expiresAt: new Date(Date.now() + Number(expiry.value) * 86_400_000).toISOString() }),
          }
        : {}),
    })
  );

  const invalidCode = ref(false);
  async function lookUp() {
    invalidCode.value = !USER_CODE.test(normalizeCode(code.value));
    if (invalidCode.value) return;
    const found = await inspect.run();
    if (!found) return;
    request.value = found;
    if (found.clientName) name.value = found.clientName;
  }

  const noScope = computed(() => !everything.value && scopes.value.length === 0);
  async function submit(approved: boolean) {
    if (approved && noScope.value) return;
    const result = await approve.run(approved);
    if (result) done.value = approved ? "approved" : "denied";
  }

  function otherCode() {
    request.value = undefined;
    code.value = "";
    approve.reset();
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

    <AppPanel v-else-if="!request">
      <form class="space-y-5 px-4 py-5" novalidate @submit.prevent="lookUp">
        <p class="flex items-start gap-3 text-sm leading-6 text-slate-700">
          <Terminal aria-hidden="true" class="mt-1 size-4 shrink-0 text-slate-500" />
          <span>
            Type the code <code class="font-mono text-xs">acorn login</code> shows in your terminal. Only approve a
            sign-in you started yourself. Codes expire after {{ DEVICE_CODE_TTL_MS / 60_000 }} minutes.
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
        <AppProblem v-if="inspect.failure.value" :failure="inspect.failure.value" />
        <div class="flex justify-end">
          <UiButton type="submit" :disabled="inspect.pending.value">
            <LoaderCircle v-if="inspect.pending.value" class="animate-spin" />
            Continue
          </UiButton>
        </div>
      </form>
    </AppPanel>

    <AppPanel v-else>
      <form class="space-y-5 px-4 py-5" novalidate @submit.prevent="submit(true)">
        <dl id="device-request" class="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1 text-sm">
          <dt class="text-slate-500">Client</dt>
          <dd class="font-medium text-slate-900">{{ request.clientName ?? "A client that gave no name" }}</dd>
          <dt class="text-slate-500">Asked</dt>
          <dd class="text-slate-900">
            <time :datetime="request.createdAt.toISOString()" :title="formatAbsolute(request.createdAt)">{{
              formatRelative(request.createdAt)
            }}</time>
          </dd>
          <dt class="text-slate-500">Code</dt>
          <dd class="font-mono text-slate-900">{{ code }}</dd>
        </dl>
        <p class="text-sm leading-6 text-slate-700">
          If you did not just run <code class="font-mono text-xs">acorn login</code>, deny it
          <template v-if="session.displayName.value">: the token would act as {{ session.displayName.value }}</template
          >.
        </p>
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
        <fieldset class="space-y-2" aria-describedby="scope-hint">
          <legend class="text-sm font-medium text-slate-900">Scopes</legend>
          <div class="flex items-center gap-2">
            <UiCheckbox id="scope-all" v-model="everything" />
            <UiLabel for="scope-all">Everything you may do</UiLabel>
          </div>
          <div v-if="!everything" class="grid grid-cols-2 gap-2">
            <div v-for="capability in CAPABILITIES" :key="capability" class="flex items-center gap-2">
              <UiCheckbox
                :id="`scope-${capability}`"
                :model-value="hasScope(capability)"
                @update:model-value="value => setScope(capability, value)"
              />
              <UiLabel :for="`scope-${capability}`" class="font-mono text-xs">{{ capability }}</UiLabel>
            </div>
          </div>
          <p id="scope-hint" :class="['text-xs', noScope ? 'text-red-700' : 'text-slate-500']">
            {{
              noScope ? "Choose at least one scope." : "Scopes narrow the token; they never grant more than your role."
            }}
          </p>
        </fieldset>
        <AppProblem v-if="approve.failure.value" :failure="approve.failure.value" />
        <div class="flex flex-col-reverse gap-2 sm:flex-row sm:justify-end">
          <UiButton type="button" variant="ghost" :disabled="approve.pending.value" @click="otherCode"
            >Other code</UiButton
          >
          <UiButton type="button" variant="outline" :disabled="approve.pending.value" @click="submit(false)"
            >Deny</UiButton
          >
          <UiButton type="submit" :disabled="approve.pending.value || noScope">
            <LoaderCircle v-if="approve.pending.value" class="animate-spin" />
            <CircleCheck v-else />
            Approve
          </UiButton>
        </div>
      </form>
    </AppPanel>
  </div>
</template>
