<script setup lang="ts">
  import { X } from "@lucide/vue";
  import { DialogClose, DialogContent, DialogOverlay, DialogPortal } from "reka-ui";
  import type { HTMLAttributes } from "vue";
  import { cn } from "~/lib/utils";

  // A dialog sliding from the left edge, for the navigation on small screens. Use it inside UiDialog.
  const props = defineProps<{ class?: HTMLAttributes["class"] }>();
</script>

<template>
  <DialogPortal>
    <DialogOverlay class="fixed inset-0 z-50 bg-slate-950/40" />
    <DialogContent
      :class="
        cn(
          'fixed inset-y-0 left-0 z-50 flex w-72 max-w-[85vw] flex-col border-r border-slate-200 bg-white shadow-xl focus:outline-none',
          props.class
        )
      "
    >
      <slot />
      <DialogClose
        class="absolute top-3 right-3 rounded-md p-1.5 text-slate-500 transition-colors hover:bg-slate-100 hover:text-slate-950 focus-visible:outline-2 focus-visible:outline-slate-900"
      >
        <X aria-hidden="true" class="size-4" />
        <span class="sr-only">Close the menu</span>
      </DialogClose>
    </DialogContent>
  </DialogPortal>
</template>
