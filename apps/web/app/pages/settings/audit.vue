<script setup lang="ts">
  import { ScrollText } from "@lucide/vue";
  import { AUDIT_ACTIONS, type AuditEvent, type AuditOutcome, type AuditQuery } from "@neotamia/ntacorn-contracts";
  import { useAction } from "~/lib/ops/action";
  import { SETTINGS_SECTIONS } from "~/lib/ops/settings";

  // The audit log (spec M4 2, GET /audit of lot V): most recent first, paged by event id
  // (`before`), filtered by action, actor, target and outcome. Events carry no secret by contract.
  useHead({ title: "Audit log" });

  const PAGE = 50;
  const route = useRoute();
  const router = useRouter();
  const text = (value: unknown) => (typeof value === "string" ? value : "");
  const filters = reactive({
    action: text(route.query.action),
    actor: text(route.query.actor),
    targetType: text(route.query.targetType),
    outcome: text(route.query.outcome) as AuditOutcome | "",
  });
  const ACTION_OPTIONS = [
    { value: "", label: "Any action" },
    ...AUDIT_ACTIONS.map(action => ({ value: action, label: action })),
  ];
  const OUTCOME_OPTIONS: { value: AuditOutcome | ""; label: string }[] = [
    { value: "", label: "Any outcome" },
    { value: "success", label: "success" },
    { value: "denied", label: "denied" },
    { value: "failure", label: "failure" },
  ];

  const events = ref<AuditEvent[]>([]);
  const cursor = ref<string>();
  const loaded = ref(false);
  const load = useAction();

  function query(before?: string): AuditQuery {
    return {
      limit: PAGE,
      ...(before ? { before } : {}),
      ...(filters.action ? { action: filters.action } : {}),
      ...(filters.actor.trim() ? { actor: filters.actor.trim() } : {}),
      ...(filters.targetType.trim() ? { targetType: filters.targetType.trim() } : {}),
      ...(filters.outcome ? { outcome: filters.outcome } : {}),
    };
  }

  async function fetchPage(reset: boolean) {
    const result = await load.run(api => api.api.v1.audit.get({ query: query(reset ? undefined : cursor.value) }));
    if (!result) return;
    events.value = reset ? result.items : [...events.value, ...result.items];
    cursor.value = result.nextCursor;
    loaded.value = true;
  }

  async function apply() {
    await router.replace({
      query: Object.fromEntries(
        Object.entries(filters).filter(([, value]) => typeof value === "string" && value.trim())
      ),
    });
    await fetchPage(true);
  }
  function clear() {
    Object.assign(filters, { action: "", actor: "", targetType: "", outcome: "" });
    void apply();
  }
  onMounted(() => fetchPage(true));

  const OUTCOME_CLASSES: Record<AuditOutcome, string> = {
    success: "text-emerald-800",
    denied: "text-amber-900",
    failure: "text-red-800",
  };
  const actorLabel = (event: AuditEvent) =>
    event.actor.kind === "anonymous" ? "anonymous" : `${event.actor.subject} (${event.actor.kind})`;
  const dataLabel = (event: AuditEvent) =>
    Object.entries(event.data ?? {})
      .map(([key, value]) => `${key}=${String(value)}`)
      .join(" ");
</script>

<template>
  <div class="space-y-6">
    <AppPageHeader title="Settings">
      <span>Authentication and sensitive actions, most recent first</span>
    </AppPageHeader>
    <OpsSectionNav label="Settings" :links="SETTINGS_SECTIONS" />

    <form
      class="grid gap-3 rounded-lg border border-slate-200 bg-white px-4 py-3.5 sm:grid-cols-2 lg:grid-cols-[repeat(4,minmax(0,1fr))_auto]"
      aria-label="Filters"
      @submit.prevent="apply"
    >
      <OpsField id="audit-action" label="Action">
        <OpsSelect id="audit-action" v-model="filters.action" :options="ACTION_OPTIONS" />
      </OpsField>
      <OpsField id="audit-actor" label="Actor">
        <UiInput id="audit-actor" v-model="filters.actor" class="h-9 text-sm" placeholder="subject or user id" />
      </OpsField>
      <OpsField id="audit-target" label="Target type">
        <UiInput id="audit-target" v-model="filters.targetType" class="h-9 text-sm" placeholder="Resource" />
      </OpsField>
      <OpsField id="audit-outcome" label="Outcome">
        <OpsSelect id="audit-outcome" v-model="filters.outcome" :options="OUTCOME_OPTIONS" />
      </OpsField>
      <div class="flex items-end gap-2">
        <UiButton type="submit" :disabled="load.pending.value">Filter</UiButton>
        <UiButton type="button" variant="ghost" @click="clear">Clear</UiButton>
      </div>
    </form>

    <AppPanel>
      <AppListSkeleton v-if="!loaded && load.pending.value" :rows="4" />
      <div v-else-if="!loaded && load.failure.value" class="px-4 py-4">
        <OpsFormError :failure="load.failure.value" />
      </div>
      <AppEmptyState v-else-if="loaded && events.length === 0" :icon="ScrollText" title="No events">
        Nothing matches these filters.
      </AppEmptyState>
      <template v-else>
        <div
          class="hidden grid-cols-[10rem_minmax(0,1fr)_minmax(0,1fr)_minmax(0,1fr)_6rem] gap-x-4 border-b border-slate-100 px-4 py-2 text-xs font-medium text-slate-500 lg:grid"
        >
          <span>When</span><span>Action</span><span>Actor</span><span>Target</span><span>Outcome</span>
        </div>
        <ol class="divide-y divide-slate-100" aria-label="Audit events">
          <li
            v-for="event in events"
            :key="event.id"
            class="grid gap-x-4 gap-y-1 px-4 py-2.5 text-[0.8125rem] lg:grid-cols-[10rem_minmax(0,1fr)_minmax(0,1fr)_minmax(0,1fr)_6rem] lg:items-baseline"
          >
            <span class="text-xs text-slate-600"><AppTime :value="event.at" absolute /></span>
            <div class="min-w-0">
              <span class="font-mono text-xs font-medium text-slate-950">{{ event.action }}</span>
              <p v-if="event.data" class="truncate font-mono text-[0.6875rem] text-slate-500" :title="dataLabel(event)">
                {{ dataLabel(event) }}
              </p>
            </div>
            <span class="min-w-0 truncate text-xs text-slate-700" :title="actorLabel(event)">
              {{ actorLabel(event) }}<span v-if="event.ip" class="text-slate-500"> from {{ event.ip }}</span>
            </span>
            <span class="min-w-0 truncate font-mono text-xs text-slate-700">
              <template v-if="event.target">{{ event.target.type }} {{ event.target.id?.slice(0, 8) ?? "" }}</template>
              <template v-else>-</template>
            </span>
            <span :class="['text-xs font-medium', OUTCOME_CLASSES[event.outcome]]">{{ event.outcome }}</span>
          </li>
        </ol>
        <div class="flex items-center justify-between gap-3 border-t border-slate-100 px-4 py-3">
          <span class="text-xs text-slate-500">{{ events.length }} {{ events.length === 1 ? "event" : "events" }}</span>
          <UiButton v-if="cursor" variant="outline" size="sm" :disabled="load.pending.value" @click="fetchPage(false)"
            >Load older</UiButton
          >
        </div>
        <div v-if="load.failure.value" class="px-4 pb-3"><OpsFormError :failure="load.failure.value" /></div>
      </template>
    </AppPanel>
  </div>
</template>
