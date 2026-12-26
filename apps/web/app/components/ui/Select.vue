<script setup lang="ts" generic="T extends string">
  import type { HTMLAttributes } from "vue";
  import { cn } from "~/lib/utils";

  // Native select styled like UiInput: the platform picker stays accessible on every device. Added
  // by lot X as a new file: W owns components/ui and may restyle it.
  const props = defineProps<{
    id?: string;
    options: readonly { value: T; label: string }[];
    disabled?: boolean;
    required?: boolean;
    class?: HTMLAttributes["class"];
  }>();
  const model = defineModel<T>({ required: true });
</script>

<template>
  <select
    :id="props.id"
    v-model="model"
    :disabled="props.disabled"
    :required="props.required"
    :class="
      cn(
        'h-9 w-full rounded-md border border-slate-300 bg-white px-2.5 text-sm text-slate-950 outline-none transition-[border-color,box-shadow] focus:border-slate-700 focus:ring-2 focus:ring-slate-200 disabled:cursor-not-allowed disabled:bg-slate-100 disabled:text-slate-500',
        props.class
      )
    "
  >
    <option v-for="option in options" :key="option.value" :value="option.value">{{ option.label }}</option>
  </select>
</template>
