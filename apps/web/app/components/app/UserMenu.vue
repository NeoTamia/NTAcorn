<script setup lang="ts">
  import { ChevronDown, LogOut, Monitor, Moon, ShieldCheck, Sun } from "@lucide/vue";
  import { DropdownMenuRadioGroup, DropdownMenuRoot, DropdownMenuTrigger } from "reka-ui";
  import type { ThemeChoice } from "~/composables/useTheme";

  const session = useSession();
  const { theme, setTheme } = useTheme();
  const { token } = useToken();

  onMounted(() => void session.ensure());

  const user = computed(() => session.current.value?.user);
  const role = computed(() => {
    const current = session.current.value;
    if (!current) return undefined;
    if (current.principal.kind === "admin") return "owner";
    return current.user?.role ?? current.principal.roles?.[0];
  });
  const initials = computed(() => {
    const name = session.displayName.value ?? "";
    const parts = name.split(/[\s@._-]+/).filter(Boolean);
    return ((parts[0]?.[0] ?? "") + (parts[1]?.[0] ?? "")).toUpperCase() || "?";
  });
  const themeModel = computed({
    get: () => theme.value,
    // The radio items only carry ThemeChoice values.
    set: (value: unknown) => setTheme(value as ThemeChoice),
  });
</script>

<template>
  <DropdownMenuRoot>
    <DropdownMenuTrigger
      class="flex h-9 max-w-56 items-center gap-2 rounded-md px-1.5 text-sm text-slate-700 transition-colors hover:bg-slate-100 focus-visible:outline-2 focus-visible:outline-slate-900"
      :aria-label="`Account menu${session.displayName.value ? `, signed in as ${session.displayName.value}` : ''}`"
    >
      <span
        aria-hidden="true"
        class="flex size-7 shrink-0 items-center justify-center rounded-full bg-slate-900 text-[0.6875rem] font-semibold text-white"
        >{{ initials }}</span
      >
      <span class="hidden min-w-0 truncate sm:block">{{ session.displayName.value ?? "Signed in" }}</span>
      <ChevronDown aria-hidden="true" class="size-3.5 shrink-0 text-slate-500" />
    </DropdownMenuTrigger>
    <UiDropdownMenuContent class="w-64">
      <UiDropdownMenuLabel>
        <span class="block truncate text-sm font-medium text-slate-950">{{
          session.displayName.value ?? "Signed in"
        }}</span>
        <span v-if="user" class="block truncate">{{ user.email }}</span>
        <span v-else-if="token" class="block">Static token of the instance</span>
        <span v-if="role" class="mt-1 block">Role: {{ role }}</span>
      </UiDropdownMenuLabel>
      <UiDropdownMenuSeparator />
      <UiDropdownMenuItem v-if="!token" @select="navigateTo('/auth/account')">
        <ShieldCheck />
        Sign-in and security
      </UiDropdownMenuItem>
      <UiDropdownMenuLabel>Theme</UiDropdownMenuLabel>
      <DropdownMenuRadioGroup v-model="themeModel">
        <UiDropdownMenuRadioItem value="system"><Monitor class="text-slate-500" /> System</UiDropdownMenuRadioItem>
        <UiDropdownMenuRadioItem value="light"><Sun class="text-slate-500" /> Light</UiDropdownMenuRadioItem>
        <UiDropdownMenuRadioItem value="dark"><Moon class="text-slate-500" /> Dark</UiDropdownMenuRadioItem>
      </DropdownMenuRadioGroup>
      <UiDropdownMenuSeparator />
      <UiDropdownMenuItem @select="session.signOut()">
        <LogOut />
        Sign out
      </UiDropdownMenuItem>
    </UiDropdownMenuContent>
  </DropdownMenuRoot>
</template>
