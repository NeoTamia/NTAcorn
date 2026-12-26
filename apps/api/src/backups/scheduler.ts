import { AcornError } from "@neotamia/ntacorn-contracts";
import type { Logger } from "../logger";
import type { BackupEngine } from "./engine";

// The backup scheduler (M5-I): every `intervalMs` the control plane takes the policies whose
// `nextRunAt` is past and starts their run. Each occurrence is taken by compare-and-set on
// `nextRunAt`, so several API processes never run it twice, and a policy runs one backup at a time.

export interface BackupScheduler {
  start(): void;
  /** Stops the timer and waits for the tick in progress. */
  stop(): Promise<void>;
}

export function createBackupScheduler(options: {
  engine: Pick<BackupEngine, "tick">;
  intervalMs: number;
  log: Logger;
}): BackupScheduler {
  let timer: ReturnType<typeof setInterval> | undefined;
  let running: Promise<void> | undefined;
  const tick = () => {
    if (running) return;
    running = options.engine
      .tick()
      .then(started => {
        if (started.length > 0) options.log("info", "backup.scheduled", { count: started.length });
      })
      .catch(error =>
        options.log("warn", "backup.scheduler_failed", {
          errorCode: error instanceof AcornError ? error.code : "INTERNAL_ERROR",
        })
      )
      .finally(() => (running = undefined));
  };
  return {
    start() {
      if (timer) return;
      timer = setInterval(tick, options.intervalMs);
      timer.unref?.();
      tick();
    },
    async stop() {
      clearInterval(timer);
      timer = undefined;
      await running;
    },
  };
}
