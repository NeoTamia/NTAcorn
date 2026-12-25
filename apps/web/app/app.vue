<script setup lang="ts">
  useHead({ titleTemplate: title => (title ? `${title} | NTAcorn` : "NTAcorn") });
</script>

<template>
  <NuxtRouteAnnouncer />
  <NuxtLayout>
    <NuxtPage />
  </NuxtLayout>
</template>
