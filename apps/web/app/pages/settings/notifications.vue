<script setup lang="ts">
  import { Bell, Plus, Send, Trash2 } from "@lucide/vue";
  import {
    NOTIFICATION_EVENTS,
    type CreateNotificationRule,
    type EnvironmentKind,
    type NotificationChannel,
    type NotificationChannelSettings,
    type NotificationEvent,
    type NotificationRule,
  } from "@neotamia/ntacorn-contracts";
  import { SETTINGS_SECTIONS } from "~/lib/ops/settings";

  // Notifications (NTA-71, NTA-43, M5-H): Apprise and Pushover channels, and the rules that send an
  // event to a channel, for the organization or one project. Credentials go in and never come back:
  // a channel shows its kind, its state and its last success or failure, and a test button.
  useHead({ title: "Notifications" });

  const channels = useApiData("notification-channels", api => api.api.v1["notification-channels"].get());
  const rules = useApiData("notification-rules", api => api.api.v1["notification-rules"].get());
  const projects = useApiData("projects", api => api.api.v1.projects.get());
  const canManage = useCan("manageInstance", "InstanceSettings");
  const { notify } = useToasts();

  const EVENT_LABELS: Record<NotificationEvent, string> = {
    "deployment.started": "Deployment started",
    "deployment.succeeded": "Deployment succeeded",
    "deployment.failed": "Deployment failed",
    "preview.ready": "Preview ready",
    "backup.failed": "Backup failed",
    "agent.disconnected": "Agent disconnected",
    "certificate.expiring": "Certificate expiring",
  };
  const channelName = (id: string) => channels.data.value?.items.find(channel => channel.id === id)?.name ?? id;
  const projectName = (id: string | undefined) =>
    id === undefined ? "Organization" : (projects.data.value?.items.find(project => project.id === id)?.slug ?? id);
  function filterLabel(rule: NotificationRule): string {
    const parts = [
      rule.filter.environmentKinds ? `${rule.filter.environmentKinds.join(" or ")} environments` : "",
      rule.filter.environmentIds ? `${rule.filter.environmentIds.length} environment(s)` : "",
      rule.filter.resourceIds ? `${rule.filter.resourceIds.length} resource(s)` : "",
      rule.filter.statuses ? `status ${rule.filter.statuses.join(", ")}` : "",
    ].filter(Boolean);
    return parts.length > 0 ? parts.join(", ") : "every environment";
  }

  // Channels.
  const KIND_OPTIONS = [
    { value: "apprise", label: "Apprise (apprise-api)" },
    { value: "pushover", label: "Pushover" },
  ] as const;
  const TARGET_OPTIONS = [
    { value: "key", label: "A stored configuration key" },
    { value: "urls", label: "Apprise URLs" },
  ] as const;
  const adding = ref(false);
  const channelForm = reactive({
    name: "",
    kind: "apprise" as "apprise" | "pushover",
    url: "",
    target: "key" as "key" | "urls",
    configKey: "",
    urls: "",
    tag: "",
    token: "",
    user: "",
    device: "",
    apiUrl: "",
  });
  const addChannel = useMutation(api =>
    api.api.v1["notification-channels"].post({ name: channelForm.name.trim(), settings: settingsOf() })
  );
  function openAddChannel() {
    Object.assign(channelForm, {
      name: "",
      kind: "apprise",
      url: "",
      target: "key",
      configKey: "",
      urls: "",
      tag: "",
      token: "",
      user: "",
      device: "",
      apiUrl: "",
    });
    addChannel.reset();
    adding.value = true;
  }
  // The credentials leave memory with the dialog.
  watch(adding, open => {
    if (!open) Object.assign(channelForm, { token: "", user: "", urls: "" });
  });
  const optional = (value: string) => value.trim() || undefined;
  function settingsOf(): NotificationChannelSettings {
    if (channelForm.kind === "pushover")
      return {
        kind: "pushover",
        token: channelForm.token.trim(),
        user: channelForm.user.trim(),
        ...(optional(channelForm.device) ? { device: channelForm.device.trim() } : {}),
        ...(optional(channelForm.apiUrl) ? { apiUrl: channelForm.apiUrl.trim() } : {}),
      };
    const urls = channelForm.urls
      .split("\n")
      .map(line => line.trim())
      .filter(Boolean);
    return {
      kind: "apprise",
      url: channelForm.url.trim(),
      ...(channelForm.target === "key" ? { configKey: channelForm.configKey.trim() } : { urls }),
      ...(optional(channelForm.tag) ? { tag: channelForm.tag.trim() } : {}),
    };
  }
  async function submitChannel() {
    const result = await addChannel.run();
    if (!result) return;
    adding.value = false;
    notify({ tone: "success", title: `Channel ${result.name} added`, description: "Send a test to check it." });
    void channels.refresh();
  }

  const testing = ref<string>();
  // Test and enable or disable: the panel shows the failure of the last one.
  const channelTest = useMutation((api, channel: NotificationChannel) =>
    api.api.v1["notification-channels"]({ channelId: channel.id }).test.post()
  );
  const channelToggle = useMutation((api, channel: NotificationChannel) =>
    api.api.v1["notification-channels"]({ channelId: channel.id }).patch({ enabled: !channel.enabled })
  );
  const channelFailure = computed(() => channelTest.failure.value ?? channelToggle.failure.value);
  async function test(channel: NotificationChannel) {
    testing.value = channel.id;
    channelToggle.reset();
    const result = await channelTest.run(channel);
    testing.value = undefined;
    if (result?.ok) notify({ tone: "success", title: `Test sent through ${channel.name}` });
    else if (result)
      notify({
        tone: "danger",
        title: `Test through ${channel.name} failed`,
        description: result.issues.map(entry => entry.message).join("; "),
      });
    void channels.refresh();
  }
  async function toggleChannel(channel: NotificationChannel) {
    channelTest.reset();
    if (await channelToggle.run(channel)) void channels.refresh();
  }

  const doomedChannel = ref<NotificationChannel>();
  const removingChannel = ref(false);
  const channelRemoval = useMutation((api, channelId: string) =>
    api.api.v1["notification-channels"]({ channelId }).delete()
  );
  function openRemoveChannel(channel: NotificationChannel) {
    doomedChannel.value = channel;
    channelRemoval.reset();
    removingChannel.value = true;
  }
  async function removeChannel() {
    const channelId = doomedChannel.value?.id;
    if (!channelId) return;
    if (!(await channelRemoval.run(channelId))) return;
    removingChannel.value = false;
    void channels.refresh();
    void rules.refresh();
  }

  // Rules.
  const ORGANIZATION = "organization";
  const addingRule = ref(false);
  const ruleForm = reactive({
    channelId: "",
    scope: ORGANIZATION,
    events: ["deployment.failed"] as NotificationEvent[],
    kinds: [] as EnvironmentKind[],
  });
  const channelOptions = computed(() =>
    (channels.data.value?.items ?? []).map(channel => ({ value: channel.id, label: channel.name }))
  );
  const scopeOptions = computed(() => [
    { value: ORGANIZATION, label: "The whole organization" },
    ...(projects.data.value?.items ?? []).map(project => ({ value: project.id, label: `Project ${project.slug}` })),
  ]);
  const addRule = useMutation((api, projectId: string | undefined, body: CreateNotificationRule) =>
    projectId
      ? api.api.v1.projects({ projectId })["notification-rules"].post(body)
      : api.api.v1["notification-rules"].post(body)
  );
  function openAddRule() {
    Object.assign(ruleForm, {
      channelId: channelOptions.value[0]?.value ?? "",
      scope: ORGANIZATION,
      events: ["deployment.failed"],
      kinds: [],
    });
    addRule.reset();
    addingRule.value = true;
  }
  async function submitRule() {
    const body: CreateNotificationRule = {
      channelId: ruleForm.channelId,
      events: ruleForm.events,
      ...(ruleForm.kinds.length > 0 ? { filter: { environmentKinds: ruleForm.kinds } } : {}),
    };
    const projectId = ruleForm.scope === ORGANIZATION ? undefined : ruleForm.scope;
    const result = await addRule.run(projectId, body);
    if (!result) return;
    addingRule.value = false;
    void rules.refresh();
  }

  // Enable or disable, remove: the panel shows the failure of the last one.
  const ruleToggle = useMutation((api, rule: NotificationRule) =>
    api.api.v1["notification-rules"]({ ruleId: rule.id }).patch({ enabled: !rule.enabled })
  );
  const ruleRemoval = useMutation((api, rule: NotificationRule) =>
    api.api.v1["notification-rules"]({ ruleId: rule.id }).delete()
  );
  const ruleFailure = computed(() => ruleToggle.failure.value ?? ruleRemoval.failure.value);
  async function toggleRule(rule: NotificationRule) {
    ruleRemoval.reset();
    if (await ruleToggle.run(rule)) void rules.refresh();
  }
  async function removeRule(rule: NotificationRule) {
    ruleToggle.reset();
    if (await ruleRemoval.run(rule)) void rules.refresh();
  }
</script>

<template>
  <div class="space-y-6">
    <AppPageHeader title="Settings">
      <span>Where NTAcorn sends deployment, preview, backup, server and certificate events</span>
      <template #actions>
        <AppRefreshButton
          :pending="channels.pending.value || rules.pending.value"
          @refresh="
            channels.refresh();
            rules.refresh();
          "
        />
      </template>
    </AppPageHeader>
    <OpsSectionNav label="Settings" :links="SETTINGS_SECTIONS" />

    <AppPanel
      title="Channels"
      description="Apprise (through apprise-api) and Pushover. Credentials are stored encrypted and never shown again."
    >
      <template v-if="canManage" #actions>
        <UiButton size="sm" @click="openAddChannel"><Plus /> Add channel</UiButton>
      </template>
      <AppListSkeleton v-if="channels.loading.value" :rows="2" />
      <AppErrorState
        v-else-if="channels.failure.value"
        :failure="channels.failure.value"
        :retrying="channels.pending.value"
        @retry="channels.refresh()"
      />
      <AppEmptyState
        v-else-if="(channels.data.value?.items.length ?? 0) === 0"
        :icon="Bell"
        title="No notification channel"
        command="acorn notify channel add <name> --kind pushover --token-file <file> --user-file <file>"
      >
        Add an Apprise or Pushover channel, then a rule that sends events to it.
      </AppEmptyState>
      <ul v-else class="divide-y divide-slate-100" aria-label="Notification channels">
        <li
          v-for="channel in channels.data.value?.items"
          :key="channel.id"
          class="grid gap-x-6 gap-y-1.5 px-4 py-3 md:grid-cols-[minmax(0,1fr)_minmax(0,1.2fr)_auto] md:items-center"
        >
          <div class="min-w-0">
            <p class="flex items-center gap-2 font-medium text-slate-950">
              {{ channel.name }}
              <UiBadge variant="outline">{{ channel.kind }}</UiBadge>
              <UiBadge v-if="!channel.enabled" variant="warning">disabled</UiBadge>
            </p>
            <p class="text-xs text-slate-600">
              <template v-if="channel.lastSentAt">last sent <AppTime :value="channel.lastSentAt" /></template>
              <template v-else>nothing sent yet</template>
            </p>
          </div>
          <p v-if="channel.lastFailedAt" class="min-w-0 text-xs text-red-800" role="status">
            Last failure <AppTime :value="channel.lastFailedAt" />: {{ channel.lastError ?? "unknown error" }}
          </p>
          <p v-else class="text-xs text-slate-500">No failure</p>
          <div v-if="canManage" class="flex flex-wrap gap-2">
            <UiButton
              variant="outline"
              size="sm"
              :disabled="testing === channel.id"
              :aria-label="`Test ${channel.name}`"
              @click="test(channel)"
              ><Send /> Test</UiButton
            >
            <UiButton variant="outline" size="sm" @click="toggleChannel(channel)">{{
              channel.enabled ? "Disable" : "Enable"
            }}</UiButton>
            <UiButton
              variant="danger"
              size="sm"
              :aria-label="`Remove ${channel.name}`"
              @click="openRemoveChannel(channel)"
              ><Trash2 /> Remove</UiButton
            >
          </div>
        </li>
      </ul>
      <div v-if="channelFailure" class="px-4 pb-3">
        <OpsFormError :failure="channelFailure" />
      </div>
    </AppPanel>

    <AppPanel
      title="Rules"
      description="An event, then a filter, then a channel. An identical notification goes out at most once every 10 minutes per channel."
    >
      <template v-if="canManage" #actions>
        <UiButton size="sm" :disabled="channelOptions.length === 0" @click="openAddRule"><Plus /> Add rule</UiButton>
      </template>
      <AppListSkeleton v-if="rules.loading.value" :rows="2" />
      <AppErrorState
        v-else-if="rules.failure.value"
        :failure="rules.failure.value"
        :retrying="rules.pending.value"
        @retry="rules.refresh()"
      />
      <AppEmptyState
        v-else-if="(rules.data.value?.items.length ?? 0) === 0"
        :icon="Bell"
        title="No notification rule"
        command="acorn notify rule add --channel <channel> --event deployment.failed"
      >
        Nothing is sent until a rule sends an event to a channel.
      </AppEmptyState>
      <ul v-else class="divide-y divide-slate-100" aria-label="Notification rules">
        <li
          v-for="rule in rules.data.value?.items"
          :key="rule.id"
          class="grid gap-x-6 gap-y-1.5 px-4 py-3 md:grid-cols-[minmax(0,1fr)_10rem_auto] md:items-center"
        >
          <div class="min-w-0">
            <p class="font-medium text-slate-950">
              {{ rule.events.map(event => EVENT_LABELS[event]).join(", ") }}
              <UiBadge v-if="!rule.enabled" variant="warning">disabled</UiBadge>
            </p>
            <p class="text-xs text-slate-600">
              {{ projectName(rule.projectId) }}, {{ filterLabel(rule) }}, to {{ channelName(rule.channelId) }}
            </p>
          </div>
          <span class="font-mono text-xs text-slate-500">{{ rule.id.slice(0, 8) }}</span>
          <div v-if="canManage" class="flex gap-2">
            <UiButton variant="outline" size="sm" @click="toggleRule(rule)">{{
              rule.enabled ? "Disable" : "Enable"
            }}</UiButton>
            <UiButton variant="danger" size="sm" aria-label="Remove rule" @click="removeRule(rule)"
              ><Trash2 /> Remove</UiButton
            >
          </div>
        </li>
      </ul>
      <div v-if="ruleFailure" class="px-4 pb-3">
        <OpsFormError :failure="ruleFailure" />
      </div>
    </AppPanel>

    <OpsDialog
      v-model:open="adding"
      title="Add a notification channel"
      description="Its credentials are stored encrypted and never shown again."
    >
      <form id="add-channel" class="space-y-4" @submit.prevent="submitChannel">
        <OpsField id="channel-name" label="Name">
          <UiInput id="channel-name" v-model="channelForm.name" required :maxlength="100" />
        </OpsField>
        <OpsField id="channel-kind" label="Kind">
          <OpsSelect id="channel-kind" v-model="channelForm.kind" :options="KIND_OPTIONS" />
        </OpsField>
        <template v-if="channelForm.kind === 'apprise'">
          <OpsField
            id="channel-url"
            label="apprise-api URL"
            hint="The apprise service of compose.production.yaml, or yours."
          >
            <UiInput id="channel-url" v-model="channelForm.url" type="url" required placeholder="http://apprise:8000" />
          </OpsField>
          <OpsField id="channel-target" label="Targets">
            <OpsSelect id="channel-target" v-model="channelForm.target" :options="TARGET_OPTIONS" />
          </OpsField>
          <OpsField v-if="channelForm.target === 'key'" id="channel-key" label="Configuration key">
            <UiInput id="channel-key" v-model="channelForm.configKey" required :maxlength="128" />
          </OpsField>
          <OpsField v-else id="channel-urls" label="Apprise URLs" hint="One per line. They hold credentials.">
            <UiTextarea id="channel-urls" v-model="channelForm.urls" :rows="3" />
          </OpsField>
          <OpsField id="channel-tag" label="Tag" optional>
            <UiInput id="channel-tag" v-model="channelForm.tag" :maxlength="128" />
          </OpsField>
        </template>
        <template v-else>
          <OpsField id="channel-token" label="Application token">
            <UiInput id="channel-token" v-model="channelForm.token" type="password" required />
          </OpsField>
          <OpsField id="channel-user" label="User or group key">
            <UiInput id="channel-user" v-model="channelForm.user" type="password" required />
          </OpsField>
          <OpsField id="channel-device" label="Device" optional>
            <UiInput id="channel-device" v-model="channelForm.device" :maxlength="128" />
          </OpsField>
          <OpsField id="channel-api" label="API URL" optional hint="Default https://api.pushover.net.">
            <UiInput id="channel-api" v-model="channelForm.apiUrl" type="url" />
          </OpsField>
        </template>
        <OpsFormError :failure="addChannel.failure.value" />
      </form>
      <template #footer>
        <UiButton variant="outline" @click="adding = false">Cancel</UiButton>
        <UiButton type="submit" form="add-channel" :disabled="addChannel.pending.value">Add channel</UiButton>
      </template>
    </OpsDialog>

    <OpsDialog
      v-model:open="addingRule"
      title="Add a notification rule"
      description="The events of the scope that pass the filter go to the channel."
    >
      <form id="add-rule" class="space-y-4" @submit.prevent="submitRule">
        <OpsField id="rule-channel" label="Channel">
          <OpsSelect id="rule-channel" v-model="ruleForm.channelId" :options="channelOptions" required />
        </OpsField>
        <OpsField id="rule-scope" label="Scope">
          <OpsSelect id="rule-scope" v-model="ruleForm.scope" :options="scopeOptions" />
        </OpsField>
        <fieldset class="space-y-2">
          <legend class="text-[0.8125rem] font-medium text-slate-800">Events</legend>
          <div class="grid gap-1.5 sm:grid-cols-2">
            <label
              v-for="event in NOTIFICATION_EVENTS"
              :key="event"
              class="flex items-center gap-2 text-xs text-slate-700"
            >
              <input v-model="ruleForm.events" type="checkbox" :value="event" class="size-4 accent-slate-900" />
              {{ EVENT_LABELS[event] }}
            </label>
          </div>
        </fieldset>
        <fieldset class="space-y-2">
          <legend class="text-[0.8125rem] font-medium text-slate-800">Environments</legend>
          <p class="text-xs text-slate-600">None checked: every environment.</p>
          <label class="flex items-center gap-2 text-xs text-slate-700">
            <input v-model="ruleForm.kinds" type="checkbox" value="permanent" class="size-4 accent-slate-900" />
            Permanent environments (production, staging...)
          </label>
          <label class="flex items-center gap-2 text-xs text-slate-700">
            <input v-model="ruleForm.kinds" type="checkbox" value="preview" class="size-4 accent-slate-900" />
            Previews
          </label>
        </fieldset>
        <OpsFormError :failure="addRule.failure.value" />
      </form>
      <template #footer>
        <UiButton variant="outline" @click="addingRule = false">Cancel</UiButton>
        <UiButton
          type="submit"
          form="add-rule"
          :disabled="addRule.pending.value || ruleForm.events.length === 0 || !ruleForm.channelId"
          >Add rule</UiButton
        >
      </template>
    </OpsDialog>

    <AppConfirm
      v-model:open="removingChannel"
      :title="`Remove ${doomedChannel?.name ?? 'this channel'}?`"
      description="Its rules are removed with it."
      action="Remove channel"
      destructive
      :pending="channelRemoval.pending.value"
      :failure="channelRemoval.failure.value"
      @confirm="removeChannel"
    />
  </div>
</template>
