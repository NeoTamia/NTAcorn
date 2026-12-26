<script setup lang="ts">
  import { Check } from "@lucide/vue";
  import { DropdownMenuItemIndicator, DropdownMenuRadioItem } from "reka-ui";

  const props = defineProps<{ value: string }>();
</script>

<template>
  <DropdownMenuRadioItem
    :value="props.value"
    class="relative flex cursor-default items-center gap-2 rounded-md py-1.5 pr-2 pl-7 text-sm text-slate-800 outline-none select-none data-[highlighted]:bg-slate-100 data-[highlighted]:text-slate-950 [&_svg]:size-4 [&_svg]:shrink-0"
  >
    <span class="absolute left-2 flex size-4 items-center justify-center">
      <DropdownMenuItemIndicator><Check aria-hidden="true" class="size-3.5" /></DropdownMenuItemIndicator>
    </span>
    <slot />
  </DropdownMenuRadioItem>
</template>
