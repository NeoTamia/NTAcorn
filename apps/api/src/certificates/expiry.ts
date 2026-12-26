import {
  CERTIFICATE_EXPIRY_ALERT_DAYS,
  resolveTlsStrategy,
  type AcornEvents,
  type Notification,
  type Notifier,
  type TlsDefaults,
  type TlsStrategy,
} from "@neotamia/ntacorn-contracts";
import type { EventBus } from "@neotamia/ntacorn-core";
import type { CertificateExpiryCandidate, Repositories } from "@neotamia/ntacorn-database";
import { errorFields, log as defaultLog, type Logger } from "../logger";

// Daily expiry alerts (lot AE, M5-L): at 30, 14, 7 and 1 days before `notAfter`
// (CERTIFICATE_EXPIRY_ALERT_DAYS), for the uploaded certificate of a `manual` domain and for what
// the probes of NTA-84 saw on an `auto_*` one. Each threshold of a certificate alerts once: the job
// claims it in `certificate_expiry_alerts` before sending, and releases it when sending fails, so
// the next run tries again. A renewed certificate has another notAfter, hence fresh thresholds.
//
// Each alert is the bus event `certificate.expiring` and, when given, a Notification for the
// `notifier`: the notifications of lot AC. Until AC merges, tests give `createFakeNotifier`. Wire
// either AC's dispatcher here or AC's subscriber of `certificate.expiring`, not both.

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

/** What a notifier sends for an alert (M5-H): one dedup key per domain, certificate and threshold. */
export function expiryNotification(alert: CertificateExpiryAlert, now: Date): Notification {
  const { payload, thresholdDays } = alert;
  const date = payload.notAfter.slice(0, 10);
  const title =
    payload.daysLeft === 0
      ? `The certificate of ${payload.host} has expired`
      : `The certificate of ${payload.host} expires in ${payload.daysLeft} day${payload.daysLeft === 1 ? "" : "s"}`;
  const advice =
    payload.strategy === "manual"
      ? "Upload a renewed certificate with `acorn domain certificate` or in the domain's page."
      : "Caddy renews it on its own: check the domain's DNS and the edge's logs if it does not.";
  return {
    event: "certificate.expiring",
    title: title.slice(0, 250),
    body: `The ${payload.strategy} certificate of ${payload.host} ends on ${date} (${thresholdDays}-day alert). ${advice}`,
    severity: thresholdDays <= 7 ? "failure" : "warning",
    dedupKey: `certificate.expiring:${alert.domainId}:${payload.notAfter}:${thresholdDays}`,
    at: now.toISOString(),
    data: {
      projectId: payload.projectId,
      environmentId: payload.environmentId,
      resourceId: payload.resourceId,
      host: payload.host,
      strategy: payload.strategy,
      notAfter: payload.notAfter,
      daysLeft: payload.daysLeft,
      thresholdDays,
    },
  };
}

export interface CertificateExpiryJobOptions {
  repositories: Pick<Repositories, "certificateAlerts" | "environments" | "projects" | "instance">;
  bus?: EventBus | undefined;
  /** The notifications of lot AC (M5-H); `createFakeNotifier` until AC merges. */
  notifier?: Pick<Notifier, "send"> | undefined;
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
  const { repositories, bus, notifier } = options;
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

  async function alert(entry: CertificateExpiryAlert, notAfter: Date, at: Date): Promise<boolean> {
    if (!(await repositories.certificateAlerts.claim(entry.domainId, notAfter, entry.thresholdDays))) return false;
    try {
      await bus?.emit("certificate.expiring", entry.payload);
      await notifier?.send(expiryNotification(entry, at));
      return true;
    } catch (error) {
      await repositories.certificateAlerts.release(entry.domainId, notAfter, entry.thresholdDays);
      log("warn", "certificate.expiry_alert_failed", {
        domainId: entry.domainId,
        thresholdDays: entry.thresholdDays,
        ...errorFields(error),
      });
      return false;
    }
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
      if (await alert(entry, notAfter, at)) sent.push(entry);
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
