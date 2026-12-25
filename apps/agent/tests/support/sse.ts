/** One server-sent event as the agent writes it. */
export interface SseEvent {
  id?: string;
  event?: string;
  data: unknown;
}

/** Reads a whole SSE body into its messages, keepalive comments dropped. */
export async function readSse(response: Response): Promise<SseEvent[]> {
  const text = await response.text();
  return text
    .split("\n\n")
    .filter(block => block.trim() && !block.startsWith(":"))
    .map(block => {
      const fields = Object.fromEntries(
        block.split("\n").map(line => [line.slice(0, line.indexOf(":")), line.slice(line.indexOf(":") + 2)])
      );
      return { ...fields, data: JSON.parse(fields.data ?? "null") };
    });
}
