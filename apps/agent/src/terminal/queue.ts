/**
 * Bytes pushed by a socket, read once as an async iterable. A consumer that stops reading
 * (`return`) ends the queue; chunks pushed after the end are dropped.
 */
export interface ByteQueue extends AsyncIterable<Uint8Array> {
  push(chunk: Uint8Array): void;
  end(): void;
}

export function createByteQueue(): ByteQueue {
  const chunks: Uint8Array[] = [];
  let ended = false;
  let wake: (() => void) | undefined;
  const notify = () => {
    wake?.();
    wake = undefined;
  };

  return {
    push(chunk) {
      if (ended || chunk.length === 0) return;
      chunks.push(chunk);
      notify();
    },
    end() {
      ended = true;
      notify();
    },
    async *[Symbol.asyncIterator]() {
      try {
        for (;;) {
          const next = chunks.shift();
          if (next) {
            yield next;
            continue;
          }
          if (ended) return;
          // oxlint-disable-next-line no-await-in-loop -- waits for the next chunk
          await new Promise<void>(resolve => (wake = resolve));
        }
      } finally {
        ended = true;
        chunks.length = 0;
      }
    },
  };
}
