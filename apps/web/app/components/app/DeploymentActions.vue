<script setup lang="ts">
  import { CircleStop, History } from "@lucide/vue";
  import type { AuthzTarget, Deployment } from "@neotamia/ntacorn-contracts";
  import { isDeploymentLive } from "~/lib/status";

  // Rollback to a past revision (its frozen configuration and image, no build) and cancellation of
  // a deployment in flight, behind useCan.
  const props = defineProps<{ deployment: Deployment; subject: AuthzTarget }>();
  const emit = defineEmits<{ changed: [deployment?: Deployment] }>();

  const canDeploy = useCan("deploy", () => props.subject);
  const { notify } = useToasts();
  const live = computed(() => isDeploymentLive(props.deployment.status));
  const canRollBack = computed(
    () =>
      !live.value &&
      props.deployment.artifact !== undefined &&
      (props.deployment.status === "superseded" || props.deployment.status === "stopped")
  );

  const rollback = useMutation(api => api.api.v1.deployments({ deploymentId: props.deployment.id }).rollback.post());
  const cancel = useMutation(api => api.api.v1.deployments({ deploymentId: props.deployment.id }).cancel.post());
  const rollbackOpen = ref(false);
  const cancelOpen = ref(false);

  async function runRollback() {
    const created = await rollback.run();
    if (!created) return;
    rollbackOpen.value = false;
    notify({ tone: "success", title: `Rollback queued as revision ${created.revision}` });
    emit("changed", created);
  }

  async function runCancel() {
    if (!(await cancel.run())) return;
    cancelOpen.value = false;
    notify({ tone: "info", title: "Cancellation requested", description: "The active revision keeps running." });
    emit("changed");
  }
</script>

<template>
  <div v-if="canDeploy && (live || canRollBack)" class="flex flex-wrap items-center gap-2">
    <AppConfirm
      v-if="live"
      v-model:open="cancelOpen"
      :title="`Cancel revision ${deployment.revision}?`"
      description="The deployment stops where it is. The revision running before it keeps serving."
      action="Cancel the deployment"
      destructive
      :pending="cancel.pending.value"
      :failure="cancel.failure.value"
      @confirm="runCancel"
    >
      <UiButton variant="outline" size="sm"><CircleStop /> Cancel</UiButton>
    </AppConfirm>
    <AppConfirm
      v-if="canRollBack"
      v-model:open="rollbackOpen"
      :title="`Roll back to revision ${deployment.revision}?`"
      description="A new revision starts from this one's image and frozen configuration, without a build. Variables changed since then are not applied."
      action="Roll back"
      :pending="rollback.pending.value"
      :failure="rollback.failure.value"
      @confirm="runRollback"
    >
      <UiButton variant="outline" size="sm"><History /> Roll back to this revision</UiButton>
    </AppConfirm>
  </div>
</template>
