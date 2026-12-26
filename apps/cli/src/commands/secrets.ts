import { readFile } from "node:fs/promises";
import { unwrap } from "@neotamia/ntacorn-api-client";
import type {
  SecretProviderConfig,
  SecretProviderKind,
  SecretProviderScope,
  SecretProviderSettings,
} from "@neotamia/ntacorn-contracts";
import { positionalArguments, stringOption } from "../args";
import type { Command, Context } from "../context";
import { CliError, usageError } from "../errors";
import { emit, formatDate, renderTable } from "../output";
import { environmentOf, isUuid, resolveProject } from "../scope";

// Secret providers of M5 (lot AA, spec M5 2): Infisical, Doppler and Vault, their bindings to a
// project or an environment, and the frozen versions of a deployment's secrets. Credentials are
// read from a file or standard input (`-`), never from the command line, which `ps` shows; the
// API never gives them back.

const KINDS = ["infisical", "doppler", "vault"] as const;

/** A credential from `--<name>-file <path>`, `-` for standard input. */
async function credential(context: Context, option: string): Promise<string> {
  const path = stringOption(context.args.values, option);
  if (!path) throw usageError(`Missing --${option} <file> (- for standard input).`);
  let text: string;
  try {
    text = path === "-" ? await context.io.readStdin() : await readFile(path, "utf8");
  } catch {
    throw new CliError(`Cannot read ${path === "-" ? "the standard input" : `the file ${path}`}.`);
  }
  const value = text.trim();
  if (!value) throw new CliError(`The credential of --${option} is empty.`);
  return value;
}

const required = (context: Context, option: string): string => {
  const value = stringOption(context.args.values, option);
  if (!value) throw usageError(`Missing --${option}.`);
  return value;
};

async function settingsOf(context: Context, kind: (typeof KINDS)[number]): Promise<SecretProviderSettings> {
  const values = context.args.values;
  switch (kind) {
    case "infisical": {
      const siteUrl = stringOption(values, "site-url");
      return {
        kind,
        ...(siteUrl ? { siteUrl } : {}),
        clientId: required(context, "client-id"),
        clientSecret: await credential(context, "client-secret-file"),
      };
    }
    case "doppler": {
      const apiUrl = stringOption(values, "api-url");
      return { kind, ...(apiUrl ? { apiUrl } : {}), token: await credential(context, "token-file") };
    }
    case "vault": {
      const namespace = stringOption(values, "namespace");
      const roleId = stringOption(values, "role-id");
      const mount = stringOption(values, "auth-mount");
      const auth = roleId
        ? {
            method: "approle" as const,
            roleId,
            secretId: await credential(context, "secret-id-file"),
            ...(mount ? { mount } : {}),
          }
        : { method: "token" as const, token: await credential(context, "token-file") };
      return { kind, address: required(context, "address"), ...(namespace ? { namespace } : {}), auth };
    }
  }
}

const SETTING_OPTIONS = {
  "site-url": { type: "string" },
  "client-id": { type: "string" },
  "client-secret-file": { type: "string" },
  "api-url": { type: "string" },
  "token-file": { type: "string" },
  address: { type: "string" },
  namespace: { type: "string" },
  "role-id": { type: "string" },
  "secret-id-file": { type: "string" },
  "auth-mount": { type: "string" },
} as const;

async function listProviders(context: Context): Promise<SecretProviderConfig[]> {
  const client = await context.client();
  return (await unwrap(client.api.v1["secret-providers"].get())).items;
}

/** A provider by name or id. */
export async function resolveProvider(context: Context, ref: string): Promise<SecretProviderConfig> {
  const provider = (await listProviders(context)).find(item => item.name === ref || item.id === ref);
  if (!provider) throw new CliError(`Secret provider "${ref}" not found. Run \`acorn secret-provider list\`.`);
  return provider;
}

export const providerAdd: Command = {
  name: "secret-provider add",
  usage:
    "acorn secret-provider add <name> --kind vault --address <url> (--token-file <file> | --role-id <id> --secret-id-file <file>)\n" +
    "       acorn secret-provider add <name> --kind infisical --client-id <id> --client-secret-file <file> [--site-url <url>]\n" +
    "       acorn secret-provider add <name> --kind doppler --token-file <file> [--api-url <url>]",
  summary: "Add a secret provider of the organization; its credentials are read from a file or - (stdin)",
  options: { kind: { type: "string" }, ...SETTING_OPTIONS },
  async run(context) {
    const [name] = positionalArguments(context.args.positionals, ["name"]);
    const kind = stringOption(context.args.values, "kind");
    if (!kind || !(KINDS as readonly string[]).includes(kind))
      throw usageError(`--kind must be one of ${KINDS.join(", ")}.`);
    const typed = kind as (typeof KINDS)[number];
    const client = await context.client();
    const provider = await unwrap(
      client.api.v1["secret-providers"].post({ name, kind: typed, settings: await settingsOf(context, typed) })
    );
    emit(context, provider, () => `Added ${provider.kind} provider ${provider.name} (${provider.id}).\n`);
  },
};

export const providerUpdate: Command = {
  name: "secret-provider update",
  usage: "acorn secret-provider update <provider> [--name <name>] [the settings options of `add`, all of them]",
  summary: "Rename a secret provider or replace its settings as a whole",
  options: { name: { type: "string" }, ...SETTING_OPTIONS },
  async run(context) {
    const [ref] = positionalArguments(context.args.positionals, ["provider"]);
    const provider = await resolveProvider(context, ref);
    const name = stringOption(context.args.values, "name");
    const changesSettings = Object.keys(SETTING_OPTIONS).some(option => context.args.values[option] !== undefined);
    if (!name && !changesSettings) throw usageError("Pass --name or the settings to replace.");
    const settings =
      changesSettings && provider.kind !== "builtin" ? await settingsOf(context, provider.kind) : undefined;
    const client = await context.client();
    const updated = await unwrap(
      client.api.v1["secret-providers"]({ providerId: provider.id }).patch({
        ...(name ? { name } : {}),
        ...(settings ? { settings } : {}),
      })
    );
    emit(context, updated, () => `Updated provider ${updated.name}.\n`);
  },
};

export const providerList: Command = {
  name: "secret-provider list",
  usage: "acorn secret-provider list",
  summary: "List the secret providers (their credentials are never shown)",
  async run(context) {
    const providers = await listProviders(context);
    emit(context, providers, () =>
      renderTable(
        ["NAME", "KIND", "ENDPOINT", "UPDATED", "ID"],
        providers.map(provider => [
          provider.name,
          provider.kind,
          provider.endpoint ?? "-",
          formatDate(provider.updatedAt),
          provider.id,
        ]),
        "No secret provider. Run `acorn secret-provider add <name> --kind <kind>`."
      )
    );
  },
};

export const providerTest: Command = {
  name: "secret-provider test",
  usage: "acorn secret-provider test <provider>",
  summary: "Check the credentials of a secret provider, without reading a secret",
  async run(context) {
    const [ref] = positionalArguments(context.args.positionals, ["provider"]);
    const provider = await resolveProvider(context, ref);
    const client = await context.client();
    const result = await unwrap(client.api.v1["secret-providers"]({ providerId: provider.id }).test.post());
    emit(context, result, () =>
      result.ok
        ? `Provider ${provider.name}: OK.\n`
        : `Provider ${provider.name} failed:\n${result.issues.map(issue => `  ${issue.code}: ${issue.message}`).join("\n")}\n`
    );
    return result.ok ? 0 : 1;
  },
};

export const providerRemove: Command = {
  name: "secret-provider remove",
  usage: "acorn secret-provider remove <provider>",
  summary: "Remove a secret provider and its bindings; running deployments keep their frozen values",
  async run(context) {
    const [ref] = positionalArguments(context.args.positionals, ["provider"]);
    const provider = await resolveProvider(context, ref);
    const client = await context.client();
    const result = await unwrap(client.api.v1["secret-providers"]({ providerId: provider.id }).delete());
    emit(context, result, () => `Removed provider ${provider.name}.\n`);
  },
};

/** The scope of a binding, from the options of its provider's kind. */
function scopeOf(context: Context, kind: SecretProviderKind): SecretProviderScope {
  const path = stringOption(context.args.values, "path");
  switch (kind) {
    case "infisical":
      return {
        kind,
        projectId: required(context, "workspace"),
        environment: required(context, "slug"),
        ...(path ? { path } : {}),
      };
    case "doppler":
      return { kind, project: required(context, "doppler-project"), config: required(context, "config") };
    case "vault": {
      const mount = stringOption(context.args.values, "mount");
      if (!path) throw usageError("Missing --path.");
      return { kind, path, ...(mount ? { mount } : {}) };
    }
    case "builtin":
      return { kind };
  }
}

export const providerBind: Command = {
  name: "secret-provider bind",
  usage:
    "acorn secret-provider bind <provider> [-p <project>] [-e <env> | --all-environments]\n" +
    "       (vault) --path <path> [--mount <kv mount>]\n" +
    "       (infisical) --workspace <project id> --slug <environment slug> [--path </folder>]\n" +
    "       (doppler) --doppler-project <project> --config <config>",
  summary: "Bind a provider to a project, or to one of its environments: secret keys are relative to it",
  options: {
    "all-environments": { type: "boolean" },
    path: { type: "string" },
    mount: { type: "string" },
    workspace: { type: "string" },
    slug: { type: "string" },
    "doppler-project": { type: "string" },
    config: { type: "string" },
  },
  async run(context) {
    const [ref] = positionalArguments(context.args.positionals, ["provider"]);
    const provider = await resolveProvider(context, ref);
    const project = await resolveProject(context);
    const envRef = stringOption(context.args.values, "env");
    if (envRef && context.args.values["all-environments"] === true)
      throw usageError("Pass either --env or --all-environments.");
    const environment = envRef ? await environmentOf(context, project, envRef) : undefined;
    const client = await context.client();
    const binding = await unwrap(
      client.api.v1["secret-providers"]({ providerId: provider.id }).bindings.post({
        projectId: project.id,
        ...(environment ? { environmentId: environment.id } : {}),
        scope: scopeOf(context, provider.kind),
      })
    );
    emit(
      context,
      binding,
      () =>
        `Bound ${provider.name} to ${project.slug}${environment ? `/${environment.slug}` : " (every environment)"} (${binding.id}).\n`
    );
  },
};

export const providerBindings: Command = {
  name: "secret-provider bindings",
  usage: "acorn secret-provider bindings <provider>",
  summary: "List the projects and environments a provider is bound to",
  async run(context) {
    const [ref] = positionalArguments(context.args.positionals, ["provider"]);
    const provider = await resolveProvider(context, ref);
    const client = await context.client();
    const { items } = await unwrap(client.api.v1["secret-providers"]({ providerId: provider.id }).bindings.get());
    emit(context, items, () =>
      renderTable(
        ["PROJECT", "ENVIRONMENT", "SCOPE", "ID"],
        items.map(binding => {
          const { kind: _kind, ...scope } = binding.scope;
          return [
            binding.projectId,
            binding.environmentId ?? "(all)",
            Object.entries(scope)
              .map(([key, value]) => `${key}=${value}`)
              .join(" "),
            binding.id,
          ];
        }),
        `Provider ${provider.name} is not bound. Run \`acorn secret-provider bind ${provider.name}\`.`
      )
    );
  },
};

export const providerUnbind: Command = {
  name: "secret-provider unbind",
  usage: "acorn secret-provider unbind <provider> <binding id>",
  summary: "Remove a binding of a provider",
  async run(context) {
    const [ref, bindingId] = positionalArguments(context.args.positionals, ["provider", "binding id"]);
    if (!isUuid(bindingId)) throw usageError("The binding id is a UUID (see `acorn secret-provider bindings`).");
    const provider = await resolveProvider(context, ref);
    const client = await context.client();
    const result = await unwrap(
      client.api.v1["secret-providers"]({ providerId: provider.id }).bindings({ bindingId }).delete()
    );
    emit(context, result, () => `Removed binding ${bindingId}.\n`);
  },
};

export const deploymentSecrets: Command = {
  name: "secret versions",
  usage: "acorn secret versions <deployment id>",
  summary: "Show the versions of the secrets a deployment runs with (never their values)",
  async run(context) {
    const [deploymentId] = positionalArguments(context.args.positionals, ["deployment id"]);
    if (!isUuid(deploymentId)) throw usageError("The deployment id is a UUID (see `acorn status`).");
    const client = await context.client();
    const { items } = await unwrap(client.api.v1.deployments({ deploymentId }).secrets.get());
    emit(context, items, () =>
      renderTable(
        ["KEY", "PROVIDER", "REFERENCE", "VERSION", "FROZEN"],
        items.map(secret => [
          secret.key,
          secret.ref.provider,
          secret.ref.key,
          secret.version,
          formatDate(secret.createdAt),
        ]),
        "This deployment has no secret."
      )
    );
  },
};
