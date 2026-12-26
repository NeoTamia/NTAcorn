import { chmod, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, test } from "bun:test";
import {
  CreateBackupDestinationSchema,
  CreateBackupPolicySchema,
  CreateResourceSchema,
  PutSeedPolicySchema,
  UpdateBackupDestinationSchema,
  UpdateBackupPolicySchema,
  parseWith,
  validateResourceSpec,
} from "@neotamia/ntacorn-contracts";
import { run } from "@/cli";
import { DEFAULT_POSTGRES_VERSION } from "@/commands/resources";
import { writeConfig } from "@/config";
import { TOKEN, makeIo, withHome } from "./support/fake-api";

// NTA-104: database resources, backup destinations and policies, and the preview seed from the CLI,
// against a stand-in of their routes that checks every body against the route's contract schema, as
// the API's validation would.

const URL = "http://acorn.test";
const PROJECT = "0194f5a0-0000-7000-8000-00000000e001";
const PRODUCTION = "0194f5a0-0000-7000-8000-00000000e002";
const DB = "0194f5a0-0000-7000-8000-00000000a001";
const FILES = "0194f5a0-0000-7000-8000-00000000a002";
const DESTINATION = "0194f5a0-0000-7000-8000-00000000d001";
const POLICY = "0194f5a0-0000-7000-8000-00000000b001";
const RUN = "0194f5a0-0000-7000-8000-00000000c001";
const NOW = "2026-12-27T10:00:00.000Z";

type Json = Record<string, unknown>;

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/problem+json" } });
const ok = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const notFound = (message = "Not found") =>
  json(404, { type: "not-found", code: "NOT_FOUND", title: "Not found", status: 404, detail: message });

function stand() {
  const requests: { method: string; path: string; body?: Json }[] = [];
  const resources: Json[] = [
    {
      id: DB,
      environmentId: PRODUCTION,
      slug: "db",
      name: "db",
      type: "database",
      spec: { type: "database", engine: "postgres", version: "17" },
      status: "running",
      lastRevision: 1,
      specVersion: 1,
      createdAt: NOW,
      updatedAt: NOW,
    },
    {
      id: FILES,
      environmentId: PRODUCTION,
      slug: "files",
      name: "files",
      type: "application",
      spec: {
        type: "application",
        source: { kind: "image", image: "busybox" },
        volumes: [{ name: "data", mountPath: "/data" }],
      },
      status: "running",
      lastRevision: 1,
      specVersion: 1,
      createdAt: NOW,
      updatedAt: NOW,
    },
  ];
  const destinations: Json[] = [];
  const policies: Json[] = [];
  let seed: Json | undefined;
  let counter = 0;

  /** The body the route's schema accepts, or the 422 the API would answer. */
  function checked(schema: Parameters<typeof parseWith>[0], body: unknown, validate?: (value: never) => unknown[]) {
    const result = parseWith(schema, validate as never, body);
    return result.ok
      ? { value: result.value as Json }
      : {
          refused: json(422, {
            type: "validation-error",
            code: "VALIDATION_ERROR",
            title: "Invalid request",
            status: 422,
            detail: JSON.stringify(result.error),
          }),
        };
  }

  const fetcher = (async (input: Request | string | globalThis.URL, init?: RequestInit) => {
    const request = input instanceof Request ? input : new Request(input, init);
    const path = new globalThis.URL(request.url).pathname.replace(/^\/api\/v1/, "");
    const raw = request.method === "GET" ? undefined : await request.text();
    const body = raw ? (JSON.parse(raw) as Json) : undefined;
    requests.push({ method: request.method, path, ...(body ? { body } : {}) });
    const route = `${request.method} ${path}`;

    if (route === "GET /projects")
      return ok(200, {
        items: [
          { id: PROJECT, slug: "shop", name: "Shop", status: "active", defaults: {}, createdAt: NOW, updatedAt: NOW },
        ],
      });
    if (route === `GET /projects/${PROJECT}/environments`)
      return ok(200, {
        items: [
          {
            id: PRODUCTION,
            projectId: PROJECT,
            slug: "production",
            name: "Production",
            kind: "permanent",
            status: "active",
            defaults: {},
            createdAt: NOW,
            updatedAt: NOW,
          },
        ],
      });
    if (route === `GET /environments/${PRODUCTION}/resources`) return ok(200, { items: resources });
    if (route === `POST /environments/${PRODUCTION}/resources`) {
      const result = checked(CreateResourceSchema, body, validateResourceSpec as never);
      if (result.refused) return result.refused;
      const resource = { id: `0194f5a0-0000-7000-8000-${String(++counter).padStart(12, "0")}`, ...result.value };
      Object.assign(resource, {
        environmentId: PRODUCTION,
        type: (result.value.spec as Json).type,
        status: "idle",
        lastRevision: 0,
        specVersion: 1,
        createdAt: NOW,
        updatedAt: NOW,
      });
      resources.push(resource);
      return ok(201, resource);
    }
    const resource = /^GET \/resources\/([^/]+)$/.exec(route);
    if (resource) return ok(200, resources.find(item => item.id === resource[1]) ?? {});

    if (route === "GET /backup-destinations") return ok(200, { items: destinations });
    if (route === "POST /backup-destinations") {
      const result = checked(CreateBackupDestinationSchema, body);
      if (result.refused) return result.refused;
      const settings = result.value.settings as Json;
      const destination = {
        id: DESTINATION,
        orgId: "0194f5a0-0000-7000-8000-000000000000",
        kind: settings.kind,
        name: result.value.name,
        location: settings.kind === "local" ? settings.path : `s3://${settings.bucket}/${settings.prefix ?? ""}`,
        createdAt: NOW,
        updatedAt: NOW,
      };
      destinations.push(destination);
      return ok(201, destination);
    }
    const destination = /^(GET|PATCH|DELETE) \/backup-destinations\/([^/]+)$/.exec(route);
    if (destination) {
      const found = destinations.find(item => item.id === destination[2]);
      if (!found) return notFound();
      if (destination[1] === "GET") return ok(200, found);
      if (destination[1] === "DELETE") {
        destinations.splice(destinations.indexOf(found), 1);
        return ok(202, { status: "accepted" });
      }
      const result = checked(UpdateBackupDestinationSchema, body);
      if (result.refused) return result.refused;
      if (result.value.name) found.name = result.value.name;
      return ok(200, found);
    }

    const resourcePolicies = /^(GET|POST) \/resources\/([^/]+)\/backup-policies$/.exec(route);
    if (resourcePolicies) {
      if (resourcePolicies[1] === "GET")
        return ok(200, { items: policies.filter(item => item.resourceId === resourcePolicies[2]) });
      const result = checked(CreateBackupPolicySchema, body);
      if (result.refused) return result.refused;
      const policy = { id: POLICY, resourceId: resourcePolicies[2], ...result.value, createdAt: NOW, updatedAt: NOW };
      policies.push(policy);
      return ok(201, policy);
    }
    const policy = /^(GET|PATCH|DELETE) \/backup-policies\/([^/]+)$/.exec(route);
    if (policy) {
      const found = policies.find(item => item.id === policy[2]);
      if (!found) return notFound();
      if (policy[1] === "GET") return ok(200, found);
      if (policy[1] === "DELETE") {
        policies.splice(policies.indexOf(found), 1);
        return ok(202, { status: "accepted" });
      }
      const result = checked(UpdateBackupPolicySchema, body);
      if (result.refused) return result.refused;
      Object.assign(found, result.value);
      return ok(200, found);
    }

    if (path === `/projects/${PROJECT}/preview-policy/seed`) {
      if (request.method === "GET") return seed ? ok(200, seed) : notFound("The preview policy has no seed");
      if (request.method === "DELETE") {
        seed = undefined;
        return ok(202, { status: "accepted" });
      }
      const result = checked(PutSeedPolicySchema, body);
      if (result.refused) return result.refused;
      seed = { projectId: PROJECT, ...result.value, createdAt: NOW, updatedAt: NOW };
      return ok(200, seed);
    }
    return notFound(`No route ${route}`);
  }) as typeof fetch;

  return { fetcher, requests, destinations, policies, resources, seed: () => seed };
}

async function session(
  body: (
    acorn: (...argv: string[]) => Promise<{ code: number; out: string; err: string }>,
    home: string
  ) => Promise<void>
) {
  await withHome(async home => {
    await writeConfig(home, { url: URL, token: TOKEN });
    const api = stand();
    const acorn = async (...argv: string[]) => {
      const io = makeIo({ home, fetcher: api.fetcher });
      const code = await run(argv, io);
      return { code, out: io.output(), err: io.errors() };
    };
    Object.assign(acorn, { api });
    await body(acorn, home);
  });
}

const apiOf = (acorn: unknown) => (acorn as { api: ReturnType<typeof stand> }).api;

describe("acorn resource create --type database", () => {
  test("creates a postgres database at the newest pinned major, or the version given", () =>
    session(async acorn => {
      const created = await acorn("resource", "create", "db2", "--type", "database");
      expect(created.err).toBe("");
      expect(created).toMatchObject({ code: 0 });
      expect(created.out).toContain(`Created database db2 (postgres ${DEFAULT_POSTGRES_VERSION}`);
      expect(apiOf(acorn).requests.at(-1)?.body).toEqual({
        slug: "db2",
        name: "db2",
        spec: { type: "database", engine: "postgres", version: DEFAULT_POSTGRES_VERSION },
      });

      expect((await acorn("resource", "create", "db3", "--type", "database", "--version", "16.4", "--json")).code).toBe(
        0
      );
      expect(apiOf(acorn).requests.at(-1)?.body).toMatchObject({ spec: { version: "16.4" } });
    }));

  test("refuses what a database does not take", () =>
    session(async acorn => {
      for (const argv of [
        ["--engine", "mysql"],
        ["--image", "postgres:17"],
        ["--port", "5432"],
        ["--version", "seventeen"],
      ]) {
        // oxlint-disable-next-line no-await-in-loop -- one refusal per case
        const result = await acorn("resource", "create", "db2", "--type", "database", ...argv);
        expect(result.code).toBe(2);
      }
      expect((await acorn("resource", "create", "web", "--image", "x", "--version", "17")).err).toContain(
        "only apply to --type database"
      );
      expect(apiOf(acorn).requests.filter(entry => entry.method === "POST")).toEqual([]);
    }));
});

describe("acorn backup destination", () => {
  test("adds an S3 destination with its secret key read from a file, lists, renames and removes it", () =>
    session(async (acorn, home) => {
      const keyFile = join(home, "s3-secret");
      await writeFile(keyFile, "s3cr3t-key\n");
      await chmod(keyFile, 0o600);
      const added = await acorn(
        "backup",
        "destination",
        "add",
        "offsite",
        "--s3",
        "acorn-backups",
        "--endpoint",
        "http://s3.test:9000",
        "--prefix",
        "/prod",
        "--access-key-id",
        "AKIA-TEST",
        "--secret-key-file",
        keyFile
      );
      expect(added.err).toBe("");
      expect(added.out).toBe(`Added s3 backup destination offsite (${DESTINATION}): s3://acorn-backups/prod.\n`);
      expect(apiOf(acorn).requests.at(-1)?.body).toEqual({
        name: "offsite",
        settings: {
          kind: "s3",
          bucket: "acorn-backups",
          endpoint: "http://s3.test:9000",
          prefix: "prod",
          accessKeyId: "AKIA-TEST",
          secretAccessKey: "s3cr3t-key",
        },
      });
      // The key never shows: not in the listing, nor in the JSON of a destination.
      const listed = await acorn("backup", "destination", "list");
      expect(listed.out).toMatch(/offsite\s+s3\s+s3:\/\/acorn-backups\/prod/);
      expect(listed.out).not.toContain("s3cr3t");
      expect((await acorn("backup", "destination", "show", "offsite", "--json")).out).not.toContain("s3cr3t");

      expect((await acorn("backup", "destination", "update", "offsite", "--name", "offsite-eu")).code).toBe(0);
      expect(apiOf(acorn).requests.at(-1)).toMatchObject({ method: "PATCH", body: { name: "offsite-eu" } });
      // New settings of another kind are refused before any request.
      expect((await acorn("backup", "destination", "update", "offsite-eu", "--local", "/srv/backups")).code).toBe(2);

      expect((await acorn("backup", "destination", "remove", "offsite-eu")).out).toBe(
        "Removed backup destination offsite-eu.\n"
      );
      expect(apiOf(acorn).destinations).toEqual([]);
    }));

  test("adds a local folder, and refuses half an S3 destination", () =>
    session(async acorn => {
      expect((await acorn("backup", "destination", "add", "node", "--local", "/srv/backups")).code).toBe(0);
      expect(apiOf(acorn).requests.at(-1)?.body).toEqual({
        name: "node",
        settings: { kind: "local", path: "/srv/backups" },
      });
      for (const argv of [
        ["--s3", "bucket"],
        ["--local", "relative/path"],
        ["--local", "/srv", "--region", "eu-west-3"],
        [],
      ]) {
        // oxlint-disable-next-line no-await-in-loop -- one refusal per case
        expect((await acorn("backup", "destination", "add", "half", ...argv)).code).toBe(2);
      }
    }));
});

describe("acorn backup policy", () => {
  test("dumps a database by default on the daily schedule, keeping 7 runs", () =>
    session(async acorn => {
      await acorn("backup", "destination", "add", "node", "--local", "/srv/backups");
      const added = await acorn("backup", "policy", "add", "db", "--destination", "node", "--encrypt");
      expect(added.err).toBe("");
      expect(added.out).toContain("Source              postgres postgres");
      expect(apiOf(acorn).requests.at(-1)).toEqual({
        method: "POST",
        path: `/resources/${DB}/backup-policies`,
        body: {
          source: { kind: "postgres" },
          destinationId: DESTINATION,
          schedule: "0 3 * * *",
          retention: { count: 7 },
          encrypt: true,
        },
      });
      expect((await acorn("backup", "policy", "list", "db")).out).toMatch(/postgres postgres\s+node\s+0 3 \* \* \*/);
    }));

  test("archives a named volume of an application, and refuses an application without --volume", () =>
    session(async acorn => {
      await acorn("backup", "destination", "add", "node", "--local", "/srv/backups");
      const refused = await acorn("backup", "policy", "add", "files", "--destination", "node");
      expect(refused.code).toBe(2);
      expect(refused.err).toContain("pass --volume <key>");
      const added = await acorn(
        "backup",
        "policy",
        "add",
        "files",
        "--destination",
        "node",
        "--volume",
        "data",
        "--schedule",
        "*/30 * * * *",
        "--keep",
        "2",
        "--max-age",
        "30d",
        "--pre-deploy",
        "--disabled"
      );
      expect(added.code).toBe(0);
      expect(apiOf(acorn).requests.at(-1)?.body).toEqual({
        source: { kind: "volume", volume: "data" },
        destinationId: DESTINATION,
        schedule: "*/30 * * * *",
        retention: { count: 2, maxAge: "720h" },
        preDeploy: true,
        enabled: false,
      });
      expect(
        (
          await acorn(
            "backup",
            "policy",
            "add",
            "files",
            "--destination",
            "node",
            "--volume",
            "data",
            "--schedule",
            "daily"
          )
        ).code
      ).toBe(2);
    }));

  test("updates what is given, keeping the rest of the retention, then removes the policy", () =>
    session(async acorn => {
      await acorn("backup", "destination", "add", "node", "--local", "/srv/backups");
      await acorn("backup", "policy", "add", "db", "--destination", "node", "--keep", "5", "--max-age", "48h");
      const updated = await acorn("backup", "policy", "update", POLICY, "--keep", "3", "--no-encrypt", "--disable");
      expect(updated.err).toBe("");
      expect(apiOf(acorn).requests.at(-1)).toEqual({
        method: "PATCH",
        path: `/backup-policies/${POLICY}`,
        body: { retention: { count: 3, maxAge: "48h" }, encrypt: false, enabled: false },
      });
      expect((await acorn("backup", "policy", "update", POLICY)).code).toBe(2);
      expect((await acorn("backup", "policy", "update", POLICY, "--enable", "--disable")).code).toBe(2);
      expect((await acorn("backup", "policy", "update", "not-an-id", "--enable")).code).toBe(2);
      expect((await acorn("backup", "policy", "remove", POLICY)).out).toBe(`Removed backup policy ${POLICY}.\n`);
      expect(apiOf(acorn).policies).toEqual([]);
    }));
});

describe("acorn preview seed", () => {
  test("seeds from a snapshot of the template database, then from a backup, then stops", () =>
    session(async acorn => {
      expect((await acorn("preview", "seed", "show")).out).toContain("start with an empty database");
      expect((await acorn("preview", "seed", "set", "--from", "snapshot")).code).toBe(2);

      const set = await acorn(
        "preview",
        "seed",
        "set",
        "--database",
        "db",
        "--from",
        "snapshot",
        "--source-resource",
        "db"
      );
      expect(set.err).toBe("");
      expect(set.out).toContain("Set the preview seed of shop:");
      expect(apiOf(acorn).requests.at(-1)?.body).toEqual({
        resourceSlug: "db",
        source: { kind: "prod-snapshot", resourceId: DB },
        enabled: true,
      });

      // A change keeps the database and the state; --run alone means a backup.
      expect((await acorn("preview", "seed", "set", "--run", RUN, "--disable")).code).toBe(0);
      expect(apiOf(acorn).requests.at(-1)?.body).toEqual({
        resourceSlug: "db",
        source: { kind: "s3", runId: RUN },
        enabled: false,
      });
      expect((await acorn("preview", "seed", "show")).out).toContain(`the backup run ${RUN}`);
      expect((await acorn("preview", "seed", "set", "--from", "backup")).code).toBe(2);
      expect((await acorn("preview", "seed", "set", "--from", "snapshot", "--policy", POLICY)).code).toBe(2);

      expect((await acorn("preview", "seed", "remove")).out).toBe("The previews of shop are no longer seeded.\n");
      expect(apiOf(acorn).seed()).toBeUndefined();
    }));
});
