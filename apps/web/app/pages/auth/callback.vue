<script setup lang="ts">
  import { safeNextPath } from "~/lib/navigation";

  // Where Better Auth sends the browser back after OAuth or OIDC, with the session cookie set on the
  // API origin. The session is read again, then the visitor goes where they wanted to.
  definePageMeta({ layout: "auth" });
  useHead({ title: "Signing in" });

  const route = useRoute();
  const session = useSession();

  onMounted(async () => {
    const state = await session.refresh();
    if (state.status === "signed-in") await navigateTo(safeNextPath(route.query.next), { replace: true });
    else await navigateTo({ path: "/auth/login", query: { error: "oauth" } }, { replace: true });
  });
</script>

<template>
  <p role="status" class="text-sm text-slate-600">Finishing the sign-in</p>
</template>
