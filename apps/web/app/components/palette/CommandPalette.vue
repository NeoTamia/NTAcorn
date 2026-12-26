<script setup lang="ts">
  import {
    ArrowRight,
    Box,
    CornerDownLeft,
    FileText,
    FolderKanban,
    Layers,
    Play,
    RotateCw,
    Search,
    Server,
    SquareTerminal,
  } from "@lucide/vue";
  import { unwrap } from "@neotamia/ntacorn-api-client";
  import type { Server as ServerRecord } from "@neotamia/ntacorn-contracts";
  import { DialogContent, DialogDescription, DialogOverlay, DialogPortal, DialogRoot, DialogTitle } from "reka-ui";
  import type { Component } from "vue";
  import { loadCatalog, type Catalog, type CatalogEntry } from "~/lib/ops/catalog";
  import {
    buildCommands,
    filterCommands,
    groupCommands,
    type Can,
    type Command,
    type CommandGroup,
    type ResourceAction,
  } from "~/lib/ops/palette";

  // Command palette (NTA-53), opened with Cmd+K or Ctrl+K anywhere, or by the shell's search
  // button (useCommandPalette). A combobox over a listbox (WAI-ARIA APG): the focus stays in the
  // input, the arrows move the active option (aria-activedescendant), Enter runs it, Escape
  // closes. Deploy and restart ask for a second Enter. The catalog is loaded on open.
  // The shell (lot W) shows its search button once the palette is available, and toggles `open`.
  const palette = useCommandPalette();
  const open = palette.open;
  const query = ref("");
  const active = ref(0);
  const catalog = ref<Catalog>();
  const servers = ref<ServerRecord[]>();
  const loading = ref(false);
  const loadFailed = ref(false);
  const confirming = ref<{ action: ResourceAction; entry: CatalogEntry }>();
  const announcement = ref("");
  const terminal = ref<CatalogEntry>();
  const terminalOpen = ref(false);
  // Deploy and restart: the palette shows the failure of the last one.
  const deploy = useMutation((api, resourceId: string) =>
    api.api.v1.resources({ resourceId }).deployments.post({ trigger: "manual" })
  );
  const restart = useMutation((api, resourceId: string) => api.api.v1.resources({ resourceId }).restart.post());
  const actionFailure = computed(() => deploy.failure.value ?? restart.failure.value);
  function resetActions() {
    deploy.reset();
    restart.reset();
  }
  const input = useTemplateRef<HTMLInputElement>("input");
  function focusInput(event: Event) {
    event.preventDefault();
    input.value?.focus();
  }

  // The ability of lot V, read while the commands are built: they follow it as it loads.
  const ability = useAbility();
  const can: Can = (capability, subject) => ability.can(capability, subject);
  const commands = computed(() => buildCommands({ catalog: catalog.value, servers: servers.value, can }));
  const matches = computed(() => filterCommands(commands.value, query.value));
  const sections = computed(() => groupCommands(matches.value));
  const flat = computed(() => sections.value.flatMap(section => section.commands));
  const activeCommand = computed(() => flat.value[active.value]);
  const optionId = (command: Command) => `palette-option-${command.id.replace(/[^a-zA-Z0-9_-]/g, "-")}`;

  const GROUP_ICONS: Record<CommandGroup, Component> = {
    Actions: ArrowRight,
    Pages: FileText,
    Projects: FolderKanban,
    Environments: Layers,
    Resources: Box,
    Servers: Server,
  };
  const ACTION_ICONS: Record<ResourceAction, Component> = { deploy: Play, restart: RotateCw, terminal: SquareTerminal };
  const iconOf = (command: Command) =>
    command.target.kind === "action" ? ACTION_ICONS[command.target.action] : GROUP_ICONS[command.group];

  async function load() {
    loading.value = true;
    loadFailed.value = false;
    try {
      const api = useApi();
      const [loadedCatalog, loadedServers] = await Promise.allSettled([
        loadCatalog(api),
        unwrap(api.api.v1.servers.get()).then(list => list.items),
      ]);
      if (loadedCatalog.status === "fulfilled") catalog.value = loadedCatalog.value;
      if (loadedServers.status === "fulfilled") servers.value = loadedServers.value;
      loadFailed.value = loadedCatalog.status === "rejected";
    } finally {
      loading.value = false;
    }
  }

  watch(open, value => {
    if (!value) return;
    query.value = "";
    active.value = 0;
    confirming.value = undefined;
    announcement.value = "";
    resetActions();
    void load();
  });
  watch(query, () => {
    active.value = 0;
    confirming.value = undefined;
  });
  watch(
    () => flat.value.length,
    count => {
      if (active.value >= count) active.value = Math.max(0, count - 1);
    }
  );

  function onGlobalKeydown(event: KeyboardEvent) {
    if ((event.metaKey || event.ctrlKey) && !event.altKey && event.key.toLowerCase() === "k") {
      event.preventDefault();
      open.value = !open.value;
    }
  }
  onMounted(() => {
    palette.available.value = true;
    window.addEventListener("keydown", onGlobalKeydown);
  });
  onBeforeUnmount(() => {
    palette.available.value = false;
    window.removeEventListener("keydown", onGlobalKeydown);
  });

  function move(step: number) {
    const count = flat.value.length;
    if (count === 0) return;
    active.value = (active.value + step + count) % count;
    nextTick(() =>
      document.getElementById(optionId(flat.value[active.value] as Command))?.scrollIntoView({ block: "nearest" })
    );
  }

  async function run(target: { action: ResourceAction; entry: CatalogEntry }) {
    const resourceId = target.entry.resource.id;
    const name = target.entry.resource.name;
    resetActions();
    if (target.action === "deploy") {
      const deployment = await deploy.run(resourceId);
      if (deployment) announcement.value = `Deployment ${deployment.revision} of ${name} queued.`;
    } else {
      const done = await restart.run(resourceId);
      if (done) announcement.value = `${name} is restarting.`;
    }
    confirming.value = undefined;
  }

  async function choose(command: Command | undefined) {
    if (!command) return;
    const target = command.target;
    if (target.kind === "navigate") {
      open.value = false;
      await navigateTo(target.to);
      return;
    }
    if (target.action === "terminal") {
      terminal.value = target.entry;
      open.value = false;
      terminalOpen.value = true;
      return;
    }
    if (confirming.value?.entry.resource.id === target.entry.resource.id && confirming.value.action === target.action) {
      await run(confirming.value);
      return;
    }
    confirming.value = { action: target.action, entry: target.entry };
    announcement.value = "";
    resetActions();
  }

  function onKeydown(event: KeyboardEvent) {
    if (event.key === "ArrowDown") move(1);
    else if (event.key === "ArrowUp") move(-1);
    else if (event.key === "Home" && event.ctrlKey) active.value = 0;
    else if (event.key === "End" && event.ctrlKey) active.value = Math.max(0, flat.value.length - 1);
    else if (event.key === "Enter") void choose(activeCommand.value);
    else return;
    event.preventDefault();
  }

  /** Escape first cancels a pending confirmation, then closes. */
  function onEscape(event: KeyboardEvent) {
    if (!confirming.value) return;
    event.preventDefault();
    confirming.value = undefined;
  }

  const resultsLabel = computed(() => {
    if (loading.value && !catalog.value) return "Loading...";
    const count = flat.value.length;
    return `${count} ${count === 1 ? "result" : "results"}`;
  });
</script>

<template>
  <DialogRoot v-model:open="open">
    <DialogPortal>
      <DialogOverlay class="fixed inset-0 z-40 bg-slate-950/40" />
      <DialogContent
        class="fixed top-[10vh] left-1/2 z-50 flex max-h-[70vh] w-[calc(100vw-2rem)] max-w-xl -translate-x-1/2 flex-col overflow-hidden rounded-lg border border-slate-200 bg-white shadow-2xl focus:outline-none"
        data-testid="command-palette"
        @escape-key-down="onEscape"
        @open-auto-focus="focusInput"
      >
        <DialogTitle class="sr-only">Command palette</DialogTitle>
        <DialogDescription class="sr-only">
          Type to search projects, environments, resources, servers and pages. Arrow keys choose, Enter opens.
        </DialogDescription>
        <div class="flex items-center gap-2 border-b border-slate-200 px-3">
          <Search aria-hidden="true" class="size-4 shrink-0 text-slate-400" />
          <input
            ref="input"
            v-model="query"
            type="text"
            role="combobox"
            aria-label="Search commands"
            aria-expanded="true"
            aria-controls="palette-listbox"
            aria-autocomplete="list"
            :aria-activedescendant="activeCommand ? optionId(activeCommand) : undefined"
            autocomplete="off"
            spellcheck="false"
            placeholder="Go to a project, resource, server or page..."
            class="h-12 w-full bg-transparent text-[0.9375rem] text-slate-950 outline-none placeholder:text-slate-500"
            @keydown="onKeydown"
          />
          <kbd class="hidden rounded border border-slate-200 px-1.5 font-mono text-[0.6875rem] text-slate-500 sm:inline"
            >Esc</kbd
          >
        </div>

        <div
          v-if="confirming"
          role="alertdialog"
          aria-labelledby="palette-confirm"
          class="space-y-1 border-b border-amber-200 bg-amber-50 px-4 py-3 text-[0.8125rem] text-amber-950"
        >
          <p id="palette-confirm" class="font-medium">
            {{ confirming.action === "deploy" ? "Deploy" : "Restart" }} {{ confirming.entry.resource.name }} in
            {{ confirming.entry.project.name }} / {{ confirming.entry.environment.name }}?
          </p>
          <p class="flex items-center gap-1 text-xs">
            Press <CornerDownLeft aria-hidden="true" class="size-3.5" /><span class="sr-only">Enter</span> again to
            confirm, Escape to cancel.
          </p>
        </div>
        <div v-if="actionFailure" class="border-b border-slate-200 px-3 py-2">
          <OpsFormError :failure="actionFailure" />
        </div>

        <ul id="palette-listbox" role="listbox" aria-label="Commands" class="min-h-0 flex-1 overflow-y-auto py-1">
          <li v-for="section in sections" :key="section.group" role="presentation">
            <div
              :id="`palette-group-${section.group}`"
              role="presentation"
              class="px-3 pt-2 pb-1 text-[0.6875rem] font-medium text-slate-500"
            >
              {{ section.group }}
            </div>
            <ul role="group" :aria-labelledby="`palette-group-${section.group}`">
              <li
                v-for="command in section.commands"
                :id="optionId(command)"
                :key="command.id"
                role="option"
                :aria-selected="command === activeCommand"
                :class="[
                  'mx-1 flex cursor-pointer items-center gap-2.5 rounded-md px-2.5 py-2 text-[0.8125rem]',
                  command === activeCommand ? 'bg-slate-100 text-slate-950' : 'text-slate-700',
                ]"
                @mousemove="active = flat.indexOf(command)"
                @mousedown.prevent
                @click="choose(command)"
              >
                <component :is="iconOf(command)" aria-hidden="true" class="size-4 shrink-0 text-slate-400" />
                <span class="min-w-0 flex-1 truncate">
                  <span class="font-medium">{{ command.label }}</span>
                  <span v-if="command.hint" class="ml-2 text-xs text-slate-500">{{ command.hint }}</span>
                </span>
              </li>
            </ul>
          </li>
        </ul>
        <p v-if="flat.length === 0 && !loading" class="px-4 py-6 text-center text-[0.8125rem] text-slate-600">
          Nothing matches "{{ query }}".
        </p>

        <footer
          class="flex items-center justify-between gap-3 border-t border-slate-200 px-3 py-2 text-xs text-slate-500"
        >
          <span role="status" aria-live="polite" data-testid="palette-status">{{ announcement || resultsLabel }}</span>
          <span v-if="loadFailed" class="text-amber-800">The catalog could not be loaded: pages only.</span>
          <span class="hidden sm:inline">Arrows to move, Enter to open</span>
        </footer>
      </DialogContent>
    </DialogPortal>
  </DialogRoot>

  <TerminalDialog
    v-if="terminal"
    v-model:open="terminalOpen"
    :resource-id="terminal.resource.id"
    :resource-name="terminal.resource.name"
    :where="`${terminal.project.name} / ${terminal.environment.name}`"
  />
</template>
