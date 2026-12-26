import { unwrap } from "@neotamia/ntacorn-api-client";
import {
  DATABASE_ENGINES_EXECUTABLE,
  POSTGRES_IMAGES,
  TLS_STRATEGIES,
  isReservedEnvKey,
  type CreateDomain,
  type ResourceSpec,
  type ResourceVolume,
  type TlsStrategy,
  type VariableInput,
  type VariableProfile,
} from "@neotamia/ntacorn-contracts";
import { booleanOption, integerOption, stringOption } from "../args";
import type { Command, Context } from "../context";
import { CliError, usageError } from "../errors";
import { emit, formatDate, renderTable } from "../output";
import { resolveEnvironment, resolveResource } from "../scope";
import { resolveProvider } from "./secrets";

/** The newest postgres major NTAcorn pins (POSTGRES_IMAGES), the default version of a database. */
export const DEFAULT_POSTGRES_VERSION =
  Object.keys(POSTGRES_IMAGES).toSorted((a, b) => Number(b) - Number(a))[0] ?? "17";

export const resourceCreate: Command = {
  name: "resource create",
  usage:
    "acorn resource create <slug> (--image <ref> | --git <url> [--ref <ref>]) [--port <port>] [--type application|container] [--name <name>] [--volume <name>:<path>[:retain|delete]]...\n" +
    `       acorn resource create <slug> --type database [--engine postgres] [--version <version>] [--name <name>]`,
  summary:
    "Create an application from an image or a Git repository, exposed over HTTP with --port, " +
    `or a PostgreSQL database (--type database, version ${DEFAULT_POSTGRES_VERSION} by default)`,
  options: {
    image: { type: "string" },
    git: { type: "string" },
    ref: { type: "string" },
    port: { type: "string" },
    type: { type: "string" },
    name: { type: "string" },
    volume: { type: "string", multiple: true },
    engine: { type: "string" },
    version: { type: "string" },
  },
  async run(context) {
    const { values, positionals } = context.args;
    const [slug, ...extra] = positionals;
    if (!slug) throw usageError("Missing <slug> of the resource.");
    if (extra.length > 0) throw usageError(`Unexpected argument: ${extra[0]}`);
    if (stringOption(values, "type") === "database") return createDatabase(context, slug);
    if (stringOption(values, "engine") !== undefined || stringOption(values, "version") !== undefined)
      throw usageError("--engine and --version only apply to --type database.");
    const image = stringOption(values, "image");
    const git = stringOption(values, "git");
    const ref = stringOption(values, "ref");
    if ((image === undefined) === (git === undefined)) throw usageError("Pass exactly one of --image and --git.");
    if (ref !== undefined && git === undefined) throw usageError("--ref only applies to --git.");
    const type = stringOption(values, "type") ?? "application";
    if (type !== "application" && type !== "container")
      throw usageError("--type must be application, container or database.");
    const port = integerOption(values, "port", 1, 65535);
    const volumeValues = values.volume;
    const volumes = (Array.isArray(volumeValues) ? volumeValues : []).map(entry => parseVolume(String(entry)));
    const spec: ResourceSpec = {
      type,
      source:
        image === undefined
          ? { kind: "git", repository: { url: git as string, ...(ref === undefined ? {} : { ref }) } }
          : { kind: "image", image },
      ...(port === undefined ? {} : { exposure: { http: { port } } }),
      ...(volumes.length === 0 ? {} : { volumes }),
    };
    const { environment } = await resolveEnvironment(context);
    const client = await context.client();
    const resource = await unwrap(
      client.api.v1
        .environments({ environmentId: environment.id })
        .resources.post({ slug, name: stringOption(values, "name") ?? slug, spec })
    );
    emit(context, resource, () => `Created resource ${resource.slug} (${resource.id}) in ${environment.slug}.\n`);
  },
};

/**
 * A database resource (M5-J): the engine's official image at `--version`, pinned by digest for the
 * releases NTAcorn knows, never exposed. The pipeline gives it its retained `data` volume, and the
 * API generates its POSTGRES_PASSWORD and DATABASE_URL as secret variables (lot AD).
 */
async function createDatabase(context: Context, slug: string): Promise<void> {
  const { values } = context.args;
  for (const flag of ["image", "git", "ref", "port", "volume"])
    if (values[flag] !== undefined) throw usageError(`--${flag} does not apply to a database.`);
  const engine = stringOption(values, "engine") ?? "postgres";
  if (!(DATABASE_ENGINES_EXECUTABLE as readonly string[]).includes(engine))
    throw usageError(`--engine must be ${DATABASE_ENGINES_EXECUTABLE.join(" or ")}, the engines NTAcorn runs.`);
  const version = stringOption(values, "version") ?? DEFAULT_POSTGRES_VERSION;
  if (!/^[0-9][0-9A-Za-z.-]{0,63}$/.test(version))
    throw usageError(`--version expects a ${engine} version such as 17 or 17.2, got "${version}".`);
  const spec: ResourceSpec = { type: "database", engine: "postgres", version };
  const { environment } = await resolveEnvironment(context);
  const client = await context.client();
  const resource = await unwrap(
    client.api.v1
      .environments({ environmentId: environment.id })
      .resources.post({ slug, name: stringOption(values, "name") ?? slug, spec })
  );
  emit(
    context,
    resource,
    () =>
      `Created database ${resource.slug} (${engine} ${version}, ${resource.id}) in ${environment.slug}. ` +
      `Its POSTGRES_PASSWORD and DATABASE_URL are secret variables; deploy it with \`acorn deploy ${resource.slug}\`.\n`
  );
}

/** `<name>:<mountPath>[:retain|delete]`; without a retention, the platform default applies. */
function parseVolume(text: string): ResourceVolume {
  const [name, mountPath, retention, ...extra] = text.split(":");
  if (!name || !mountPath?.startsWith("/") || extra.length > 0)
    throw usageError(`--volume expects <name>:<absolute path>[:retain|delete], got "${text}".`);
  if (retention !== undefined && retention !== "retain" && retention !== "delete")
    throw usageError(`Volume retention must be retain or delete, got "${retention}".`);
  return { name, mountPath, ...(retention === undefined ? {} : { retention }) };
}

export const resourceDelete: Command = {
  name: "resource delete",
  usage: "acorn resource delete <resource>",
  summary: "Delete a resource: its containers, its networks once unused, and its volumes not marked retain",
  async run(context) {
    const [resourceRef, ...extra] = context.args.positionals;
    if (!resourceRef) throw usageError("Missing <resource>.");
    if (extra.length > 0) throw usageError(`Unexpected argument: ${extra[0]}`);
    const resource = await resolveResource(context, resourceRef);
    const client = await context.client();
    const accepted = await unwrap(client.api.v1.resources({ resourceId: resource.id }).delete());
    emit(
      context,
      { resource, accepted },
      () => `Deleting resource ${resource.slug} (${resource.id}); the runtime cleans up in the background.\n`
    );
  },
};

/** `resource restart` and `resource stop`: the runtime of the resource's server acts in the background. */
function lifecycleCommand(action: "restart" | "stop", summary: string, done: string): Command {
  return {
    name: `resource ${action}`,
    usage: `acorn resource ${action} <resource>`,
    summary,
    async run(context) {
      const [resourceRef, ...extra] = context.args.positionals;
      if (!resourceRef) throw usageError("Missing <resource>.");
      if (extra.length > 0) throw usageError(`Unexpected argument: ${extra[0]}`);
      const resource = await resolveResource(context, resourceRef);
      const client = await context.client();
      const accepted = await unwrap(client.api.v1.resources({ resourceId: resource.id })[action].post());
      emit(context, { resource, accepted }, () => `${done} resource ${resource.slug} (${resource.id}).\n`);
    },
  };
}

export const resourceRestart = lifecycleCommand(
  "restart",
  "Restart the containers of a resource on its server, without a new deployment",
  "Restarting"
);
export const resourceStop = lifecycleCommand(
  "stop",
  "Stop the containers of a resource on its server; deploy it again to start it",
  "Stopping"
);

export const resourceConfig: Command = {
  name: "config",
  usage: "acorn config <resource>",
  summary: "Show the effective configuration of a resource and whether it differs from the active deployment",
  async run(context) {
    const [resourceRef, ...extra] = context.args.positionals;
    if (!resourceRef) throw usageError("Missing <resource>.");
    if (extra.length > 0) throw usageError(`Unexpected argument: ${extra[0]}`);
    const resource = await resolveResource(context, resourceRef);
    const client = await context.client();
    const view = await unwrap(client.api.v1.resources({ resourceId: resource.id })["effective-config"].get());
    emit(context, view, () => {
      const pending = view.pendingChanges
        ? "Pending changes: yes, the next deployment differs from the active one."
        : view.activeSpecHash
          ? "Pending changes: none."
          : "Pending changes: not deployed yet.";
      const env = view.config.variables.map(entry => entry.name);
      return (
        `Resource ${resource.slug}: spec hash ${view.currentSpecHash}` +
        `${view.activeSpecHash ? `, active ${view.activeSpecHash}` : ""}\n${pending}\n` +
        `Variables: ${env.length > 0 ? env.join(", ") : "none"}\n`
      );
    });
  },
};

export const domainAdd: Command = {
  name: "domain add",
  usage: `acorn domain add <resource> <host> [--tls ${TLS_STRATEGIES.join("|")}] [--primary]`,
  summary: "Attach a custom domain to an exposed resource",
  options: { tls: { type: "string" }, primary: { type: "boolean" } },
  async run(context) {
    const { values, positionals } = context.args;
    const [resourceRef, host, ...extra] = positionals;
    if (!resourceRef || !host) throw usageError("Usage: acorn domain add <resource> <host>");
    if (extra.length > 0) throw usageError(`Unexpected argument: ${extra[0]}`);
    const tls = stringOption(values, "tls");
    if (tls !== undefined && !(TLS_STRATEGIES as readonly string[]).includes(tls))
      throw usageError(`--tls must be one of ${TLS_STRATEGIES.join(", ")}.`);
    const body: CreateDomain = {
      host: host.toLowerCase(),
      ...(tls === undefined ? {} : { tls: tls as TlsStrategy }),
      ...(booleanOption(values, "primary") ? { primary: true } : {}),
    };
    const resource = await resolveResource(context, resourceRef);
    const client = await context.client();
    const domain = await unwrap(client.api.v1.resources({ resourceId: resource.id }).domains.post(body));
    emit(context, domain, () => `Attached ${domain.host} to ${resource.slug}.\n`);
  },
};

export const domainList: Command = {
  name: "domain list",
  usage: "acorn domain list <resource>",
  summary: "List the domains of a resource with their certificate status, issuer and expiry",
  async run(context) {
    const [resourceRef] = context.args.positionals;
    if (!resourceRef) throw usageError("Missing <resource>.");
    const resource = await resolveResource(context, resourceRef);
    const client = await context.client();
    const { items } = await unwrap(client.api.v1.resources({ resourceId: resource.id }).domains.get());
    emit(context, items, () =>
      renderTable(
        ["HOST", "ORIGIN", "PRIMARY", "TLS", "CERTIFICATE", "ISSUER", "EXPIRES", "ID"],
        items.map(domain => [
          domain.host,
          domain.origin,
          domain.primary ? "yes" : "no",
          domain.tls ?? "inherited",
          domain.certificate.status,
          domain.certificate.issuer ?? "-",
          formatDate(domain.certificate.notAfter),
          domain.id,
        ]),
        "No domain."
      )
    );
  },
};

/** Values of VariableProfileSchema (the contracts export no list of them). */
const VARIABLE_PROFILES = ["default", "preview"] as const satisfies readonly VariableProfile[];

/**
 * Variables of a resource with --resource, else of the selected environment. `--profile preview`
 * (M3, NTA-25) addresses the overlay previews apply on top of the template environment's variables.
 */
async function variablesLevel(context: Context) {
  const client = await context.client();
  const resourceRef = stringOption(context.args.values, "resource");
  const profile = stringOption(context.args.values, "profile");
  if (profile !== undefined && !(VARIABLE_PROFILES as readonly string[]).includes(profile))
    throw usageError(`--profile must be one of ${VARIABLE_PROFILES.join(", ")}.`);
  if (resourceRef) {
    if (profile !== undefined)
      throw usageError("--profile applies to environment variables only; leave out --resource.");
    const resource = await resolveResource(context, resourceRef);
    const level = client.api.v1.resources({ resourceId: resource.id }).variables;
    return {
      label: `resource ${resource.slug}`,
      get: () => level.get(),
      put: (variables: VariableInput[]) => level.put({ variables }),
    };
  }
  const { environment } = await resolveEnvironment(context);
  const level = client.api.v1.environments({ environmentId: environment.id }).variables;
  const query = profile === undefined ? {} : { query: { profile: profile as VariableProfile } };
  return {
    label: `environment ${environment.slug}${profile === "preview" ? " (preview profile)" : ""}`,
    get: () => level.get(query),
    put: (variables: VariableInput[]) => level.put({ variables }, query),
  };
}

function parseAssignment(text: string): { key: string; value: string } {
  const index = text.indexOf("=");
  if (index <= 0) throw usageError(`Expected KEY=VALUE, got "${text.split("=")[0]}"`);
  const key = text.slice(0, index);
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) throw usageError(`Invalid variable name "${key}".`);
  if (isReservedEnvKey(key)) throw usageError(`"${key}" is reserved: the ACORN_ prefix belongs to the platform.`);
  return { key, value: text.slice(index + 1) };
}

export const varSet: Command = {
  name: "var set",
  usage:
    "acorn var set KEY=VALUE... [--secret] [--mount <path>] [--provider <provider>] [--resource <resource> | --profile default|preview]",
  summary:
    "Add or change variables of the environment, of a resource (--resource) or of the previews (--profile preview); " +
    "with --provider, KEY=<key in the provider> references a secret of that provider; --mount makes the secret a file",
  options: {
    secret: { type: "boolean" },
    mount: { type: "string" },
    provider: { type: "string" },
    resource: { type: "string" },
    profile: { type: "string" },
  },
  async run(context) {
    const assignments = context.args.positionals.map(parseAssignment);
    if (assignments.length === 0) throw usageError("Pass at least one KEY=VALUE.");
    const isSecret = booleanOption(context.args.values, "secret");
    const mountPath = stringOption(context.args.values, "mount");
    if (mountPath !== undefined && assignments.length !== 1) throw usageError("--mount takes one variable.");
    if (mountPath !== undefined && !mountPath.startsWith("/")) throw usageError("--mount takes an absolute path.");
    const providerRef = stringOption(context.args.values, "provider");
    const provider = providerRef ? await resolveProvider(context, providerRef) : undefined;
    const level = await variablesLevel(context);
    const { items } = await unwrap(level.get());

    // PUT replaces the whole level and the API never returns secret values, so an existing secret
    // can only be kept by setting it again. Refuse rather than delete it silently. A reference to a
    // provider holds no value: it is kept as is.
    const changed = new Set(assignments.map(assignment => assignment.key));
    const lost = items
      .filter(item => item.value === undefined && !item.secretRef && !changed.has(item.key))
      .map(item => item.key);
    if (lost.length > 0)
      throw new CliError(
        `The ${level.label} has secret variables the API does not return (${lost.join(", ")}). ` +
          "Set them again in the same command to keep them."
      );

    const merged = new Map<string, VariableInput>();
    for (const item of items) {
      const mount = item.mountPath ? { mountPath: item.mountPath } : {};
      if (item.secretRef) merged.set(item.key, { key: item.key, secretRef: item.secretRef, ...mount });
      else if (item.value !== undefined)
        merged.set(item.key, { key: item.key, value: item.value, isSecret: item.isSecret, ...mount });
    }
    for (const { key, value } of assignments) {
      const mount = mountPath ? { mountPath } : {};
      if (provider) merged.set(key, { key, secretRef: { provider: provider.id, key: value }, ...mount });
      else
        // A secret stays secret when set again, so keeping it never forces --secret on the others.
        merged.set(key, {
          key,
          value,
          isSecret: isSecret || mountPath !== undefined || items.some(item => item.key === key && item.isSecret),
          ...mount,
        });
    }
    const result = await unwrap(level.put([...merged.values()]));
    emit(context, result.items, () => `Set ${[...changed].join(", ")} on the ${level.label}.\n`);
  },
};

export const varList: Command = {
  name: "var list",
  usage: "acorn var list [--resource <resource> | --profile default|preview]",
  summary: "List the variables (secret values are never shown)",
  options: { resource: { type: "string" }, profile: { type: "string" } },
  async run(context) {
    const level = await variablesLevel(context);
    const { items } = await unwrap(level.get());
    emit(context, items, () =>
      renderTable(
        ["KEY", "VALUE", "UPDATED"],
        items.map(item => [
          item.key,
          item.secretRef
            ? `(secret ${item.secretRef.provider}:${item.secretRef.key})${item.mountPath ? ` file ${item.mountPath}` : ""}`
            : item.isSecret
              ? `(secret)${item.mountPath ? ` file ${item.mountPath}` : ""}`
              : (item.value ?? ""),
          formatDate(item.updatedAt),
        ]),
        `No variable on the ${level.label}.`
      )
    );
  },
};
