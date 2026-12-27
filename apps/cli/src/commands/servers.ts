import { unwrap } from "@neotamia/ntacorn-api-client";
import type { RotateJoinTokenResult, Server } from "@neotamia/ntacorn-contracts";
import { stringOption } from "../args";
import type { Command, Context } from "../context";
import { usageError } from "../errors";
import { emit, formatDate, renderFields, renderTable } from "../output";
import { listServers, resolveServer } from "../scope";

// Servers of M2 (spec M2 2.1, 6.2 lot N). The join token and command come back only from a
// creation or a rotation: the API stores the token's hash alone (I22).

function serverArgument(context: Context): string {
  const [ref, ...extra] = context.args.positionals;
  if (!ref) throw usageError("Missing <server> slug.");
  if (extra.length > 0) throw usageError(`Unexpected argument: ${extra[0]}`);
  return ref;
}

const ONCE_WARNING = (slug: string) =>
  `Save the token and the join command now: they are not shown again. ` +
  `\`acorn server token ${slug}\` issues a new token, which revokes this one.\n`;

/** The secret part of a creation or rotation, printed once. */
function renderJoin(slug: string, join: RotateJoinTokenResult): string {
  return (
    `\nJoin token, valid until ${formatDate(join.expiresAt)}:\n${join.joinToken}\n` +
    `\nJoin command, to run on the node:\n${join.joinCommand}\n\n${ONCE_WARNING(slug)}`
  );
}

/** Prints a join result: JSON on stdout with the warning on stderr, or text with the warning last. */
function emitJoin(context: Context, slug: string, result: RotateJoinTokenResult, intro: string) {
  if (context.json) context.io.stderr(`acorn: ${ONCE_WARNING(slug)}`);
  emit(context, result, () => intro + renderJoin(slug, result));
}

export const serverAdd: Command = {
  name: "server add",
  usage: "acorn server add <slug> [--name <name>] [--base-domain <host>] [--endpoint-host <host>]",
  summary: "Register a remote server and print its one-time join token and command",
  options: { name: { type: "string" }, "base-domain": { type: "string" }, "endpoint-host": { type: "string" } },
  async run(context) {
    const slug = serverArgument(context);
    const baseDomain = stringOption(context.args.values, "base-domain")?.toLowerCase();
    // The only host the agent may join from (security review L5); without it, any host.
    const expectedEndpointHost = stringOption(context.args.values, "endpoint-host");
    const client = await context.client();
    const result = await unwrap(
      client.api.v1.servers.post({
        slug,
        name: stringOption(context.args.values, "name") ?? slug,
        ...(baseDomain === undefined ? {} : { baseDomain }),
        ...(expectedEndpointHost === undefined ? {} : { expectedEndpointHost }),
      })
    );
    const { server } = result;
    emitJoin(
      context,
      server.slug,
      result,
      `Created server ${server.slug} (${server.id}), ${server.status} until its agent joins.\n`
    );
  },
};

export const serverToken: Command = {
  name: "server token",
  usage: "acorn server token <server>",
  summary: "Issue a new join token for a server, revoking its unused ones",
  async run(context) {
    const server = await resolveServer(context, serverArgument(context));
    const client = await context.client();
    const result = await unwrap(client.api.v1.servers({ serverId: server.id })["join-token"].post());
    emitJoin(context, server.slug, result, `New join token for server ${server.slug}.\n`);
  },
};

export const serverList: Command = {
  name: "server list",
  usage: "acorn server list",
  summary: "List the servers with their status, agent and certificate",
  async run(context) {
    const servers = await listServers(context);
    emit(context, servers, () =>
      renderTable(
        ["SLUG", "KIND", "STATUS", "LAST SEEN", "AGENT", "DOCKER", "CERTIFICATE EXPIRES", "ID"],
        servers.map(server => [
          server.slug,
          server.kind,
          server.status,
          formatDate(server.lastSeenAt),
          server.agentVersion ?? "-",
          server.dockerVersion ?? "-",
          formatDate(server.certificateExpiresAt),
          server.id,
        ]),
        "No server. Run `acorn server add <slug>`."
      )
    );
  },
};

export function describeServer(server: Server): string {
  return renderFields([
    ["Slug", server.slug],
    ["Name", server.name],
    ["ID", server.id],
    ["Kind", server.kind],
    ["Status", server.status],
    ["Endpoint", server.endpoint ?? "-"],
    ["Expected endpoint host", server.expectedEndpointHost ?? "any"],
    ["Base domain", server.baseDomain ?? "instance default"],
    ["Agent version", server.agentVersion ?? "-"],
    ["Docker version", server.dockerVersion ?? "-"],
    ["Last seen", formatDate(server.lastSeenAt)],
    ["Certificate expires", formatDate(server.certificateExpiresAt)],
    ["Certificate SHA-256", server.certificateFingerprint ?? "-"],
    ["Created", formatDate(server.createdAt)],
  ]);
}

export const serverShow: Command = {
  name: "server show",
  usage: "acorn server show <server>",
  summary: "Show one server",
  async run(context) {
    const found = await resolveServer(context, serverArgument(context));
    const client = await context.client();
    const server = await unwrap(client.api.v1.servers({ serverId: found.id }).get());
    emit(context, server, () => describeServer(server));
  },
};

export const serverRemove: Command = {
  name: "server remove",
  usage: "acorn server remove <server>",
  summary: "Remove a server that no environment uses any more",
  async run(context) {
    const server = await resolveServer(context, serverArgument(context));
    const client = await context.client();
    const accepted = await unwrap(client.api.v1.servers({ serverId: server.id }).delete());
    emit(
      context,
      { server, accepted },
      () => `Removing server ${server.slug} (${server.id}); its agent is no longer called.\n`
    );
  },
};
