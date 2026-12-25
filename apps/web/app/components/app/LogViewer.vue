<script setup lang="ts">
  import { toApiFailure, type ApiFailure } from "~/lib/api-error";
  import { toLogEntries, type LogEntry, type LogStream } from "~/lib/logs";

  const props = defineProps<{ deploymentId: string; live: boolean }>();

  const MAX_LINES = 5000;
  const STREAMS: { value: LogStream; label: string }[] = [
    { value: "build", label: "Build" },
    { value: "runtime", label: "Runtime" },
  ];

  const stream = ref<LogStream>("build");
  const lines = ref<LogEntry[]>([]);
  const failure = ref<ApiFailure>();
  const state = ref<"loading" | "streaming" | "done">("loading");
  const viewport = ref<HTMLElement>();
  let controller: AbortController | undefined;
  // Follow the tail unless the reader scrolled up.
  let pinned = true;

  const clock = new Intl.DateTimeFormat("en-GB", { hour: "2-digit", minute: "2-digit", second: "2-digit" });

  function isAsyncIterable(value: unknown): value is AsyncIterable<unknown> {
    return value !== null && typeof value === "object" && Symbol.asyncIterator in value;
  }

  async function append(entries: LogEntry[]) {
    if (entries.length === 0) return;
    const next = lines.value.concat(entries);
    lines.value = next.length > MAX_LINES ? next.slice(-MAX_LINES) : next;
    if (pinned) {
      await nextTick();
      viewport.value?.scrollTo({ top: viewport.value.scrollHeight });
    }
  }

  async function load() {
    controller?.abort();
    const current = new AbortController();
    controller = current;
    lines.value = [];
    failure.value = undefined;
    state.value = "loading";
    pinned = true;

    const follow = props.live;
    try {
      const { data, error } = await useApi()
        .api.v1.deployments({ deploymentId: props.deploymentId })
        .logs.get({
          query: { stream: stream.value, ...(follow ? { follow: true } : {}) },
          fetch: { signal: current.signal },
        });
      if (current.signal.aborted) return;
      if (error) {
        failure.value = toApiFailure(error);
        return;
      }
      if (isAsyncIterable(data)) {
        state.value = "streaming";
        for await (const event of data) {
          if (current.signal.aborted) return;
          await append(toLogEntries(event));
        }
      } else {
        await append(toLogEntries(data));
      }
    } catch (error) {
      if (!current.signal.aborted) failure.value = toApiFailure(error);
    } finally {
      if (controller === current) state.value = "done";
    }
  }

  function onScroll() {
    const element = viewport.value;
    if (element) pinned = element.scrollHeight - element.scrollTop - element.clientHeight < 24;
  }

  watch([stream, () => props.deploymentId], () => void load());
  // Reopen the stream without `follow` once the deployment settles, so the tail is complete.
  watch(
    () => props.live,
    (live, was) => {
      if (was && !live) void load();
    }
  );
  onMounted(() => void load());
  onBeforeUnmount(() => controller?.abort());
</script>

<template>
  <AppPanel title="Logs">
    <template #actions>
      <div
        role="radiogroup"
        aria-label="Log stream"
        class="inline-flex rounded-md border border-slate-300 bg-slate-50 p-0.5"
      >
        <button
          v-for="option in STREAMS"
          :key="option.value"
          type="button"
          role="radio"
          :aria-checked="stream === option.value"
          class="h-7 rounded px-2.5 text-xs font-medium text-slate-600 transition-colors duration-150 hover:text-slate-950 focus-visible:outline-2 focus-visible:outline-slate-900 aria-checked:bg-white aria-checked:text-slate-950 aria-checked:shadow-[0_1px_2px_rgb(15_23_42/0.08)]"
          @click="stream = option.value"
        >
          {{ option.label }}
        </button>
      </div>
    </template>

    <AppErrorState v-if="failure" :failure="failure" :retrying="state === 'loading'" @retry="load()" />
    <div
      v-else
      ref="viewport"
      role="log"
      :aria-busy="state === 'loading'"
      aria-label="Deployment logs"
      tabindex="0"
      class="max-h-[32rem] min-h-40 overflow-auto bg-slate-950 py-3 font-mono text-xs leading-5 text-slate-200 focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-sky-400"
      @scroll.passive="onScroll"
    >
      <p v-if="state === 'loading'" class="px-4 text-slate-400">Loading {{ stream }} logs</p>
      <p v-else-if="lines.length === 0" class="px-4 text-slate-400">
        {{ state === "streaming" ? "Waiting for output" : `No ${stream} output for this deployment.` }}
      </p>
      <div
        v-for="(entry, index) in lines"
        :key="index"
        class="grid grid-cols-[4.5rem_minmax(0,1fr)] gap-x-3 px-4 hover:bg-white/5"
      >
        <span class="text-slate-500 tabular-nums select-none">{{ entry.at ? clock.format(entry.at) : "" }}</span>
        <span :class="entry.stream === 'stderr' ? 'text-red-300' : ''" class="break-words whitespace-pre-wrap">
          <span v-if="entry.service" class="text-sky-300 select-none">{{ entry.service }} | </span>{{ entry.line }}
        </span>
      </div>
    </div>
  </AppPanel>
</template>
