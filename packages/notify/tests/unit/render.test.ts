import { describe, expect, test } from "bun:test";
import { NotificationSchema, schemaIssues } from "@neotamia/ntacorn-contracts";
import { dedupKeyOf, matchesFilter, renderNotification, type NotificationSubject } from "../../src";

const at = new Date("2026-12-26T10:00:00.000Z");
const project = { id: "0194a3b0-0000-7000-8000-000000000001", slug: "shop" };
const environment = { id: "0194a3b0-0000-7000-8000-000000000002", slug: "production", kind: "permanent" as const };
const resource = { id: "0194a3b0-0000-7000-8000-000000000003", slug: "web" };

const failed = (revision: number, errorCode: "BUILD_FAILED" | "HEALTHCHECK_FAILED" = "BUILD_FAILED") =>
  ({
    event: "deployment.failed",
    at,
    project,
    environment,
    resource,
    deployment: { id: crypto.randomUUID(), revision, status: "failed", errorCode },
  }) satisfies NotificationSubject;

describe("renderNotification", () => {
  test("a failed deployment names its path, revision and error code, as a failure", () => {
    const message = renderNotification(failed(7));
    expect(message).toMatchObject({
      event: "deployment.failed",
      title: "Deployment failed: shop/production/web",
      body: "Deployment revision 7 of shop/production/web failed (BUILD_FAILED).",
      severity: "failure",
      at: "2026-12-26T10:00:00.000Z",
      data: { projectId: project.id, resourceId: resource.id, revision: 7, errorCode: "BUILD_FAILED" },
    });
    expect(schemaIssues(NotificationSchema, message)).toEqual([]);
  });

  test("every event renders a valid notification", () => {
    const subjects: NotificationSubject[] = [
      {
        event: "deployment.started",
        at,
        project,
        environment,
        resource,
        deployment: { id: crypto.randomUUID(), revision: 3, status: "starting" },
      },
      {
        event: "deployment.succeeded",
        at,
        project,
        environment,
        resource,
        deployment: { id: crypto.randomUUID(), revision: 3, status: "active" },
        url: "https://web-production-shop.example.test",
      },
      failed(4),
      {
        event: "preview.ready",
        at,
        project,
        environment: { id: crypto.randomUUID(), slug: "pr-12", kind: "preview" },
        preview: { pullRequest: 12 },
      },
      {
        event: "backup.failed",
        at,
        project,
        environment,
        resource,
        backup: { policyId: crypto.randomUUID(), runId: crypto.randomUUID(), errorCode: "BACKUP_FAILED" },
      },
      { event: "agent.disconnected", at, server: { id: crypto.randomUUID(), slug: "node-2" } },
      {
        event: "certificate.expiring",
        at,
        project,
        environment,
        resource,
        certificate: { host: "shop.example.com", notAfter: "2027-01-15T00:00:00.000Z", daysLeft: 20 },
      },
    ];
    for (const subject of subjects) expect(schemaIssues(NotificationSchema, renderNotification(subject))).toEqual([]);
    const [started, succeeded, , preview, backup, offline, expiring] = subjects.map(renderNotification);
    expect(started?.severity).toBe("info");
    expect(succeeded).toMatchObject({ severity: "success", url: "https://web-production-shop.example.test" });
    expect(preview?.title).toBe("Preview ready: shop #12");
    expect(backup?.severity).toBe("failure");
    expect(offline?.title).toBe("Server offline: node-2");
    expect(expiring).toMatchObject({
      severity: "warning",
      body: "The certificate of shop.example.com (shop/production/web) expires in 20 days, on 2027-01-15T00:00:00.000Z.",
    });
  });

  test("a certificate a week from expiry is a failure", () => {
    const message = renderNotification({
      event: "certificate.expiring",
      at,
      certificate: { host: "shop.example.com", notAfter: "2027-01-02T00:00:00.000Z", daysLeft: 1 },
    });
    expect(message).toMatchObject({ severity: "failure", title: "Certificate expiring: shop.example.com" });
    expect(message.body).toContain("in 1 day,");
  });
});

describe("dedupKeyOf (the burst guard's identity)", () => {
  test("failures of one resource with the same code are identical, whatever their revision", () => {
    expect(dedupKeyOf(failed(1))).toBe(dedupKeyOf(failed(2)));
    expect(dedupKeyOf(failed(1))).not.toBe(dedupKeyOf(failed(1, "HEALTHCHECK_FAILED")));
    expect(dedupKeyOf({ ...failed(1), resource: { id: crypto.randomUUID(), slug: "api" } })).not.toBe(
      dedupKeyOf(failed(1))
    );
  });

  test("each start and success of a deployment is told once", () => {
    const deployment = { id: crypto.randomUUID(), revision: 1, status: "active" as const };
    const success = { event: "deployment.succeeded" as const, at, resource, deployment };
    expect(dedupKeyOf(success)).toBe(dedupKeyOf({ ...success, at: new Date() }));
    expect(dedupKeyOf(success)).not.toBe(dedupKeyOf({ ...success, deployment: { ...deployment, id: "other" } }));
  });

  test("an expiry alert is identical only at the same threshold", () => {
    const alert = (daysLeft: number) => ({
      event: "certificate.expiring" as const,
      at,
      certificate: { host: "shop.example.com", notAfter: "2027-01-15T00:00:00.000Z", daysLeft },
    });
    expect(dedupKeyOf(alert(30))).not.toBe(dedupKeyOf(alert(14)));
  });
});

describe("matchesFilter", () => {
  test("an empty filter takes everything", () => {
    expect(matchesFilter({}, failed(1))).toBe(true);
  });

  test("every given field must match", () => {
    expect(matchesFilter({ environmentKinds: ["permanent"], statuses: ["failed"] }, failed(1))).toBe(true);
    expect(matchesFilter({ environmentKinds: ["preview"] }, failed(1))).toBe(false);
    expect(matchesFilter({ environmentIds: [environment.id], resourceIds: [crypto.randomUUID()] }, failed(1))).toBe(
      false
    );
    expect(matchesFilter({ statuses: ["active"] }, failed(1))).toBe(false);
  });

  test("a field applies only to the events that carry it", () => {
    const offline: NotificationSubject = { event: "agent.disconnected", at, server: { id: "s", slug: "node-2" } };
    expect(matchesFilter({ environmentKinds: ["preview"], statuses: ["failed"] }, offline)).toBe(true);
    const expiring: NotificationSubject = {
      event: "certificate.expiring",
      at,
      environment,
      certificate: { host: "shop.example.com", notAfter: "2027-01-15T00:00:00.000Z", daysLeft: 30 },
    };
    expect(matchesFilter({ statuses: ["failed"] }, expiring)).toBe(true);
    expect(matchesFilter({ environmentKinds: ["preview"] }, expiring)).toBe(false);
  });
});
