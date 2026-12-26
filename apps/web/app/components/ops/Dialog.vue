<script setup lang="ts">
  import type { HTMLAttributes } from "vue";

  // The operations pages' dialog: lot W's dialog parts (components/ui/dialog) with a title, an
  // optional description, a body and a footer of actions.
  defineProps<{ title: string; description?: string; class?: HTMLAttributes["class"] }>();
  const open = defineModel<boolean>("open", { default: false });
</script>

<template>
  <UiDialog v-model:open="open">
    <UiDialogContent :class="$props.class">
      <UiDialogHeader>
        <UiDialogTitle>{{ title }}</UiDialogTitle>
        <UiDialogDescription v-if="description">{{ description }}</UiDialogDescription>
      </UiDialogHeader>
      <slot />
      <UiDialogFooter v-if="$slots.footer"><slot name="footer" /></UiDialogFooter>
    </UiDialogContent>
  </UiDialog>
</template>
