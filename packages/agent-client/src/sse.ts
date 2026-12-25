// Server-sent events parser (WHATWG HTML, "Interpreting an event stream"): the agent serves its
// operation journals and logs this way. Lines end with CRLF, LF or CR, possibly split across
// chunks; `data` lines join with "\n"; `id` persists until changed; `retry` sets the reconnection
// delay; comments (`:`) are keep-alives, reported so a reader can reset its idle timer. An event cut
// by the end of the stream is dropped.

export type SseItem =
  | {
      type: "message";
      /** Last event ID seen so far (`id` of this event or of an earlier one). */
      id: string | undefined;
      /** `event` field, `message` by default. */
      event: string;
      data: string;
    }
  | { type: "retry"; retry: number }
  | { type: "comment"; text: string };

export class SseParser {
  private pending = "";
  private started = false;
  private data: string[] = [];
  private hasData = false;
  private event = "";
  private lastEventId: string | undefined;

  /** Parses a chunk of decoded text and returns the items it completes. */
  feed(chunk: string): SseItem[] {
    let text = this.pending + chunk;
    if (!this.started && text.length > 0) {
      this.started = true;
      if (text.startsWith("\uFEFF")) text = text.slice(1);
    }
    const items: SseItem[] = [];
    let start = 0;
    for (let index = 0; index < text.length; index++) {
      const char = text[index];
      if (char !== "\n" && char !== "\r") continue;
      // A CR at the end of the chunk may be the first half of a CRLF: wait for the next chunk.
      if (char === "\r" && index === text.length - 1) break;
      this.line(text.slice(start, index), items);
      if (char === "\r" && text[index + 1] === "\n") index++;
      start = index + 1;
    }
    this.pending = text.slice(start);
    return items;
  }

  /** End of the stream: a line held for a possible CRLF ends there; anything unterminated is dropped. */
  end(): SseItem[] {
    const items: SseItem[] = [];
    if (this.pending.endsWith("\r")) this.line(this.pending.slice(0, -1), items);
    this.pending = "";
    this.data = [];
    this.hasData = false;
    this.event = "";
    return items;
  }

  private line(line: string, items: SseItem[]): void {
    if (line === "") {
      if (this.hasData)
        items.push({
          type: "message",
          id: this.lastEventId,
          event: this.event || "message",
          data: this.data.join("\n"),
        });
      this.data = [];
      this.hasData = false;
      this.event = "";
      return;
    }
    if (line.startsWith(":")) {
      items.push({ type: "comment", text: line.slice(1).trimStart() });
      return;
    }
    const colon = line.indexOf(":");
    const field = colon === -1 ? line : line.slice(0, colon);
    let value = colon === -1 ? "" : line.slice(colon + 1);
    if (value.startsWith(" ")) value = value.slice(1);
    switch (field) {
      case "data":
        this.data.push(value);
        this.hasData = true;
        break;
      case "event":
        this.event = value;
        break;
      case "id":
        if (!value.includes("\0")) this.lastEventId = value;
        break;
      case "retry":
        if (/^\d+$/.test(value)) items.push({ type: "retry", retry: Number(value) });
        break;
      default:
        break;
    }
  }
}

/** Items of an event stream body, decoded as UTF-8 across chunk boundaries. */
export async function* readSse(body: ReadableStream<Uint8Array>): AsyncGenerator<SseItem, void, undefined> {
  const parser = new SseParser();
  const decoder = new TextDecoder();
  const reader = body.getReader();
  try {
    for (;;) {
      // oxlint-disable-next-line no-await-in-loop -- a stream is read one chunk after the other
      const { done, value } = await reader.read();
      if (done) break;
      yield* parser.feed(decoder.decode(value, { stream: true }));
    }
    yield* parser.feed(decoder.decode());
    yield* parser.end();
  } finally {
    await reader.cancel().catch(() => undefined);
  }
}
