<script setup lang="ts">
  import { CircleAlert, CircleCheck, Info, X } from "@lucide/vue";

  const { toasts, dismiss } = useToasts();
  const ICONS = { success: CircleCheck, info: Info, danger: CircleAlert } as const;
  const ICON_CLASSES = { success: "text-emerald-600", info: "text-sky-600", danger: "text-red-600" } as const;
</script>

<template>
  <div
    aria-live="polite"
    aria-label="Notifications"
    role="region"
    class="pointer-events-none fixed inset-x-0 bottom-0 z-[60] flex flex-col items-center gap-2 p-4 sm:items-end"
  >
    <div
      v-for="toast in toasts"
      :key="toast.id"
      role="status"
      class="pointer-events-auto flex w-full max-w-sm items-start gap-3 rounded-lg border border-slate-200 bg-white px-4 py-3 shadow-lg"
    >
      <component
        :is="ICONS[toast.tone]"
        aria-hidden="true"
        :class="['mt-0.5 size-4 shrink-0', ICON_CLASSES[toast.tone]]"
      />
      <div class="min-w-0 flex-1 text-[0.8125rem] leading-5">
        <p class="font-medium text-slate-950">{{ toast.title }}</p>
        <p v-if="toast.description" class="text-slate-600">{{ toast.description }}</p>
      </div>
      <button
        type="button"
        class="rounded p-0.5 text-slate-400 hover:text-slate-900 focus-visible:outline-2 focus-visible:outline-slate-900"
        @click="dismiss(toast.id)"
      >
        <X aria-hidden="true" class="size-4" />
        <span class="sr-only">Dismiss</span>
      </button>
    </div>
  </div>
</template>
