import type { AcornEvents, EventName } from "@neotamia/ntacorn-contracts";

export type EventHandler<Name extends EventName> = (payload: AcornEvents[Name]) => void | Promise<void>;

export interface EventBus {
  /** Returns the unsubscribe function. */
  on<Name extends EventName>(name: Name, handler: EventHandler<Name>): () => void;
  /**
   * Calls the handlers in subscription order, one after the other. A failing handler never stops
   * the others nor the publisher: its error goes to `onError`.
   */
  emit<Name extends EventName>(name: Name, payload: AcornEvents[Name]): Promise<void>;
}

export function createEventBus(options: { onError?: (error: unknown, event: EventName) => void } = {}): EventBus {
  const handlers = new Map<EventName, EventHandler<never>[]>();
  return {
    on(name, handler) {
      // Lists are replaced, never mutated: an emit in progress keeps the subscribers it started with.
      handlers.set(name, [...(handlers.get(name) ?? []), handler as EventHandler<never>]);
      return () => {
        const current = handlers.get(name) ?? [];
        handlers.set(
          name,
          current.filter(entry => entry !== handler)
        );
      };
    },
    async emit(name, payload) {
      for (const handler of handlers.get(name) ?? []) {
        try {
          await (handler as EventHandler<typeof name>)(payload);
        } catch (error) {
          options.onError?.(error, name);
        }
      }
    },
  };
}
