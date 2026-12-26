<script setup lang="ts">
  import { LoaderCircle } from "@lucide/vue";
  import type { InvitationPreview } from "@neotamia/ntacorn-contracts";
  import { toApiFailure, type ApiFailure } from "~/lib/api-error";
  import { signInWithEmail, signUpWithEmail } from "~/lib/auth-client";
  import { formatAbsolute } from "~/lib/format";

  // An invitation link (`/auth/invitation#token=...`, or `?token=` from an older mail): the
  // preview names the organization and the role; a new user creates their account with the
  // invited address, an existing one signs in, then the invitation is accepted. The token waits
  // in sessionStorage while the visitor signs in elsewhere.
  definePageMeta({ layout: "auth" });
  useHead({ title: "Invitation" });

  const STORAGE_KEY = "ntacorn:invitation";
  const MIN_PASSWORD = 12;

  const route = useRoute();
  const session = useSession();
  const token = ref("");
  const preview = ref<InvitationPreview>();
  const failure = ref<ApiFailure>();
  const loading = ref(true);

  function readToken(): string {
    const fromHash = new URLSearchParams(window.location.hash.slice(1)).get("token");
    const fromQuery = typeof route.query.token === "string" ? route.query.token : null;
    let stored: string | null = null;
    try {
      stored = sessionStorage.getItem(STORAGE_KEY);
    } catch {
      stored = null;
    }
    return fromHash ?? fromQuery ?? stored ?? "";
  }

  onMounted(async () => {
    token.value = readToken();
    if (window.location.hash || route.query.token) history.replaceState(history.state, "", window.location.pathname);
    if (!token.value) {
      loading.value = false;
      return;
    }
    try {
      sessionStorage.setItem(STORAGE_KEY, token.value);
    } catch {
      // Kept for this page only.
    }
    try {
      const [inspected] = await Promise.all([
        useApi().api.v1.invitations.inspect.post({ token: token.value }),
        session.ensure(),
      ]);
      if (inspected.error) failure.value = toApiFailure(inspected.error);
      else preview.value = inspected.data;
    } finally {
      loading.value = false;
    }
  });

  const signedInEmail = computed(() => session.current.value?.user?.email);
  const sameAccount = computed(() =>
    Boolean(
      signedInEmail.value && preview.value && signedInEmail.value.toLowerCase() === preview.value.email.toLowerCase()
    )
  );

  const name = ref("");
  const password = ref("");
  const pending = ref(false);
  const actionFailure = ref<ApiFailure>();

  function forgetToken() {
    try {
      sessionStorage.removeItem(STORAGE_KEY);
    } catch {
      // Nothing stored.
    }
  }

  async function accept() {
    const { error } = await useApi().api.v1.invitations.accept.post({ token: token.value });
    if (error) {
      actionFailure.value = toApiFailure(error);
      return;
    }
    forgetToken();
    await session.refresh();
    useToasts().notify({
      tone: "success",
      title: `You joined ${preview.value?.organization.name ?? "the organization"}`,
    });
    await navigateTo("/");
  }

  async function acceptSignedIn() {
    pending.value = true;
    actionFailure.value = undefined;
    await accept();
    pending.value = false;
  }

  async function createAccount() {
    if (!preview.value) return;
    if (!name.value.trim() || password.value.length < MIN_PASSWORD) {
      actionFailure.value = {
        status: 0,
        title: `Enter your name and a password of at least ${MIN_PASSWORD} characters.`,
      };
      return;
    }
    pending.value = true;
    actionFailure.value = undefined;
    // With the invitation header the API accepts the invitation as it creates the account.
    const created = await signUpWithEmail(
      { name: name.value.trim(), email: preview.value.email, password: password.value },
      token.value
    );
    if (!created.ok) {
      actionFailure.value =
        created.failure.code === "INVITATION_INVALID"
          ? { ...created.failure, title: "This invitation is no longer valid" }
          : created.failure;
      pending.value = false;
      return;
    }
    // Better Auth may already have opened a session at sign-up; signing in again is harmless.
    const signedIn = await signInWithEmail({ email: preview.value.email, password: password.value, rememberMe: true });
    pending.value = false;
    if (!signedIn.ok) {
      actionFailure.value = signedIn.failure;
      return;
    }
    forgetToken();
    await session.refresh();
    useToasts().notify({ tone: "success", title: `You joined ${preview.value.organization.name}` });
    await navigateTo("/");
  }
</script>

<template>
  <div>
    <h1 class="text-lg font-semibold text-slate-950">Invitation</h1>

    <div v-if="loading" class="mt-6 space-y-3" role="status" aria-label="Loading the invitation">
      <UiSkeleton class="h-16 w-full" /><UiSkeleton class="h-10 w-full" />
    </div>

    <UiAlert v-else-if="!token" tone="warning" title="This link is incomplete" class="mt-6">
      Open the whole link from the invitation email.
    </UiAlert>

    <UiAlert
      v-else-if="failure"
      :tone="failure.status === 410 ? 'warning' : 'danger'"
      class="mt-6"
      :title="failure.status === 410 ? 'This invitation is no longer valid' : failure.title"
    >
      {{
        failure.status === 410
          ? "It expired, was revoked, or was already accepted. Ask an administrator for a new one."
          : (failure.detail ?? "Try again in a moment.")
      }}
    </UiAlert>

    <template v-else-if="preview">
      <div class="mt-4 rounded-lg border border-slate-200 bg-white px-4 py-3.5 text-sm">
        <p class="text-slate-700">
          You are invited to <span class="font-medium text-slate-950">{{ preview.organization.name }}</span> as
          <span class="font-medium text-slate-950">{{ preview.role }}</span
          >.
        </p>
        <dl class="mt-2 grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-1 text-[0.8125rem]">
          <dt class="text-slate-500">Email</dt>
          <dd class="truncate font-mono text-slate-900">{{ preview.email }}</dd>
          <dt class="text-slate-500">Valid until</dt>
          <dd class="text-slate-900">
            <time :datetime="preview.expiresAt.toISOString()">{{ formatAbsolute(preview.expiresAt) }}</time>
          </dd>
        </dl>
      </div>

      <div v-if="sameAccount" class="mt-6 space-y-4">
        <AppProblem v-if="actionFailure" :failure="actionFailure" />
        <UiButton size="lg" class="w-full" :disabled="pending" @click="acceptSignedIn">
          <LoaderCircle v-if="pending" class="animate-spin" />
          Accept the invitation
        </UiButton>
      </div>

      <UiAlert v-else-if="signedInEmail" tone="warning" class="mt-6" title="You are signed in with another address">
        This invitation is for {{ preview.email }}. Sign out, then open the link again.
        <template #actions
          ><UiButton size="sm" variant="outline" @click="session.signOut()">Sign out</UiButton></template
        >
      </UiAlert>

      <template v-else>
        <form class="mt-6 space-y-4" novalidate @submit.prevent="createAccount">
          <p class="text-sm font-medium text-slate-950">Create your account</p>
          <div class="space-y-1.5">
            <UiLabel for="name">Name</UiLabel>
            <UiInput id="name" v-model="name" autocomplete="name" class="h-10 text-sm" required />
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
          <AppProblem v-if="actionFailure" :failure="actionFailure" />
          <UiButton type="submit" size="lg" class="w-full" :disabled="pending">
            <LoaderCircle v-if="pending" class="animate-spin" />
            Create the account and join
          </UiButton>
        </form>
        <p class="mt-5 text-sm text-slate-600">
          Already have an account?
          <NuxtLink
            :to="{ path: '/auth/login', query: { next: '/auth/invitation' } }"
            class="rounded-sm font-medium text-slate-950 underline underline-offset-4 focus-visible:outline-2 focus-visible:outline-slate-900"
            >Sign in first</NuxtLink
          >
        </p>
      </template>
    </template>
  </div>
</template>
