<script setup lang="ts">
  import { LoaderCircle } from "@lucide/vue";
  import type { ApiFailure } from "~/lib/api-error";
  import { signUpWithEmail } from "~/lib/auth-client";

  // Public sign-up, only when the instance allows it (`registrationEnabled`, off by default).
  // The API refuses it otherwise with REGISTRATION_DISABLED.
  definePageMeta({ layout: "auth" });
  useHead({ title: "Create an account" });

  const MIN_PASSWORD = 12;
  const name = ref("");
  const email = ref("");
  const password = ref("");
  const pending = ref(false);
  const failure = ref<ApiFailure>();
  const session = useSession();

  async function submit() {
    if (!name.value.trim() || !email.value.trim() || password.value.length < MIN_PASSWORD) {
      failure.value = {
        status: 0,
        title: `Fill in every field; the password needs at least ${MIN_PASSWORD} characters.`,
      };
      return;
    }
    pending.value = true;
    failure.value = undefined;
    const result = await signUpWithEmail({
      name: name.value.trim(),
      email: email.value.trim(),
      password: password.value,
    });
    pending.value = false;
    if (!result.ok) {
      failure.value =
        result.failure.code === "REGISTRATION_DISABLED"
          ? {
              ...result.failure,
              title: "Sign-up is closed on this instance",
              detail: "Ask an administrator for an invitation.",
            }
          : result.failure;
      return;
    }
    const state = await session.refresh();
    await navigateTo(state.status === "signed-in" ? "/" : "/auth/login");
  }
</script>

<template>
  <div>
    <h1 class="text-lg font-semibold text-slate-950">Create an account</h1>
    <form class="mt-6 space-y-4" novalidate @submit.prevent="submit">
      <div class="space-y-1.5">
        <UiLabel for="name">Name</UiLabel>
        <UiInput id="name" v-model="name" autocomplete="name" class="h-10 text-sm" required />
      </div>
      <div class="space-y-1.5">
        <UiLabel for="email">Email</UiLabel>
        <UiInput id="email" v-model="email" type="email" autocomplete="email" class="h-10 text-sm" required />
      </div>
      <div class="space-y-1.5">
        <UiLabel for="password">Password</UiLabel>
        <UiInput
          id="password"
          v-model="password"
          type="password"
          autocomplete="new-password"
          class="h-10 text-sm"
          required
        />
      </div>
      <AppProblem v-if="failure" :failure="failure" />
      <UiButton type="submit" size="lg" class="w-full" :disabled="pending">
        <LoaderCircle v-if="pending" class="animate-spin" />
        Create the account
      </UiButton>
    </form>
    <p class="mt-5 text-sm text-slate-600">
      Already registered?
      <NuxtLink
        to="/auth/login"
        class="rounded-sm font-medium text-slate-950 underline underline-offset-4 focus-visible:outline-2 focus-visible:outline-slate-900"
        >Sign in</NuxtLink
      >
    </p>
  </div>
</template>
