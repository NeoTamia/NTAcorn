<script setup lang="ts">
  import { RotateCw } from "@lucide/vue";
  import { TERMINAL_DEFAULT_SIZE, type TerminalServerMessage } from "@neotamia/ntacorn-contracts";
  import type { FitAddon } from "@xterm/addon-fit";
  import type { Terminal } from "@xterm/xterm";
  // oxlint-disable-next-line import/no-unassigned-import -- xterm's stylesheet
  import "@xterm/xterm/css/xterm.css";
  import { useAction } from "~/lib/ops/action";

  // Browser terminal of a resource (M4-E, NTA-30) on xterm.js: a short signed session from
  // POST /resources/:id/terminal, then the API's WebSocket. The token goes in the first frame, never
  // in the URL. Output arrives as binary frames, written as they come; nothing is kept once closed.
  // Escape belongs to the shell (vi, less): it never reaches the dialog around the terminal.
  const props = defineProps<{ resourceId: string; resourceName: string; service?: string }>();
  const emit = defineEmits<{ closed: [reason: string] }>();

  const config = useRuntimeConfig();
  const host = ref<HTMLElement>();
  const status = ref<"connecting" | "open" | "closed">("connecting");
  const message = ref("Opening a session...");
  const screenReader = ref(false);
  const session = useAction();

  let terminal: Terminal | undefined;
  let fit: FitAddon | undefined;
  let socket: WebSocket | undefined;
  let observer: ResizeObserver | undefined;

  const REASONS: Record<string, string> = {
    exited: "The shell exited.",
    idle: "Closed after 15 minutes without input.",
    closed: "Session closed.",
    expired: "The session expired before it opened.",
    denied: "Your role does not allow a terminal here.",
    error: "The terminal failed.",
  };

  /** The shell's terminal-* colours (main.css), dark in both themes. */
  function terminalTheme() {
    const style = getComputedStyle(document.documentElement);
    const color = (name: string, fallback: string) =>
      style.getPropertyValue(`--color-terminal-${name}`).trim() || fallback;
    const foreground = color("fg", "#e2e8f0");
    return {
      background: color("bg", "#0f172a"),
      foreground,
      cursor: foreground,
      selectionBackground: color("hover", "#1e293b"),
    };
  }

  function send(frame: object): void {
    if (socket?.readyState === WebSocket.OPEN) socket.send(JSON.stringify(frame));
  }

  function size() {
    return { cols: terminal?.cols ?? TERMINAL_DEFAULT_SIZE.cols, rows: terminal?.rows ?? TERMINAL_DEFAULT_SIZE.rows };
  }

  async function connect(): Promise<void> {
    socket?.close();
    status.value = "connecting";
    message.value = "Opening a session...";
    terminal?.reset();
    const created = await session.run(api =>
      api.api.v1.resources({ resourceId: props.resourceId }).terminal.post({
        ...size(),
        ...(props.service ? { service: props.service } : {}),
      })
    );
    if (!created) {
      status.value = "closed";
      message.value = session.failure.value?.title ?? "The session could not be opened.";
      return;
    }
    const url = new URL(created.path, config.public.apiBaseUrl);
    url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
    const ws = new WebSocket(url);
    ws.binaryType = "arraybuffer";
    socket = ws;
    ws.addEventListener("open", () => ws.send(JSON.stringify({ type: "open", token: created.token, ...size() })));
    ws.addEventListener("message", event => {
      if (typeof event.data !== "string") {
        terminal?.write(new Uint8Array(event.data as ArrayBuffer));
        return;
      }
      let frame: TerminalServerMessage;
      try {
        frame = JSON.parse(event.data) as TerminalServerMessage;
      } catch {
        return;
      }
      if (frame.type === "ready") {
        status.value = "open";
        message.value = `Connected to ${props.resourceName}.`;
        terminal?.focus();
      } else {
        status.value = "closed";
        const exit = frame.exitCode === undefined ? "" : ` Exit code ${frame.exitCode}.`;
        message.value = `${frame.message ?? REASONS[frame.reason] ?? "Session closed."}${exit}`;
        emit("closed", frame.reason);
      }
    });
    ws.addEventListener("close", () => {
      if (socket !== ws) return;
      if (status.value !== "closed") {
        status.value = "closed";
        message.value = "The connection was lost.";
      }
    });
  }

  onMounted(async () => {
    const [{ Terminal }, { FitAddon }] = await Promise.all([import("@xterm/xterm"), import("@xterm/addon-fit")]);
    if (!host.value) return;
    terminal = new Terminal({
      cursorBlink: true,
      convertEol: false,
      fontFamily: "ui-monospace, SFMono-Regular, Menlo, Consolas, monospace",
      fontSize: 13,
      scrollback: 5000,
      theme: terminalTheme(),
    });
    fit = new FitAddon();
    terminal.loadAddon(fit);
    terminal.open(host.value);
    fit.fit();
    terminal.onData(data => {
      if (status.value === "open") send({ type: "input", data });
    });
    terminal.onResize(({ cols, rows }) => send({ type: "resize", cols, rows }));
    observer = new ResizeObserver(() => fit?.fit());
    observer.observe(host.value);
    await connect();
  });

  watch(screenReader, on => {
    if (terminal) terminal.options.screenReaderMode = on;
  });

  onBeforeUnmount(() => {
    observer?.disconnect();
    const ws = socket;
    socket = undefined;
    ws?.close();
    terminal?.dispose();
  });
</script>

<template>
  <div class="space-y-2">
    <div class="flex flex-wrap items-center justify-between gap-2">
      <p role="status" aria-live="polite" class="text-[0.8125rem] text-slate-700" data-testid="terminal-status">
        <span
          aria-hidden="true"
          :class="[
            'mr-1.5 inline-block size-2 rounded-full',
            status === 'open' ? 'bg-emerald-500' : status === 'connecting' ? 'bg-sky-500' : 'bg-slate-400',
          ]"
        />{{ message }}
      </p>
      <div class="flex items-center gap-3">
        <label class="flex items-center gap-1.5 text-xs text-slate-600">
          <input v-model="screenReader" type="checkbox" class="size-4 accent-slate-900" />
          Screen reader mode
        </label>
        <UiButton v-if="status === 'closed'" variant="outline" size="sm" @click="connect"
          ><RotateCw /> Reconnect</UiButton
        >
      </div>
    </div>
    <div
      ref="host"
      class="h-[60vh] min-h-64 overflow-hidden rounded-md bg-terminal-bg p-2"
      :aria-label="`Terminal of ${resourceName}`"
      role="group"
      data-testid="terminal"
      @keydown.escape.stop
    />
  </div>
</template>
