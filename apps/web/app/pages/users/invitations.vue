<script setup lang="ts">
  import { MailPlus, Trash2 } from "@lucide/vue";
  import type {
    CreateInvitationResult,
    Invitation,
    OrganizationRole,
    PrincipalProjectRole,
  } from "@neotamia/ntacorn-contracts";
  import { useAction } from "~/lib/ops/action";
  import {
    ORGANIZATION_ROLE_HINTS,
    ORGANIZATION_ROLE_OPTIONS,
    USER_SECTIONS,
    organizationRoleLabel,
  } from "~/lib/ops/users";

  // Invitations (spec M4 2, lot U's routes): the link is mailed, and shown once here so that an
  // instance without SMTP can hand it over. Accepted invitations stay listed with their date.
  useHead({ title: "Invitations" });

  const invitations = useApiData("invitations", api => api.api.v1.invitations.get());
  const projects = useApiData("projects", api => api.api.v1.projects.get());
  const canManage = useCan("manageUsers", "Invitation");
  const sorted = computed(() =>
    (invitations.data.value?.items ?? []).toSorted((a, b) => b.createdAt.getTime() - a.createdAt.getTime())
  );
  const now = ref(Date.now());
  const stateOf = (invitation: Invitation) =>
    invitation.acceptedAt ? "accepted" : invitation.expiresAt.getTime() <= now.value ? "expired" : "pending";

  const inviting = ref(false);
  const form = reactive({ email: "", role: "member" as OrganizationRole, projectRoles: [] as PrincipalProjectRole[] });
  const created = ref<CreateInvitationResult>();
  const invite = useAction();
  function openInvite() {
    Object.assign(form, { email: "", role: "member", projectRoles: [] });
    created.value = undefined;
    invite.reset();
    inviting.value = true;
  }
  async function submit() {
    const result = await invite.run(api =>
      api.api.v1.invitations.post({
        email: form.email.trim().toLowerCase(),
        role: form.role,
        ...(form.projectRoles.length > 0 ? { projectRoles: form.projectRoles } : {}),
      })
    );
    if (!result) return;
    created.value = result;
    void invitations.refresh();
  }
  watch(inviting, open => {
    if (!open) created.value = undefined;
  });

  const doomed = ref<Invitation>();
  const revoking = ref(false);
  const revocation = useAction();
  function openRevoke(invitation: Invitation) {
    doomed.value = invitation;
    revocation.reset();
    revoking.value = true;
  }
  async function revoke() {
    const invitationId = doomed.value?.id;
    if (!invitationId) return;
    if (!(await revocation.run(api => api.api.v1.invitations({ invitationId }).delete()))) return;
    revoking.value = false;
    void invitations.refresh();
  }
</script>

<template>
  <div class="space-y-6">
    <AppPageHeader title="Users">
      <span>Invitations are valid 7 days</span>
      <template #actions>
        <AppRefreshButton :pending="invitations.pending.value" @refresh="invitations.refresh()" />
        <UiButton v-if="canManage" size="sm" @click="openInvite"><MailPlus /> Invite</UiButton>
      </template>
    </AppPageHeader>
    <OpsSectionNav label="Users" :links="USER_SECTIONS" />

    <AppPanel>
      <AppListSkeleton v-if="invitations.loading.value" :rows="2" />
      <AppErrorState
        v-else-if="invitations.failure.value"
        :failure="invitations.failure.value"
        :retrying="invitations.pending.value"
        @retry="invitations.refresh()"
      />
      <AppEmptyState v-else-if="sorted.length === 0" :icon="MailPlus" title="No invitations">
        Invite someone by email; they choose their password or sign in with a provider.
      </AppEmptyState>
      <ul v-else class="divide-y divide-slate-100" aria-label="Invitations">
        <li
          v-for="invitation in sorted"
          :key="invitation.id"
          class="grid gap-x-6 gap-y-1.5 px-4 py-3 sm:grid-cols-[minmax(0,1fr)_7rem_9rem_auto] sm:items-center"
        >
          <div class="min-w-0">
            <p class="truncate font-medium text-slate-950">{{ invitation.email }}</p>
            <p class="text-xs text-slate-500">
              {{ organizationRoleLabel(invitation.role) }}
              <template v-if="invitation.projectRoles.length">
                , {{ invitation.projectRoles.length }} project
                {{ invitation.projectRoles.length === 1 ? "role" : "roles" }}</template
              >
            </p>
          </div>
          <span class="text-xs text-slate-700">{{ stateOf(invitation) }}</span>
          <span class="text-xs text-slate-600">
            <template v-if="invitation.acceptedAt">accepted <AppTime :value="invitation.acceptedAt" /></template>
            <template v-else>expires <AppTime :value="invitation.expiresAt" /></template>
          </span>
          <UiButton
            v-if="canManage && stateOf(invitation) === 'pending'"
            variant="danger"
            size="sm"
            :aria-label="`Revoke the invitation of ${invitation.email}`"
            @click="openRevoke(invitation)"
            ><Trash2 /> Revoke</UiButton
          >
        </li>
      </ul>
    </AppPanel>

    <OpsDialog
      v-model:open="inviting"
      :title="created ? `Invitation for ${created.invitation.email}` : 'Invite someone'"
      :description="created ? 'The link was mailed; share it yourself if mail is not set up.' : undefined"
    >
      <div v-if="created" class="space-y-3">
        <OpsOneTimeSecret label="Invitation link" :value="created.acceptUrl" />
        <p class="text-xs text-slate-600">Valid until <AppTime :value="created.invitation.expiresAt" absolute />.</p>
      </div>
      <form v-else id="invite" class="space-y-4" @submit.prevent="submit">
        <OpsField id="invite-email" label="Email">
          <UiInput id="invite-email" v-model="form.email" type="email" required :maxlength="254" />
        </OpsField>
        <OpsField id="invite-role" label="Organization role" :hint="ORGANIZATION_ROLE_HINTS[form.role]">
          <OpsSelect id="invite-role" v-model="form.role" :options="ORGANIZATION_ROLE_OPTIONS" />
        </OpsField>
        <fieldset v-if="form.role === 'member'" class="space-y-2">
          <legend class="text-[0.8125rem] font-medium text-slate-800">Project roles</legend>
          <OpsProjectRolesEditor
            v-model="form.projectRoles"
            id-prefix="invite"
            :projects="projects.data.value?.items ?? []"
          />
        </fieldset>
        <OpsFormError :failure="invite.failure.value" />
      </form>
      <template #footer>
        <UiButton v-if="created" variant="outline" @click="inviting = false">Done</UiButton>
        <template v-else>
          <UiButton variant="outline" @click="inviting = false">Cancel</UiButton>
          <UiButton type="submit" form="invite" :disabled="invite.pending.value">Send invitation</UiButton>
        </template>
      </template>
    </OpsDialog>

    <OpsConfirmDialog
      v-model:open="revoking"
      :title="`Revoke the invitation of ${doomed?.email ?? ''}?`"
      confirm-label="Revoke invitation"
      :pending="revocation.pending.value"
      :failure="revocation.failure.value"
      @confirm="revoke"
    >
      Its link stops working at once.
    </OpsConfirmDialog>
  </div>
</template>
