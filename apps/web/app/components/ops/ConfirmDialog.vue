<script setup lang="ts">
  import type { ApiFailure } from "~/lib/api-error";

  // Confirmation of a destructive action: the button names what happens, the failure stays in the
  // dialog so it can be retried.
  defineProps<{
    title: string;
    description?: string;
    confirmLabel: string;
    pending?: boolean;
    failure?: ApiFailure | undefined;
  }>();
  const open = defineModel<boolean>("open", { default: false });
  const emit = defineEmits<{ confirm: [] }>();
</script>

<template>
  <OpsDialog v-model:open="open" :title="title" :description="description">
    <div class="space-y-3 text-[0.8125rem] text-slate-700">
      <slot />
      <OpsFormError :failure="failure" />
    </div>
    <template #footer>
      <UiButton variant="outline" @click="open = false">Cancel</UiButton>
      <UiButton
        class="bg-red-700 text-white hover:bg-red-800"
        :disabled="pending"
        data-testid="confirm"
        @click="emit('confirm')"
        >{{ confirmLabel }}</UiButton
      >
    </template>
  </OpsDialog>
</template>
