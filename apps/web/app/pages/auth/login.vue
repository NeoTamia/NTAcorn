<script setup lang="ts">
  import { ArrowRight, ChevronDown, Fingerprint, KeyRound, LoaderCircle, LogIn } from "@lucide/vue";
  import type { AuthConfig } from "@neotamia/ntacorn-contracts";
  import { toApiFailure, type ApiFailure } from "~/lib/api-error";
  import { passkeysSupported, signInWithEmail, signInWithPasskey, startSocialSignIn } from "~/lib/auth-client";
  import { safeNextPath } from "~/lib/navigation";

  definePageMeta({ layout: "auth", alias: ["/login"] });
  useHead({ title: "Sign in" });

  // The token the API accepts (StaticTokenAuthenticator) has at least 32 characters.
  const MIN_TOKEN_LENGTH = 32;

  const route = useRoute();
  const config = useRuntimeConfig();
  const session = useSession();
  const { setToken } = useToken();
  const next = computed(() => safeNextPath(route.query.next));

  const NOTICES: Record<string, string> = {
    expired: "Your session ended. Sign in again.",
    rejected: "The API rejected the stored token. Sign in again.",
    oauth: "The provider did not sign you in. Try again, or use another method.",
  };
  // Better Auth sends a failed OAuth or OIDC sign-in back here with `?error=<code>`.
  const OAUTH_ERRORS: Record<string, string> = {
    REGISTRATION_DISABLED:
      "No account matches this identity, and sign-up is closed. Ask an administrator for an invitation.",
    state_mismatch: "The sign-in expired or was started in another tab. Try again.",
    unable_to_get_user_info: "The provider did not share your profile or a verified email address.",
    INVITATION_INVALID: "The invitation is no longer valid. Ask an administrator for a new one.",
    PASSKEY_REQUIRED: "Your account is protected by a passkey: sign in with it.",
  };
  const notice = computed(() => {
    const error = route.query.error;
    if (typeof error === "string") return OAUTH_ERRORS[error] ?? NOTICES.oauth;
    return typeof route.query.reason === "string" ? NOTICES[route.query.reason] : undefined;
  });

  // GET /auth-config tells which methods this instance offers (501 until lot U).
  const authConfig = ref<AuthConfig>();
  const configFailure = ref<ApiFailure>();
  const loadingConfig = ref(true);
  onMounted(async () => {
    try {
      const { data, error } = await useApi().api.v1["auth-config"].get();
      if (error) configFailure.value = toApiFailure(error);
      else authConfig.value = data;
    } catch (error) {
      configFailure.value = toApiFailure(error);
    } finally {
      loadingConfig.value = false;
    }
  });

  const canUsePasskey = computed(() => Boolean(authConfig.value?.passkeys) && passkeysSupported());
  // Without account sign-in (an API before lot U), the administrator token is the only way in.
  const tokenOpen = ref(false);
  const tokenFirst = computed(() => !loadingConfig.value && (!authConfig.value || !authConfig.value.emailPassword));

  const email = ref("");
  const password = ref("");
  const remember = ref(true);
  const busy = ref<"email" | "passkey" | "token" | string | null>(null);
  const failure = ref<ApiFailure>();

  async function finish() {
    await session.refresh();
    await navigateTo(next.value);
  }

  async function submitEmail() {
    if (!email.value || !password.value) {
      failure.value = { status: 0, title: "Enter your email and password." };
      return;
    }
    busy.value = "email";
    failure.value = undefined;
    const result = await signInWithEmail({
      email: email.value.trim(),
      password: password.value,
      rememberMe: remember.value,
    });
    busy.value = null;
    if (!result.ok) {
      failure.value =
        result.failure.status === 401 ? { ...result.failure, title: "Wrong email or password" } : result.failure;
      return;
    }
    if (result.data && "twoFactorRedirect" in result.data && result.data.twoFactorRedirect) {
      await navigateTo({ path: "/auth/two-factor", query: route.query.next ? { next: next.value } : {} });
      return;
    }
    await finish();
  }

  async function submitPasskey() {
    busy.value = "passkey";
    failure.value = undefined;
    const result = await signInWithPasskey();
    busy.value = null;
    if (!result.ok) {
      failure.value = result.failure;
      return;
    }
    await finish();
  }

  async function startProvider(provider: string) {
    busy.value = provider;
    failure.value = undefined;
    const origin = window.location.origin;
    const result = await startSocialSignIn({
      provider,
      callbackURL: `${origin}/auth/callback?next=${encodeURIComponent(next.value)}`,
      errorCallbackURL: `${origin}/auth/login`,
    });
    if (result.ok && result.data?.url) {
      window.location.assign(result.data.url);
      return;
    }
    busy.value = null;
    failure.value = result.ok ? { status: 0, title: "The provider gave no sign-in address" } : result.failure;
  }

  // Administrator token (M1, may be disabled, M4-C): kept in this tab's sessionStorage.
  const token = ref("");
  const tokenMessage = ref<string>();
  async function submitToken() {
    const value = token.value.trim();
    if (value.length < MIN_TOKEN_LENGTH) {
      tokenMessage.value = `An administrator token has at least ${MIN_TOKEN_LENGTH} characters; this one has ${value.length}.`;
      return;
    }
    busy.value = "token";
    tokenMessage.value = undefined;
    try {
      // Any answer but 401 proves the token: the API checks it before routing (501 included).
      const { error } = await useApi(value).api.v1.projects.get();
      const answer = error ? toApiFailure(error) : null;
      if (answer?.status === 401) {
        tokenMessage.value = "The API rejected this token. Check that it matches ACORN_ADMIN_TOKEN on the API host.";
        return;
      }
      if (answer?.status === 0) {
        tokenMessage.value = `${answer.title} at ${config.public.apiBaseUrl}. ${answer.detail ?? ""}`.trim();
        return;
      }
      setToken(value);
      await finish();
    } finally {
      busy.value = null;
    }
  }
</script>

<template>
  <div>
    <h1 class="text-lg font-semibold text-slate-950">Sign in</h1>
    <p class="mt-1 text-sm leading-6 text-slate-600">to this NTAcorn instance.</p>

    <UiAlert v-if="notice" tone="warning" class="mt-5">{{ notice }}</UiAlert>

    <div v-if="loadingConfig" class="mt-6 space-y-3" role="status" aria-label="Loading the sign-in methods">
      <UiSkeleton class="h-10 w-full" />
      <UiSkeleton class="h-10 w-full" />
      <UiSkeleton class="h-10 w-full" />
    </div>

    <template v-else>
      <UiAlert v-if="authConfig?.bootstrapRequired" tone="info" title="This instance has no owner yet" class="mt-5">
        Open the bootstrap link that <code class="font-mono text-xs">install.sh</code> printed to create the owner
        account.
      </UiAlert>

      <form v-if="authConfig?.emailPassword" class="mt-6 space-y-4" novalidate @submit.prevent="submitEmail">
        <div class="space-y-1.5">
          <UiLabel for="email">Email</UiLabel>
          <UiInput
            id="email"
            v-model="email"
            type="email"
            autocomplete="username webauthn"
            class="h-10 text-sm"
            required
          />
        </div>
        <div class="space-y-1.5">
          <UiLabel for="password">Password</UiLabel>
          <UiInput
            id="password"
            v-model="password"
            type="password"
            autocomplete="current-password"
            class="h-10 text-sm"
            required
          />
        </div>
        <div class="flex items-center gap-2">
          <UiCheckbox id="remember" v-model="remember" />
          <UiLabel for="remember" class="font-normal text-slate-700">Keep me signed in on this device</UiLabel>
        </div>
        <AppProblem v-if="failure" :failure="failure" />
        <UiButton type="submit" size="lg" class="w-full" :disabled="busy !== null">
          <LoaderCircle v-if="busy === 'email'" class="animate-spin" />
          {{ busy === "email" ? "Signing in" : "Sign in" }}
          <ArrowRight v-if="busy !== 'email'" />
        </UiButton>
      </form>

      <div v-if="authConfig && (authConfig.providers.length || canUsePasskey)" class="mt-6 space-y-2">
        <p v-if="authConfig.emailPassword" class="flex items-center gap-3 text-xs text-slate-500">
          <span class="h-px flex-1 bg-slate-200" aria-hidden="true" />or<span
            class="h-px flex-1 bg-slate-200"
            aria-hidden="true"
          />
        </p>
        <UiButton
          v-for="provider in authConfig.providers"
          :key="provider.id"
          variant="outline"
          size="lg"
          class="w-full"
          :disabled="busy !== null"
          @click="startProvider(provider.id)"
        >
          <LoaderCircle v-if="busy === provider.id" class="animate-spin" />
          <LogIn v-else />
          Continue with {{ provider.name }}
        </UiButton>
        <UiButton
          v-if="canUsePasskey"
          variant="outline"
          size="lg"
          class="w-full"
          :disabled="busy !== null"
          @click="submitPasskey"
        >
          <LoaderCircle v-if="busy === 'passkey'" class="animate-spin" />
          <Fingerprint v-else />
          Sign in with a passkey
        </UiButton>
        <AppProblem v-if="failure && !authConfig.emailPassword" :failure="failure" />
      </div>

      <p v-if="authConfig?.registrationEnabled" class="mt-5 text-sm text-slate-600">
        No account yet?
        <NuxtLink
          to="/auth/signup"
          class="rounded-sm font-medium text-slate-950 underline underline-offset-4 focus-visible:outline-2 focus-visible:outline-slate-900"
          >Create one</NuxtLink
        >
      </p>

      <UiAlert v-if="configFailure" tone="info" class="mt-6" title="Account sign-in is not available">
        {{ configFailure.status === 501 ? "This API does not offer accounts yet." : configFailure.title }}
        Use the administrator token of the instance.
      </UiAlert>

      <section class="mt-8 border-t border-slate-200 pt-5">
        <button
          v-if="!tokenFirst"
          type="button"
          class="flex w-full items-center justify-between rounded-sm text-sm font-medium text-slate-700 hover:text-slate-950 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-slate-900"
          :aria-expanded="tokenOpen"
          aria-controls="token-form"
          @click="tokenOpen = !tokenOpen"
        >
          <span class="flex items-center gap-2"
            ><KeyRound aria-hidden="true" class="size-4 text-slate-500" /> Use an administrator token</span
          >
          <ChevronDown
            aria-hidden="true"
            :class="['size-4 text-slate-500 transition-transform', tokenOpen ? 'rotate-180' : '']"
          />
        </button>
        <form
          v-if="tokenFirst || tokenOpen"
          id="token-form"
          class="space-y-4"
          :class="tokenFirst ? '' : 'mt-4'"
          novalidate
          @submit.prevent="submitToken"
        >
          <div class="space-y-1.5">
            <UiLabel for="token">Administrator token</UiLabel>
            <UiInput
              id="token"
              v-model="token"
              type="password"
              autocomplete="off"
              spellcheck="false"
              class="h-10 font-mono text-sm"
              :disabled="busy === 'token'"
              :aria-invalid="tokenMessage ? 'true' : undefined"
              :aria-describedby="tokenMessage ? 'token-message' : 'token-hint'"
              required
            />
            <p id="token-hint" class="text-xs leading-5 text-slate-500">
              The content of the file <code class="font-mono text-slate-700">ACORN_ADMIN_TOKEN_FILE</code> points to. It
              stays in this tab.
            </p>
          </div>
          <p
            v-if="tokenMessage"
            id="token-message"
            role="alert"
            class="rounded-md border border-red-200 bg-red-50 px-3 py-2 text-[0.8125rem] leading-5 text-red-800"
          >
            {{ tokenMessage }}
          </p>
          <UiButton
            type="submit"
            :variant="tokenFirst ? 'default' : 'outline'"
            class="w-full"
            :disabled="busy !== null || !token"
          >
            <LoaderCircle v-if="busy === 'token'" class="animate-spin" />
            {{ busy === "token" ? "Checking the token" : "Continue" }}
          </UiButton>
        </form>
      </section>
    </template>
  </div>
</template>
