<script setup lang="ts">
  import { LoaderCircle } from "@lucide/vue";
  import {
    AlertDialogAction,
    AlertDialogCancel,
    AlertDialogDescription,
    AlertDialogRoot,
    AlertDialogTitle,
    AlertDialogTrigger,
  } from "reka-ui";
  import type { ApiFailure } from "~/lib/api-error";

  // Confirmation of an action that changes what runs (stop, rollback, restart, removal). The trigger
  // goes in the default slot; `confirm` returns whether the dialog may close.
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

  function onConfirm(event: Event) {
    // The caller closes the dialog once the request succeeds; a failure stays visible inside.
    event.preventDefault();
    emit("confirm");
  }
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
      <AppProblem v-if="props.failure" :failure="props.failure" class="mt-4" />
      <div class="mt-6 flex flex-col-reverse gap-2 sm:flex-row sm:justify-end">
        <AlertDialogCancel as-child><UiButton variant="outline">Cancel</UiButton></AlertDialogCancel>
        <AlertDialogAction as-child @click="onConfirm">
          <UiButton :variant="props.destructive ? 'destructive' : 'default'" :disabled="props.pending">
            <LoaderCircle v-if="props.pending" class="animate-spin" />
            {{ props.action }}
          </UiButton>
        </AlertDialogAction>
      </div>
    </UiAlertDialogContent>
  </AlertDialogRoot>
</template>
