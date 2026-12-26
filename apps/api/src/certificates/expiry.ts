import {
  CERTIFICATE_EXPIRY_ALERT_DAYS,
  resolveTlsStrategy,
  type AcornEvents,
  type TlsDefaults,
  type TlsStrategy,
} from "@neotamia/ntacorn-contracts";
import type { EventBus } from "@neotamia/ntacorn-core";
import type { CertificateExpiryCandidate, Repositories } from "@neotamia/ntacorn-database";
import { errorFields, log as defaultLog, type Logger } from "../logger";

// Daily expiry alerts (lot AE, M5-L): at 30, 14, 7 and 1 days before `notAfter`
// (CERTIFICATE_EXPIRY_ALERT_DAYS), for the uploaded certificate of a `manual` domain and for what
// the probes of NTA-84 saw on an `auto_*` one. Each threshold of a certificate alerts once: the job
// claims it in `certificate_expiry_alerts`, then emits the bus event `certificate.expiring`. The
// notifications of lot AC follow that event (apps/api/src/notifications/subscriber.ts): rules,
// channels, retries and the burst guard are theirs. A renewed certificate has another notAfter,
// hence fresh thresholds.

const DAY_MS = 86_400_000;
/** Caddy's internal CA (`tls internal`, *.localhost) issues 12-hour leaves it renews itself. */
const INTERNAL_ISSUER = "Caddy Local Authority";
const AUTOMATIC: ReadonlySet<TlsStrategy> = new Set(["auto_http01", "auto_dns01", "wildcard_dns01"]);

/** Whole days left before `notAfter`, rounded up; 0 once expired. */
export function daysLeft(notAfter: Date, now: Date): number {
  return Math.max(0, Math.ceil((notAfter.getTime() - now.getTime()) / DAY_MS));
}

/**
 * The threshold an expiry falls under: the smallest one not below the days left (20 days left: 30;
 * 7: 7; expired: 1), or undefined beyond the largest. Skipped thresholds never alert late.
 */
export function expiryThreshold(
  days: number,
  thresholds: readonly number[] = CERTIFICATE_EXPIRY_ALERT_DAYS
): number | undefined {
  return thresholds.toSorted((a, b) => a - b).find(threshold => days <= threshold);
}

/** The certificate the domain serves under its strategy, or undefined when nothing is to watch. */
function expiryOf(candidate: CertificateExpiryCandidate, strategy: TlsStrategy): Date | undefined {
  if (strategy === "manual") return candidate.manual?.notAfter;
  if (!AUTOMATIC.has(strategy) || !candidate.probed) return undefined;
  const { status, issuer, notAfter } = candidate.probed;
  if (status !== "valid" && status !== "expired") return undefined;
  if (issuer?.includes(INTERNAL_ISSUER)) return undefined;
  return notAfter;
}

export interface CertificateExpiryAlert {
  domainId: string;
  thresholdDays: number;
  payload: AcornEvents["certificate.expiring"];
}

export interface CertificateExpiryJobOptions {
  repositories: Pick<Repositories, "certificateAlerts" | "environments" | "projects" | "instance">;
  /** Lot AC's subscriber turns `certificate.expiring` into notifications. */
  bus: EventBus;
  /** Default daily. */
  intervalMs?: number | undefined;
  now?: () => Date;
  log?: Logger | undefined;
}

export interface CertificateExpiryJob {
  /** Runs now, then every interval. */
  start(): void;
  stop(): Promise<void>;
  /** One pass: the alerts it sent. */
  run(): Promise<CertificateExpiryAlert[]>;
}

export function createCertificateExpiryJob(options: CertificateExpiryJobOptions): CertificateExpiryJob {
  const { repositories, bus } = options;
  const log = options.log ?? defaultLog;
  const now = options.now ?? (() => new Date());
  const horizonDays = Math.max(...CERTIFICATE_EXPIRY_ALERT_DAYS) + 1;
  let interval: ReturnType<typeof setInterval> | undefined;
  let running: Promise<unknown> | undefined;

  /** Effective strategies of one pass; the defaults are read once per environment. */
  function strategies(): (candidate: CertificateExpiryCandidate) => Promise<TlsStrategy> {
    const levels = new Map<string, Promise<[TlsDefaults | undefined, TlsDefaults | undefined]>>();
    const instance = repositories.instance.get();
    return async candidate => {
      let found = levels.get(candidate.environmentId);
      if (!found) {
        found = Promise.all([
          repositories.environments.findById(candidate.environmentId).then(environment => environment?.defaults.tls),
          repositories.projects.findById(candidate.projectId).then(project => project?.defaults.tls),
        ]);
        levels.set(candidate.environmentId, found);
      }
      const [environment, project] = await found;
      return resolveTlsStrategy(candidate, environment, project, (await instance)?.defaults.tls);
    };
  }

  /** Claims the threshold, then emits: a second pass, or another API replica, finds it claimed. */
  async function alert(entry: CertificateExpiryAlert, notAfter: Date): Promise<boolean> {
    if (!(await repositories.certificateAlerts.claim(entry.domainId, notAfter, entry.thresholdDays))) return false;
    // The bus never throws: a failing subscriber reports to the bus's own error handler.
    await bus.emit("certificate.expiring", entry.payload);
    log("info", "certificate.expiry_alerted", { domainId: entry.domainId, thresholdDays: entry.thresholdDays });
    return true;
  }

  async function run(): Promise<CertificateExpiryAlert[]> {
    const at = now();
    const candidates = await repositories.certificateAlerts.candidates(new Date(at.getTime() + horizonDays * DAY_MS));
    const strategyOf = strategies();
    const sent: CertificateExpiryAlert[] = [];
    for (const candidate of candidates) {
      // One domain after the other: each claim must land before its alert goes out.
      // oxlint-disable-next-line no-await-in-loop
      const strategy = await strategyOf(candidate);
      const notAfter = expiryOf(candidate, strategy);
      if (!notAfter) continue;
      const days = daysLeft(notAfter, at);
      const thresholdDays = expiryThreshold(days);
      if (thresholdDays === undefined) continue;
      const entry: CertificateExpiryAlert = {
        domainId: candidate.domainId,
        thresholdDays,
        payload: {
          projectId: candidate.projectId,
          environmentId: candidate.environmentId,
          resourceId: candidate.resourceId,
          host: candidate.host,
          origin: candidate.origin,
          strategy,
          notAfter: notAfter.toISOString(),
          daysLeft: days,
        },
      };
      // oxlint-disable-next-line no-await-in-loop
      if (await alert(entry, notAfter)) sent.push(entry);
    }
    log("info", "certificate.expiry_checked", { hosts: candidates.length, count: sent.length });
    return sent;
  }

  function tick(): void {
    running = run().catch(error => log("error", "certificate.expiry_check_failed", errorFields(error)));
  }

  return {
    start() {
      if (interval) return;
      interval = setInterval(tick, options.intervalMs ?? DAY_MS);
      tick();
    },
    async stop() {
      clearInterval(interval);
      interval = undefined;
      await running;
    },
    run,
  };
}
