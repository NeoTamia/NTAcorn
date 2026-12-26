<script setup lang="ts">
  import { DropdownMenuItem } from "reka-ui";
  import type { HTMLAttributes } from "vue";
  import { cn } from "~/lib/utils";

  const props = defineProps<{ class?: HTMLAttributes["class"]; disabled?: boolean }>();
  const emit = defineEmits<{ select: [event: Event] }>();
</script>

<template>
  <DropdownMenuItem
    :disabled="props.disabled"
    :class="
      cn(
        'flex cursor-default items-center gap-2 rounded-md px-2 py-1.5 text-sm text-slate-800 outline-none select-none data-[disabled]:opacity-50 data-[highlighted]:bg-slate-100 data-[highlighted]:text-slate-950 [&_svg]:size-4 [&_svg]:shrink-0 [&_svg]:text-slate-500',
        props.class
      )
    "
    @select="emit('select', $event)"
  >
    <slot />
  </DropdownMenuItem>
</template>
