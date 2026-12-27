import { afterAll, beforeAll, describe, expect, spyOn, test } from "bun:test";
import { LOCAL_SERVER_ID } from "@neotamia/ntacorn-contracts";
import { splitCommand } from "@/args";
import { COMMANDS, run } from "@/cli";
import { writeConfig } from "@/config";
import { makeIo, withHome } from "./support/fake-api";
import {
  TOKEN,
  addResource,
  addServer,
  createInMemoryApi,
  createState,
  type FakeState,
} from "./support/fake-control-plane";

type Result = { code: number; out: string; err: string };

// The API logs every request on the console.
const quiet = [spyOn(console, "info"), spyOn(console, "error")];
beforeAll(() => quiet.forEach(spy => spy.mockImplementation(() => {})));
afterAll(() => quiet.forEach(spy => spy.mockRestore()));

/** A logged-in CLI against the API app in memory, over a fresh fake state. */
function session(
  body: (context: { state: FakeState; acorn: (...argv: string[]) => Promise<Result> }) => Promise<void>
) {
  return withHome(async home => {
    const state = createState();
    const fetcher = createInMemoryApi(state);
    await writeConfig(home, { url: "http://acorn.test", token: TOKEN });
    const acorn = async (...argv: string[]) => {
      const io = makeIo({ home, fetcher });
      const code = await run(argv, io);
      return { code, out: io.output(), err: io.errors() };
    };
    await body({ state, acorn });
  });
}

const names = new Set(COMMANDS.map(command => command.name));
const isCommand = (words: string[]) => names.has(words.join(" "));

describe("server command parsing", () => {
  test("finds the server and env commands and keeps their arguments", () => {
    expect(splitCommand(["server", "add", "node-2", "--base-domain", "n2.test"], isCommand)).toEqual({
      words: ["server", "add"],
      rest: ["node-2", "--base-domain", "n2.test"],
    });
    expect(splitCommand(["--json", "server", "list"], isCommand)).toEqual({
      words: ["server", "list"],
      rest: ["--json"],
    });
    expect(splitCommand(["env", "update", "staging", "--server", "node-2"], isCommand).words).toEqual([
      "env",
      "update",
    ]);
  });

  test("rejects missing and extra arguments with usage errors", () =>
    session(async ({ acorn }) => {
      const results = await Promise.all(
        [
          ["server", "add"],
          ["server", "show"],
          ["server", "remove", "a", "b"],
          ["server", "token"],
          ["server", "add", "node-2", "--force"],
          ["env", "update", "production"],
        ].map(argv => acorn(...argv))
      );
      for (const result of results) {
        expect(result.code).toBe(2);
        expect(result.err).toContain("Usage: acorn");
      }
    }));

  test("documents the commands", () =>
    session(async ({ acorn }) => {
      expect((await acorn("server", "add", "--help")).out).toContain(
        "Usage: acorn server add <slug> [--name <name>] [--base-domain <host>] [--endpoint-host <host>]"
      );
      expect((await acorn("--help")).out).toMatch(/server token\s+Issue a new join token/);
    }));
});

describe("acorn server", () => {
  test("server add prints the token and join command once, with a warning", () =>
    session(async ({ state, acorn }) => {
      const result = await acorn("server", "add", "node-2", "--name", "Node 2", "--base-domain", "N2.Example.com");
      expect(result).toMatchObject({ code: 0, err: "" });
      const [token] = state.tokens;
      expect(result.out).toContain("Created server node-2");
      expect(result.out).toContain("pending until its agent joins");
      expect(result.out).toContain(`Join token, valid until 2026-12-25T11:00:00Z:\n${token}\n`);
      expect(result.out).toContain(`Join command, to run on the node:\nACORN_JOIN_TOKEN=${token} `);
      expect(result.out).toContain("they are not shown again");
      expect(state.servers.at(-1)).toMatchObject({ slug: "node-2", name: "Node 2", baseDomain: "n2.example.com" });

      // Neither the list nor the detail ever repeats them.
      const later = [await acorn("server", "list"), await acorn("server", "show", "node-2", "--json")];
      for (const output of later) expect(output.out).not.toContain(String(token));
    }));

  test("server add --json returns the server, token, command and expiry", () =>
    session(async ({ state, acorn }) => {
      const result = await acorn("server", "add", "node-2", "--json");
      expect(result.code).toBe(0);
      const parsed = JSON.parse(result.out);
      expect(parsed).toEqual({
        server: expect.objectContaining({ slug: "node-2", kind: "remote", status: "pending" }),
        joinToken: state.tokens[0],
        joinCommand: expect.stringContaining(String(state.tokens[0])),
        expiresAt: "2026-12-25T11:00:00.000Z",
      });
      expect(result.err).toContain("not shown again");
    }));

  test("server add reports a taken slug and an invalid one", () =>
    session(async ({ acorn }) => {
      await acorn("server", "add", "node-2");
      expect((await acorn("server", "add", "node-2")).err).toContain("(SLUG_TAKEN)");
      const invalid = await acorn("server", "add", "Node 2");
      expect(invalid.code).toBe(1);
      expect(invalid.err).toContain("(VALIDATION_ERROR)");
    }));

  test("server list shows status, last seen, versions and certificate expiry", () =>
    session(async ({ state, acorn }) => {
      addServer(state, "node-2", {
        status: "online",
        endpoint: "https://10.0.0.2:7443",
        agentVersion: "0.2.0",
        dockerVersion: "28.0.1",
        lastSeenAt: new Date("2026-12-25T10:05:00.000Z"),
        certificateExpiresAt: new Date("2027-03-25T10:00:00.000Z"),
      });
      const list = await acorn("server", "list");
      expect(list.out).toMatch(/^SLUG\s+KIND\s+STATUS\s+LAST SEEN\s+AGENT\s+DOCKER\s+CERTIFICATE EXPIRES\s+ID\n/);
      expect(list.out).toMatch(/local\s+local\s+online\s+2026-12-25T10:00:00Z\s+0\.1\.0\s+27\.3\.1\s+-\s+/);
      expect(list.out).toMatch(
        /node-2\s+remote\s+online\s+2026-12-25T10:05:00Z\s+0\.2\.0\s+28\.0\.1\s+2027-03-25T10:00:00Z\s+/
      );

      const json = JSON.parse((await acorn("server", "list", "--json")).out);
      expect(json.map((server: { slug: string }) => server.slug)).toEqual(["local", "node-2"]);
      expect(json[1]).toMatchObject({ lastSeenAt: "2026-12-25T10:05:00.000Z", agentVersion: "0.2.0" });
    }));

  test("server show prints every field, by slug or id", () =>
    session(async ({ state, acorn }) => {
      const server = addServer(state, "node-2", {
        endpoint: "https://10.0.0.2:7443",
        certificateFingerprint: "a".repeat(64),
      });
      const shown = await acorn("server", "show", "node-2");
      expect(shown.out).toMatch(/^Slug\s+node-2\n/);
      expect(shown.out).toMatch(/Endpoint\s+https:\/\/10\.0\.0\.2:7443\n/);
      expect(shown.out).toMatch(/Base domain\s+instance default\n/);
      expect(shown.out).toMatch(/Certificate SHA-256\s+a{64}\n/);
      expect(JSON.parse((await acorn("server", "show", server.id, "--json")).out)).toMatchObject({ id: server.id });
      expect((await acorn("server", "show", "node-9")).err).toContain('Server "node-9" not found');
    }));

  test("server token rotates the join token", () =>
    session(async ({ state, acorn }) => {
      await acorn("server", "add", "node-2");
      const rotated = await acorn("server", "token", "node-2");
      expect(rotated.code).toBe(0);
      expect(state.tokens).toHaveLength(2);
      expect(rotated.out).toContain(`New join token for server node-2.\n\nJoin token, valid until`);
      expect(rotated.out).toContain(String(state.tokens[1]));
      expect(JSON.parse((await acorn("server", "token", "node-2", "--json")).out)).toEqual({
        joinToken: state.tokens[2],
        joinCommand: expect.any(String),
        expiresAt: "2026-12-25T11:00:00.000Z",
      });
    }));

  test("server remove, and SERVER_IN_USE explained", () =>
    session(async ({ state, acorn }) => {
      addServer(state, "node-2");
      const removed = await acorn("server", "remove", "node-2", "--json");
      expect(JSON.parse(removed.out)).toMatchObject({ server: { slug: "node-2" }, accepted: { status: "accepted" } });
      expect(state.servers.at(-1)?.status).toBe("removing");

      const refused = await acorn("server", "remove", "local");
      expect(refused.code).toBe(1);
      expect(refused.err).toContain("Server still hosts environments (SERVER_IN_USE)");
      expect(refused.err).toContain("acorn env update <env> --server <other>");
    }));
});

describe("environments on servers", () => {
  test("env create --server sends the server id, env list shows the server", () =>
    session(async ({ state, acorn }) => {
      const server = addServer(state, "node-2", { status: "online" });
      const created = await acorn("env", "create", "staging", "--server", "node-2");
      expect(created).toMatchObject({ code: 0 });
      expect(created.out).toBe("Created environment staging in project shop, on server node-2.\n");
      expect(state.environments.at(-1)).toMatchObject({ slug: "staging", serverId: server.id });

      const list = await acorn("env", "list");
      expect(list.out).toMatch(/production\s+production\s+permanent\s+active\s+local\s+/);
      expect(list.out).toMatch(/staging\s+staging\s+permanent\s+active\s+node-2\s+/);
      const json = JSON.parse((await acorn("env", "list", "--json")).out);
      expect(json[1]).toMatchObject({ slug: "staging", serverId: server.id });

      expect((await acorn("env", "create", "qa", "--server", "node-9")).err).toContain('Server "node-9" not found');
    }));

  test("--server local and env list need no server route", () =>
    session(async ({ state, acorn }) => {
      state.serversUnavailable = true;
      const created = await acorn("env", "create", "staging", "--server", "local", "--json");
      expect(JSON.parse(created.out)).toMatchObject({ slug: "staging", serverId: LOCAL_SERVER_ID });
      expect((await acorn("env", "list")).out).toMatch(/staging\s+staging\s+permanent\s+active\s+local\s+/);
      expect((await acorn("server", "list")).err).toContain("(NOT_IMPLEMENTED)");
    }));

  test("env update --server moves an environment", () =>
    session(async ({ state, acorn }) => {
      const server = addServer(state, "node-2", { status: "online" });
      const moved = await acorn("env", "update", "production", "--server", "node-2");
      expect(moved.out).toBe("Moved environment production to server node-2; its next deployments run there.\n");
      expect(state.environments[0]?.serverId).toBe(server.id);
      const renamed = JSON.parse((await acorn("env", "update", "production", "--name", "Prod", "--json")).out);
      expect(renamed).toMatchObject({ name: "Prod", serverId: server.id });
    }));

  test("explains ENVIRONMENT_HAS_DEPLOYMENTS and NETWORK_SCOPE_SPANS_SERVERS", () =>
    session(async ({ state, acorn }) => {
      addServer(state, "node-2", { status: "online" });
      state.busy.add(String(state.environments[0]?.id));
      const busy = await acorn("env", "update", "production", "--server", "node-2");
      expect(busy.code).toBe(1);
      expect(busy.err).toContain("(ENVIRONMENT_HAS_DEPLOYMENTS)");
      expect(busy.err).toContain("Stop or delete its resources first");

      const project = state.projects[0];
      if (project) project.defaults = { network: { scope: "project" } };
      const spans = await acorn("env", "create", "staging", "--server", "node-2");
      expect(spans.code).toBe(1);
      expect(spans.err).toContain("Project network spans several servers (NETWORK_SCOPE_SPANS_SERVERS)");
      expect(spans.err).toContain("acorn project update --network-scope environment");
    }));

  test("explains AGENT_UNREACHABLE when the server of the environment is offline", () =>
    session(async ({ state, acorn }) => {
      const server = addServer(state, "node-2", { status: "offline" });
      const production = state.environments[0];
      if (production) production.serverId = server.id;
      addResource(state, String(production?.id), "web");
      const result = await acorn("deploy", "web");
      expect(result.code).toBe(1);
      expect(result.err).toContain("Agent unreachable (AGENT_UNREACHABLE): Server node-2 is offline");
      expect(result.err).toContain("`acorn server list` shows it online");
    }));
});

describe("acorn domain list", () => {
  test("shows the certificate status, issuer and expiry", () =>
    session(async ({ state, acorn }) => {
      const resource = addResource(state, String(state.environments[0]?.id), "web");
      const at = new Date("2026-12-25T10:00:00.000Z");
      state.domains.push(
        {
          id: "0194f5a0-0000-7000-8000-0000000000d1",
          resourceId: resource.id,
          host: "web-production-shop.acorn.test",
          origin: "platform",
          primary: true,
          redirectPermanent: true,
          certificate: {
            status: "valid",
            issuer: "Caddy Local Authority",
            notAfter: new Date("2027-01-01T00:00:00.000Z"),
          },
          createdAt: at,
          updatedAt: at,
        },
        {
          id: "0194f5a0-0000-7000-8000-0000000000d2",
          resourceId: resource.id,
          host: "shop.example.com",
          origin: "custom",
          primary: false,
          redirectPermanent: true,
          certificate: { status: "pending" },
          createdAt: at,
          updatedAt: at,
        }
      );
      const list = await acorn("domain", "list", "web");
      expect(list.out).toMatch(/^HOST\s+ORIGIN\s+PRIMARY\s+TLS\s+CERTIFICATE\s+ISSUER\s+EXPIRES\s+ID\n/);
      expect(list.out).toMatch(
        /web-production-shop\.acorn\.test\s+platform\s+yes\s+inherited\s+valid\s+Caddy Local Authority\s+2027-01-01T00:00:00Z/
      );
      expect(list.out).toMatch(/shop\.example\.com\s+custom\s+no\s+inherited\s+pending\s+-\s+-\s+/);
      const json = JSON.parse((await acorn("domain", "list", "web", "--json")).out);
      expect(json[0].certificate).toEqual({
        status: "valid",
        issuer: "Caddy Local Authority",
        notAfter: "2027-01-01T00:00:00.000Z",
      });
    }));
});
