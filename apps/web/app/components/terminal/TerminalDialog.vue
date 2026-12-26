<script setup lang="ts">
  // The terminal of a resource in a dialog, for the palette and any page that offers one. The
  // session lives while the dialog is open: closing it closes the WebSocket.
  defineProps<{ resourceId: string; resourceName: string; where?: string }>();
  const open = defineModel<boolean>("open", { default: false });
</script>

<template>
  <UiDialog
    v-model:open="open"
    :title="`Terminal: ${resourceName}`"
    :description="where ? `${where}. Closed after 15 minutes without input.` : 'Closed after 15 minutes without input.'"
    class="max-w-5xl"
    :dismiss-on-escape="false"
  >
    <TerminalResourceTerminal v-if="open" :resource-id="resourceId" :resource-name="resourceName" />
  </UiDialog>
</template>
