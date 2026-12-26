<script setup lang="ts">
  import { X } from "@lucide/vue";
  import {
    DialogClose,
    DialogContent,
    DialogDescription,
    DialogOverlay,
    DialogPortal,
    DialogRoot,
    DialogTitle,
  } from "reka-ui";
  import type { HTMLAttributes } from "vue";
  import { cn } from "~/lib/utils";

  // Modal dialog on Reka UI (focus trap, Escape, scroll lock, labelled by its title). Added by lot X
  // as a new file: W owns components/ui and may restyle it.
  const props = withDefaults(
    defineProps<{
      title: string;
      description?: string;
      class?: HTMLAttributes["class"];
      /** False keeps Escape for the content (a terminal); the close button still closes. */
      dismissOnEscape?: boolean;
    }>(),
    { dismissOnEscape: true }
  );
  const open = defineModel<boolean>("open", { default: false });
</script>

<template>
  <DialogRoot v-model:open="open">
    <DialogPortal>
      <DialogOverlay class="fixed inset-0 z-40 bg-slate-950/40 backdrop-blur-[1px]" />
      <DialogContent
        @escape-key-down="event => !props.dismissOnEscape && event.preventDefault()"
        :class="
          cn(
            'fixed top-[12vh] left-1/2 z-50 max-h-[80vh] w-[calc(100vw-2rem)] max-w-lg -translate-x-1/2 overflow-y-auto rounded-lg border border-slate-200 bg-white shadow-xl focus:outline-none',
            props.class
          )
        "
      >
        <header class="flex items-start justify-between gap-4 border-b border-slate-200 px-4 py-3">
          <div class="min-w-0">
            <DialogTitle class="text-sm font-semibold text-slate-950">{{ title }}</DialogTitle>
            <DialogDescription v-if="description" class="mt-0.5 text-[0.8125rem] text-slate-600">
              {{ description }}
            </DialogDescription>
          </div>
          <DialogClose as-child>
            <UiButton variant="ghost" size="icon" aria-label="Close"><X /></UiButton>
          </DialogClose>
        </header>
        <div class="px-4 py-4"><slot /></div>
        <footer v-if="$slots.footer" class="flex flex-wrap justify-end gap-2 border-t border-slate-200 px-4 py-3">
          <slot name="footer" />
        </footer>
      </DialogContent>
    </DialogPortal>
  </DialogRoot>
</template>
