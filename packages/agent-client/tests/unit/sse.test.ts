import { describe, expect, test } from "bun:test";
import { SseParser, readSse, type SseItem } from "@/sse";

function parseChunks(chunks: string[]): SseItem[] {
  const parser = new SseParser();
  return [...chunks.flatMap(chunk => parser.feed(chunk)), ...parser.end()];
}

const message = (data: string, id?: string, event = "message"): SseItem => ({ type: "message", id, event, data });

describe("server-sent events parser", () => {
  test("dispatches events on blank lines, with their id", () => {
    expect(parseChunks(['id: 1\ndata: {"seq":1}\n\nid: 2\ndata: {"seq":2}\n\n'])).toEqual([
      message('{"seq":1}', "1"),
      message('{"seq":2}', "2"),
    ]);
  });

  test("joins lines cut anywhere across chunks, CRLF included", () => {
    const text = 'id: 7\r\nevent: op\r\ndata: {"a":\r\ndata: 1}\r\n\r\n';
    for (let cut = 1; cut < text.length; cut++)
      expect(parseChunks([text.slice(0, cut), text.slice(cut)])).toEqual([message('{"a":\n1}', "7", "op")]);
    expect(parseChunks([...text])).toEqual([message('{"a":\n1}', "7", "op")]);
  });

  test("accepts CR alone as a line end", () => {
    expect(parseChunks(["data: a\r\rdata: b\r", "\r"])).toEqual([message("a"), message("b")]);
  });

  test("reports retry and comments, ignores unknown fields and an invalid retry", () => {
    expect(parseChunks([": keep-alive\nretry: 250\nretry: soon\nfoo: bar\ndata\n\n"])).toEqual([
      { type: "comment", text: "keep-alive" },
      { type: "retry", retry: 250 },
      message(""),
    ]);
  });

  test("keeps the last id for later events and ignores an id with NUL", () => {
    expect(parseChunks(["id: 3\ndata: a\n\ndata: b\n\nid: x\0y\ndata: c\n\n"])).toEqual([
      message("a", "3"),
      message("b", "3"),
      message("c", "3"),
    ]);
  });

  test("strips a leading BOM and a single space after the colon", () => {
    expect(parseChunks(["\uFEFFdata:  two spaces\n\n"])).toEqual([message(" two spaces")]);
  });

  test("drops an event cut by the end of the stream", () => {
    expect(parseChunks(["data: complete\n\ndata: cut"])).toEqual([message("complete")]);
    expect(parseChunks(["data: cut\n"])).toEqual([]);
  });

  test("decodes UTF-8 split between chunks", async () => {
    const bytes = new TextEncoder().encode("data: café ☕\n\n");
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        for (const byte of bytes) controller.enqueue(new Uint8Array([byte]));
        controller.close();
      },
    });
    const items = await Array.fromAsync(readSse(body));
    expect(items).toEqual([message("café ☕")]);
  });
});
