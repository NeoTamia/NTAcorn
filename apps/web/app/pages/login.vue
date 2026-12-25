<script setup lang="ts">
  import { ArrowRight, LoaderCircle } from "@lucide/vue";
  import { toApiFailure } from "~/lib/api-error";
  import { safeNextPath } from "~/lib/navigation";

  definePageMeta({ layout: false });
  useHead({ title: "Sign in" });

  // The token the API accepts (StaticTokenAuthenticator) has at least 32 characters.
  const MIN_LENGTH = 32;

  const route = useRoute();
  const config = useRuntimeConfig();
  const { setToken } = useToken();

  const value = ref("");
  const checking = ref(false);
  const message = ref<string | null>(
    route.query.reason === "rejected" ? "The API rejected the stored token. Enter it again." : null
  );

  async function submit() {
    const token = value.value.trim();
    if (token.length < MIN_LENGTH) {
      message.value = `An administrator token has at least ${MIN_LENGTH} characters; this one has ${token.length}.`;
      return;
    }
    checking.value = true;
    message.value = null;
    try {
      // Any answer but 401 proves the token: the API checks it before routing (501 included).
      const { error } = await useApi(token).api.v1.projects.get();
      const failure = error ? toApiFailure(error) : null;
      if (failure?.status === 401) {
        message.value = "The API rejected this token. Check that it matches ACORN_ADMIN_TOKEN on the API host.";
        return;
      }
      if (failure?.status === 0) {
        message.value = `${failure.title} at ${config.public.apiBaseUrl}. ${failure.detail ?? ""}`.trim();
        return;
      }
      setToken(token);
      await navigateTo(safeNextPath(route.query.next));
    } finally {
      checking.value = false;
    }
  }
</script>

<template>
  <main class="flex min-h-screen items-center justify-center px-4 py-12">
    <div class="w-full max-w-sm">
      <div class="flex items-center gap-2 text-slate-950">
        <AppMark class="size-6" />
        <h1 class="text-xl font-semibold tracking-[-0.01em]">NTAcorn</h1>
      </div>
      <p class="mt-3 text-sm leading-6 text-slate-600">
        Enter this instance's administrator token. It stays in this browser tab and is only sent to the API.
      </p>

      <form class="mt-6 space-y-4" novalidate @submit.prevent="submit">
        <div class="space-y-1.5">
          <label for="token" class="block text-sm font-medium text-slate-900">Administrator token</label>
          <UiInput
            id="token"
            v-model="value"
            type="password"
            autocomplete="off"
            spellcheck="false"
            class="h-10 font-mono text-sm"
            :disabled="checking"
            :aria-invalid="message ? 'true' : undefined"
            :aria-describedby="message ? 'token-message' : 'token-hint'"
            required
          />
          <p id="token-hint" class="text-xs leading-5 text-slate-500">
            The content of the file <code class="font-mono text-slate-700">ACORN_ADMIN_TOKEN_FILE</code> points to.
          </p>
        </div>
        <p
          v-if="message"
          id="token-message"
          role="alert"
          class="rounded-md border border-red-200 bg-red-50 px-3 py-2 text-[0.8125rem] leading-5 text-red-800"
        >
          {{ message }}
        </p>
        <UiButton type="submit" class="w-full" :disabled="checking || !value">
          <LoaderCircle v-if="checking" class="animate-spin" />
          {{ checking ? "Checking the token" : "Continue" }}
          <ArrowRight v-if="!checking" />
        </UiButton>
      </form>

      <p class="mt-8 font-mono text-xs text-slate-400">{{ config.public.apiBaseUrl }}</p>
    </div>
  </main>
</template>
