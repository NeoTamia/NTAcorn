<script setup lang="ts" generic="T extends string">
  // Lot W's native select over a list of typed options.
  const props = defineProps<{
    id?: string;
    options: readonly { value: T; label: string }[];
    disabled?: boolean;
    required?: boolean;
  }>();
  const model = defineModel<T>({ required: true });
  const value = computed({
    get: () => model.value as string,
    set: next => (model.value = next as T),
  });
</script>

<template>
  <UiNativeSelect :id="props.id" v-model="value" :disabled="props.disabled" :required="props.required">
    <option v-for="option in options" :key="option.value" :value="option.value">{{ option.label }}</option>
  </UiNativeSelect>
</template>
