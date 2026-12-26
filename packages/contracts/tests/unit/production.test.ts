import { describe, expect, test } from "bun:test";
import { Value } from "typebox/value";
import { AGENT_PATHS } from "@/agent";
import { API_TIMESTAMP_KEYS } from "@/api";
import {
  BackupPolicySchema,
  CreateBackupPolicySchema,
  CreateBackupDestinationSchema,
  PutSeedPolicySchema,
  backupObjectKey,
  validateBackupTransfer,
  validateCronExpression,
  type BackupTransfer,
} from "@/backups";
import {
  CERTIFICATE_EXPIRY_ALERT_DAYS,
  ManualCertificateSchema,
  UploadManualCertificateSchema,
  manualCertificatePaths,
  manualCertificateRef,
} from "@/certificates";
import { PIPELINE_STEPS } from "@/domain";
import { ERROR_DETAILS } from "@/errors";
import {
  CreateNotificationChannelSchema,
  CreateNotificationRuleSchema,
  NOTIFICATION_EVENTS,
  NotificationSchema,
  validateNotificationChannelSettings,
} from "@/notifications";
import {
  AgentDeploymentLogsQuerySchema,
  EdgeStatsHourlySchema,
  ForwardedLogLineSchema,
  LOG_RETENTION_DEFAULTS,
  LogForwarderSettingsSchema,
  deploymentLogPath,
} from "@/observability";
import {
  DATABASE_ENGINES_EXECUTABLE,
  RESOURCE_TYPES_EXECUTABLE,
  databaseImage,
  postgresImage,
  POSTGRES_IMAGES,
  isExecutableDatabase,
} from "@/resources";

const ID = "01a2b215-0000-7000-8000-000000000001";
const NOW = "2026-12-26T12:00:00.000Z";

describe("M5 error codes and steps", () => {
  test("the codes of spec M5 2 exist with their status", () => {
    expect(ERROR_DETAILS.SECRET_PROVIDER_UNAVAILABLE.status).toBe(503);
    expect(ERROR_DETAILS.SECRET_NOT_FOUND.status).toBe(422);
    expect(ERROR_DETAILS.BACKUP_FAILED.status).toBe(500);
    expect(ERROR_DETAILS.RESTORE_FAILED.status).toBe(500);
    expect(ERROR_DETAILS.CERTIFICATE_INVALID.status).toBe(422);
    expect(ERROR_DETAILS.NOTIFICATION_FAILED.status).toBe(502);
  });

  test("secrets and seed run between the snapshot and the apply", () => {
    const at = (step: (typeof PIPELINE_STEPS)[number]) => PIPELINE_STEPS.indexOf(step);
    expect(at("snapshot")).toBeLessThan(at("secrets"));
    expect(at("secrets")).toBeLessThan(at("seed"));
    expect(at("seed")).toBeLessThan(at("apply"));
  });

  test("new timestamps are converted by the API client", () => {
    for (const key of ["lastRunAt", "nextRunAt", "hour", "lastSentAt", "lastFailedAt"])
      expect(API_TIMESTAMP_KEYS as readonly string[]).toContain(key);
  });
});

describe("database resources (M5-J)", () => {
  test("postgres is executable, the other engines are not", () => {
    expect(RESOURCE_TYPES_EXECUTABLE).toContain("database");
    expect(DATABASE_ENGINES_EXECUTABLE).toEqual(["postgres"]);
    expect(isExecutableDatabase({ type: "database", engine: "postgres", version: "17" })).toBe(true);
    expect(isExecutableDatabase({ type: "database", engine: "mysql", version: "8" })).toBe(false);
    expect(databaseImage({ type: "database", engine: "postgres", version: "17" })).toBe(
      POSTGRES_IMAGES["17"] as string
    );
  });

  test("a major or its pinned release runs the image pinned by digest, another release its tag", () => {
    expect(postgresImage("18")).toMatch(/^postgres:18\.\d+@sha256:[0-9a-f]{64}$/);
    expect(postgresImage("17.12")).toBe(POSTGRES_IMAGES["17"] as string);
    expect(postgresImage("17.2")).toBe("postgres:17.2");
    expect(postgresImage("12")).toBe("postgres:12");
  });
});

describe("logs and edge statistics", () => {
  test("file logs live per resource and deployment, ten revisions kept", () => {
    expect(deploymentLogPath(ID, ID, "stdout")).toBe(`logs/${ID}/${ID}/stdout.log`);
    expect<object>(LOG_RETENTION_DEFAULTS).toEqual({ revisions: 10, maxFileBytes: 50 * 1024 * 1024, segments: 3 });
    expect(AGENT_PATHS.deploymentLogs).toBe("/v1/deployments/:deploymentId/logs");
    expect(Value.Check(AgentDeploymentLogsQuerySchema, { resourceId: ID, stream: "build", tail: 100 })).toBe(true);
    expect(Value.Check(AgentDeploymentLogsQuerySchema, { resourceId: ID, stream: "runtime" })).toBe(false);
  });

  test("a forwarded line carries what it belongs to", () => {
    const target = { projectId: ID, environmentId: ID, resourceId: ID, deploymentId: ID, revision: 3 };
    expect(Value.Check(ForwardedLogLineSchema, { at: NOW, stream: "stdout", line: "ok", target })).toBe(true);
    expect(Value.Check(ForwardedLogLineSchema, { at: NOW, stream: "stdout", line: "ok" })).toBe(false);
    expect(Value.Check(LogForwarderSettingsSchema, { kind: "loki", url: "http://127.0.0.1:18720" })).toBe(true);
    expect(Value.Check(LogForwarderSettingsSchema, { kind: "otlp", url: "ftp://x" })).toBe(false);
  });

  test("hourly statistics are per server and host", () => {
    const hour = { serverId: ID, host: "app.example.com", hour: NOW, requests: 3, status2xx: 2, status3xx: 0 };
    const full = { ...hour, status4xx: 1, status5xx: 0, bytesOut: 512, p95Ms: 12.5 };
    expect(Value.Check(EdgeStatsHourlySchema, full)).toBe(true);
    expect(Value.Check(EdgeStatsHourlySchema, { ...full, requests: -1 })).toBe(false);
  });
});

describe("notifications", () => {
  test("the events of NTA-71", () => {
    expect(NOTIFICATION_EVENTS).toEqual([
      "deployment.started",
      "deployment.succeeded",
      "deployment.failed",
      "preview.ready",
      "backup.failed",
      "agent.disconnected",
      "certificate.expiring",
    ]);
  });

  test("Apprise takes a configuration key or URLs, Pushover a token and a user", () => {
    const apprise = { kind: "apprise", url: "http://127.0.0.1:18730", configKey: "acorn" } as const;
    expect(Value.Check(CreateNotificationChannelSchema, { name: "ops", settings: apprise })).toBe(true);
    expect(validateNotificationChannelSettings(apprise)).toEqual([]);
    expect(validateNotificationChannelSettings({ ...apprise, urls: ["json://x"] })).toHaveLength(1);
    expect(validateNotificationChannelSettings({ kind: "apprise", url: "http://x" })).toHaveLength(1);
    const pushover = { kind: "pushover", token: "a", user: "u" };
    expect(Value.Check(CreateNotificationChannelSchema, { name: "phone", settings: pushover })).toBe(true);
  });

  test("a rule follows events through a filter to a channel", () => {
    const rule = { channelId: ID, events: ["deployment.failed"], filter: { environmentKinds: ["permanent"] } };
    expect(Value.Check(CreateNotificationRuleSchema, rule)).toBe(true);
    expect(Value.Check(CreateNotificationRuleSchema, { ...rule, events: [] })).toBe(false);
    expect(Value.Check(CreateNotificationRuleSchema, { ...rule, events: ["deployment.queued"] })).toBe(false);
  });

  test("a notification carries a dedup key for the burst guard", () => {
    const message = {
      event: "deployment.failed",
      title: "shop failed",
      body: "HEALTHCHECK_FAILED",
      severity: "failure",
      dedupKey: `deployment.failed:${ID}`,
      at: NOW,
    };
    expect(Value.Check(NotificationSchema, message)).toBe(true);
    const { dedupKey: _, ...withoutKey } = message;
    expect(Value.Check(NotificationSchema, withoutKey)).toBe(false);
  });
});

describe("backups and seeds", () => {
  test("cron expressions: five fields, ranges, steps, lists and macros", () => {
    for (const valid of ["*/15 * * * *", "0 3 * * 1-5", "0,30 2 1 */2 0", "@daily"])
      expect(validateCronExpression(valid)).toEqual([]);
    for (const invalid of ["* * * *", "60 * * * *", "0 24 * * *", "0 0 0 * *", "5-1 * * * *", "*/0 * * * *", "MON"])
      expect(validateCronExpression(invalid)).toHaveLength(1);
  });

  test("a policy backs up a volume or a database to a destination, with a retention", () => {
    const policy = {
      source: { kind: "volume", volume: "data" },
      destinationId: ID,
      schedule: "0 3 * * *",
      retention: { count: 7 },
    };
    expect(Value.Check(CreateBackupPolicySchema, policy)).toBe(true);
    expect(Value.Check(CreateBackupPolicySchema, { ...policy, retention: {} })).toBe(false);
    expect(Value.Check(CreateBackupPolicySchema, { ...policy, source: { kind: "postgres" } })).toBe(true);
    expect(Value.Check(CreateBackupPolicySchema, { ...policy, source: { kind: "mysql" } })).toBe(false);
    expect(Object.keys(BackupPolicySchema.properties)).toContain("preDeploy");
  });

  test("S3 destinations hold credentials the view never returns", () => {
    const s3 = {
      kind: "s3",
      endpoint: "http://127.0.0.1:18700",
      bucket: "acorn",
      accessKeyId: "a",
      secretAccessKey: "b",
    };
    expect(Value.Check(CreateBackupDestinationSchema, { name: "minio", settings: s3 })).toBe(true);
    expect(
      Value.Check(CreateBackupDestinationSchema, { name: "disk", settings: { kind: "local", path: "/srv" } })
    ).toBe(true);
  });

  test("object keys are stable and tell the format", () => {
    const base = { resourceId: "r", policyId: "p", runId: "x", encrypted: false } as const;
    expect(backupObjectKey({ ...base, source: "volume" })).toBe("r/p/x.tar");
    expect(backupObjectKey({ ...base, source: "postgres", encrypted: true, prefix: "acorn" })).toBe(
      "acorn/r/p/x.dump.enc"
    );
  });

  test("a seed restores a backup or a snapshot of the template database", () => {
    expect(Value.Check(PutSeedPolicySchema, { resourceSlug: "db", source: { kind: "prod-snapshot" } })).toBe(true);
    expect(Value.Check(PutSeedPolicySchema, { resourceSlug: "db", source: { kind: "s3", runId: ID } })).toBe(true);
    expect(Value.Check(PutSeedPolicySchema, { resourceSlug: "db", source: { kind: "s3" } })).toBe(false);
  });

  test("a transfer has a source on one side at least, and encrypts only an object", () => {
    const object = { kind: "object", object: { destination: { kind: "local", path: "/srv" }, key: "a" } } as const;
    const source = { kind: "source", subject: { target: { kind: "volume", volume: "data" } } } as unknown as Extract<
      BackupTransfer["from"],
      { kind: "source" }
    >;
    const key = "A".repeat(44);
    expect(validateBackupTransfer({ from: source, to: object, encryptionKey: key })).toEqual([]);
    expect(validateBackupTransfer({ from: object, to: source })).toEqual([]);
    expect(validateBackupTransfer({ from: object, to: object })).toHaveLength(1);
    expect(validateBackupTransfer({ from: source, to: source, encryptionKey: key })).toHaveLength(1);
  });
});

describe("manual certificates", () => {
  test("the upload takes PEMs; the view never has the key", () => {
    expect(Value.Check(UploadManualCertificateSchema, { certificatePem: "-----BEGIN", keyPem: "-----BEGIN" })).toBe(
      true
    );
    expect(Object.keys(ManualCertificateSchema.properties)).not.toContain("keyPem");
  });

  test("the domain references the certificate, the edge reads it from its volume", () => {
    expect(manualCertificateRef(ID)).toEqual({ provider: "acorn-certificate", key: ID });
    expect(manualCertificatePaths(ID)).toEqual({
      certificate: `/data/acorn/certificates/${ID}.crt`,
      key: `/data/acorn/certificates/${ID}.key`,
    });
    expect(CERTIFICATE_EXPIRY_ALERT_DAYS).toEqual([30, 14, 7, 1]);
    expect(AGENT_PATHS.edgeCertificate).toBe("/v1/edge/certificates/:certificateId");
  });
});
