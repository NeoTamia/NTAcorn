<script setup lang="ts">
  import { LoaderCircle } from "@lucide/vue";
  import type { AuthConfig } from "@neotamia/ntacorn-contracts";
  import { toApiFailure, type ApiFailure } from "~/lib/api-error";
  import { signInWithEmail } from "~/lib/auth-client";

  // First owner of the instance (spec M4 4.6, criterion 1): install.sh prints
  // `<url>/auth/bootstrap#token=<token>`. The token is in the fragment so that it never reaches a
  // web server log; it is read once, then removed from the address bar.
  definePageMeta({ layout: "auth" });
  useHead({ title: "Create the owner account" });

  const MIN_PASSWORD = 12;

  const token = ref("");
  const authConfig = ref<AuthConfig>();
  const loading = ref(true);
  onMounted(async () => {
    const params = new URLSearchParams(window.location.hash.slice(1));
    token.value = params.get("token") ?? "";
    if (window.location.hash)
      history.replaceState(history.state, "", window.location.pathname + window.location.search);
    try {
      const { data } = await useApi().api.v1["auth-config"].get();
      authConfig.value = data ?? undefined;
    } finally {
      loading.value = false;
    }
  });

  const name = ref("");
  const email = ref("");
  const password = ref("");
  const confirmation = ref("");
  const pending = ref(false);
  const failure = ref<ApiFailure>();
  const session = useSession();

  const problems = computed(() => {
    const list: string[] = [];
    if (!name.value.trim()) list.push("Enter your name.");
    if (!/^[^\s@]+@[^\s@]+$/.test(email.value.trim())) list.push("Enter a valid email address.");
    if (password.value.length < MIN_PASSWORD) list.push(`The password needs at least ${MIN_PASSWORD} characters.`);
    if (password.value !== confirmation.value) list.push("The two passwords differ.");
    return list;
  });
  const tried = ref(false);

  async function submit() {
    tried.value = true;
    if (problems.value.length) return;
    pending.value = true;
    failure.value = undefined;
    try {
      const { error } = await useApi().api.v1.bootstrap.post({
        token: token.value,
        name: name.value.trim(),
        email: email.value.trim(),
        password: password.value,
      });
      if (error) {
        failure.value = toApiFailure(error);
        return;
      }
      // The owner exists. The API may have opened the session already; otherwise sign in with what
      // was just typed, and fall back to the sign-in page.
      let state = await session.refresh();
      if (state.status !== "signed-in") {
        const signedIn = await signInWithEmail({
          email: email.value.trim(),
          password: password.value,
          rememberMe: true,
        });
        if (signedIn.ok) state = await session.refresh();
      }
      if (state.status !== "signed-in") {
        useToasts().notify({ tone: "success", title: "Owner account created", description: "Sign in with it." });
        await navigateTo("/auth/login");
        return;
      }
      useToasts().notify({
        tone: "success",
        title: "Owner account created",
        description: "Public sign-up stays off: invite the others.",
      });
      await navigateTo("/");
    } finally {
      pending.value = false;
    }
  }
</script>

<template>
  <div>
    <h1 class="text-lg font-semibold text-slate-950">Create the owner account</h1>
    <p class="mt-1 text-sm leading-6 text-slate-600">
      The owner manages the instance, its users and every project. This link works once.
    </p>

    <div v-if="loading" class="mt-6 space-y-3" role="status" aria-label="Loading">
      <UiSkeleton class="h-10 w-full" /><UiSkeleton class="h-10 w-full" />
    </div>

    <UiAlert
      v-else-if="authConfig && !authConfig.bootstrapRequired"
      tone="info"
      title="This instance already has an owner"
      class="mt-6"
    >
      <NuxtLink to="/auth/login" class="font-medium underline underline-offset-4">Sign in</NuxtLink>, or ask the owner
      for an invitation.
    </UiAlert>

    <UiAlert v-else-if="!token" tone="warning" title="The bootstrap link is incomplete" class="mt-6">
      Open the whole link that <code class="font-mono text-xs">install.sh</code> printed, including the part after
      <code class="font-mono text-xs">#token=</code>.
    </UiAlert>

    <form v-else class="mt-6 space-y-4" novalidate @submit.prevent="submit">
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
          aria-describedby="password-hint"
          required
        />
        <p id="password-hint" class="text-xs text-slate-500">At least {{ MIN_PASSWORD }} characters.</p>
      </div>
      <div class="space-y-1.5">
        <UiLabel for="confirmation">Confirm the password</UiLabel>
        <UiInput
          id="confirmation"
          v-model="confirmation"
          type="password"
          autocomplete="new-password"
          class="h-10 text-sm"
          required
        />
      </div>
      <UiAlert v-if="tried && problems.length" tone="danger">
        <ul class="list-inside list-disc">
          <li v-for="problem in problems" :key="problem">{{ problem }}</li>
        </ul>
      </UiAlert>
      <AppProblem v-if="failure" :failure="failure" />
      <UiButton type="submit" size="lg" class="w-full" :disabled="pending">
        <LoaderCircle v-if="pending" class="animate-spin" />
        {{ pending ? "Creating the account" : "Create the owner account" }}
      </UiButton>
    </form>
  </div>
</template>
