<script setup lang="ts">
  import type { AuthzTarget, Capability } from "@neotamia/ntacorn-contracts";

  // Renders its content only when useCan allows the action, for actions inside lists (one subject each).
  const props = withDefaults(defineProps<{ subject: AuthzTarget; action?: Capability }>(), { action: "manage" });
  const allowed = useCan(
    () => props.action,
    () => props.subject
  );
</script>

<template>
  <slot v-if="allowed" />
</template>
