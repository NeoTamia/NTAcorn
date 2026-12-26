<script setup lang="ts">
  import { LoaderCircle } from "@lucide/vue";
  import {
    AlertDialogCancel,
    AlertDialogDescription,
    AlertDialogRoot,
    AlertDialogTitle,
    AlertDialogTrigger,
  } from "reka-ui";
  import type { ApiFailure } from "~/lib/api-error";

  // Confirmation of an action that changes what runs (stop, rollback, restart, removal). The trigger
  // goes in the default slot, form fields the action needs in `body`; the caller closes the dialog
  // once its request succeeds.
  const props = defineProps<{
    title: string;
    description?: string;
    action: string;
    destructive?: boolean;
    pending?: boolean;
    failure?: ApiFailure | undefined;
  }>();
  const emit = defineEmits<{ confirm: [] }>();
  const open = defineModel<boolean>("open", { default: false });
</script>

<template>
  <AlertDialogRoot v-model:open="open">
    <AlertDialogTrigger v-if="$slots.default" as-child><slot /></AlertDialogTrigger>
    <UiAlertDialogContent>
      <AlertDialogTitle class="text-base font-semibold text-slate-950">{{ props.title }}</AlertDialogTitle>
      <AlertDialogDescription
        v-if="props.description || $slots.description"
        class="mt-2 text-[0.8125rem] leading-5 text-slate-600"
      >
        <slot name="description">{{ props.description }}</slot>
      </AlertDialogDescription>
      <div v-if="$slots.body" class="mt-4 space-y-3 text-[0.8125rem] text-slate-700"><slot name="body" /></div>
      <AppProblem v-if="props.failure" :failure="props.failure" class="mt-4" />
      <div class="mt-6 flex flex-col-reverse gap-2 sm:flex-row sm:justify-end">
        <AlertDialogCancel as-child><UiButton variant="outline">Cancel</UiButton></AlertDialogCancel>
        <!-- Not an AlertDialogAction: that is a DialogClose, which closes on every click, so a
             failure would never show. The caller closes the dialog once the request succeeds. -->
        <UiButton
          :variant="props.destructive ? 'destructive' : 'default'"
          :disabled="props.pending"
          @click="emit('confirm')"
        >
          <LoaderCircle v-if="props.pending" class="animate-spin" />
          {{ props.action }}
        </UiButton>
      </div>
    </UiAlertDialogContent>
  </AlertDialogRoot>
</template>
