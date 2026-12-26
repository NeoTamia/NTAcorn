<script setup lang="ts">
  import { LoaderCircle, RotateCw, Rocket, Square } from "@lucide/vue";
  import type { AuthzTarget, Resource } from "@neotamia/ntacorn-contracts";

  // Deploy, restart and stop (NTA-30), shown only when useCan allows them. Restart and stop act on
  // the running containers without a new revision, so they ask first.
  const props = defineProps<{ resource: Resource; subject: AuthzTarget }>();
  const emit = defineEmits<{ changed: [] }>();

  const canDeploy = useCan("deploy", () => props.subject);
  const { notify } = useToasts();

  const deploy = useMutation(api =>
    api.api.v1.resources({ resourceId: props.resource.id }).deployments.post({ trigger: "manual" })
  );
  const restart = useMutation(api => api.api.v1.resources({ resourceId: props.resource.id }).restart.post());
  const stop = useMutation(api => api.api.v1.resources({ resourceId: props.resource.id }).stop.post());
  const restartOpen = ref(false);
  const stopOpen = ref(false);

  const running = computed(() => props.resource.status === "running" || props.resource.status === "failed");

  async function runDeploy() {
    const deployment = await deploy.run();
    if (!deployment) {
      if (deploy.failure.value)
        notify({ tone: "danger", title: deploy.failure.value.title, description: deploy.failure.value.detail });
      return;
    }
    notify({
      tone: "success",
      title: `Revision ${deployment.revision} queued`,
      description: "Follow it in the deployment history.",
    });
    emit("changed");
  }

  async function runRestart() {
    if (!(await restart.run())) return;
    restartOpen.value = false;
    notify({
      tone: "success",
      title: "Restart requested",
      description: `${props.resource.name} restarts its containers.`,
    });
    emit("changed");
  }

  async function runStop() {
    if (!(await stop.run())) return;
    stopOpen.value = false;
    notify({
      tone: "info",
      title: "Stop requested",
      description: `${props.resource.name} stops; deploy to start it again.`,
    });
    emit("changed");
  }
</script>

<template>
  <div v-if="canDeploy" class="flex flex-wrap items-center gap-2">
    <AppConfirm
      v-if="running"
      v-model:open="stopOpen"
      title="Stop this resource?"
      :description="`The containers of ${resource.name} stop and its domains stop answering. The configuration and the history stay; a deployment starts it again.`"
      action="Stop"
      destructive
      :pending="stop.pending.value"
      :failure="stop.failure.value"
      @confirm="runStop"
    >
      <UiButton variant="outline" size="sm"><Square /> Stop</UiButton>
    </AppConfirm>
    <AppConfirm
      v-if="running"
      v-model:open="restartOpen"
      title="Restart this resource?"
      :description="`The containers of ${resource.name} restart with the active revision and its configuration. Pending changes are not applied.`"
      action="Restart"
      :pending="restart.pending.value"
      :failure="restart.failure.value"
      @confirm="runRestart"
    >
      <UiButton variant="outline" size="sm"><RotateCw /> Restart</UiButton>
    </AppConfirm>
    <UiButton size="sm" :disabled="deploy.pending.value" @click="runDeploy">
      <LoaderCircle v-if="deploy.pending.value" class="animate-spin" />
      <Rocket v-else />
      Deploy
    </UiButton>
  </div>
</template>
