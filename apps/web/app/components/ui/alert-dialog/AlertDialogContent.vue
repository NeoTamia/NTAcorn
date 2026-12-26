<script setup lang="ts">
  import { AlertDialogContent, AlertDialogOverlay, AlertDialogPortal } from "reka-ui";
  import type { HTMLAttributes } from "vue";
  import { cn } from "~/lib/utils";

  const props = defineProps<{ class?: HTMLAttributes["class"] }>();
</script>

<template>
  <AlertDialogPortal>
    <AlertDialogOverlay class="fixed inset-0 z-50 bg-slate-950/40" />
    <AlertDialogContent
      :class="
        cn(
          'fixed inset-x-0 bottom-0 z-50 rounded-t-xl border border-slate-200 bg-white p-5 shadow-xl focus:outline-none sm:inset-x-auto sm:top-1/2 sm:bottom-auto sm:left-1/2 sm:w-full sm:max-w-md sm:-translate-x-1/2 sm:-translate-y-1/2 sm:rounded-xl sm:p-6',
          props.class
        )
      "
    >
      <slot />
    </AlertDialogContent>
  </AlertDialogPortal>
</template>
