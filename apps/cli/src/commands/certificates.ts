import { readFile } from "node:fs/promises";
import { unwrap } from "@neotamia/ntacorn-api-client";
import type { ManualCertificate, UploadManualCertificate } from "@neotamia/ntacorn-contracts";
import { booleanOption, stringOption } from "../args";
import type { Command, Context } from "../context";
import { CliError, usageError } from "../errors";
import { emit, formatDate, renderFields, renderTable } from "../output";
import { resolveResource } from "../scope";

// `acorn domain certificate` (lot AE, M5-L): shows, uploads or removes the manual certificate of a
// domain. The PEM files are read here and sent once; the key is never printed nor returned.
// `acorn domain certificates check` (NTA-105) runs the daily expiry check now.

async function readPem(file: string, what: string): Promise<string> {
  try {
    return await readFile(file, "utf8");
  } catch {
    throw new CliError(`Cannot read the ${what} file ${file}.`);
  }
}

/** The domain `host` of the resource. */
async function domainOf(context: Context, resourceRef: string, host: string) {
  const resource = await resolveResource(context, resourceRef);
  const client = await context.client();
  const { items } = await unwrap(client.api.v1.resources({ resourceId: resource.id }).domains.get());
  const domain = items.find(item => item.host === host.toLowerCase());
  if (!domain) throw new CliError(`Domain "${host}" is not attached to ${resource.slug}.`);
  return { resource, domain, client };
}

const describe = (certificate: ManualCertificate): string =>
  renderFields([
    ["Certificate", certificate.id],
    ["Hosts", certificate.hosts.join(", ")],
    ["Subject", certificate.subject || "-"],
    ["Issuer", certificate.issuer || "-"],
    ["Valid from", formatDate(certificate.notBefore)],
    ["Expires", formatDate(certificate.notAfter)],
    ["SHA-256", certificate.fingerprint],
  ]);

export const domainCertificate: Command = {
  name: "domain certificate",
  usage: "acorn domain certificate <resource> <host> [--cert <file> --key <file> [--chain <file>] | --remove]",
  summary: "Show, upload (PEM files) or remove the manual TLS certificate of a domain",
  options: {
    cert: { type: "string" },
    key: { type: "string" },
    chain: { type: "string" },
    remove: { type: "boolean" },
  },
  async run(context) {
    const { values, positionals } = context.args;
    const [resourceRef, host, ...extra] = positionals;
    if (!resourceRef || !host) throw usageError("Missing <resource> or <host>.");
    if (extra.length > 0) throw usageError(`Unexpected argument: ${extra[0]}`);
    const cert = stringOption(values, "cert");
    const key = stringOption(values, "key");
    const chain = stringOption(values, "chain");
    const remove = booleanOption(values, "remove");
    if (remove && (cert ?? key ?? chain) !== undefined) throw usageError("--remove takes no certificate file.");
    if ((cert === undefined) !== (key === undefined)) throw usageError("Pass --cert and --key together.");
    if (chain !== undefined && cert === undefined) throw usageError("--chain goes with --cert and --key.");

    const { domain, client } = await domainOf(context, resourceRef, host);
    const certificate = client.api.v1.domains({ domainId: domain.id }).certificate;
    if (remove) {
      const accepted = await unwrap(certificate.delete());
      emit(context, accepted, () => `Removed the manual certificate of ${domain.host}.\n`);
      return;
    }
    if (cert !== undefined && key !== undefined) {
      const body: UploadManualCertificate = {
        certificatePem: await readPem(cert, "certificate"),
        keyPem: await readPem(key, "key"),
        ...(chain === undefined ? {} : { chainPem: await readPem(chain, "chain") }),
      };
      const uploaded = await unwrap(certificate.put(body));
      emit(context, uploaded, () => {
        const strategy =
          domain.tls === "manual"
            ? "Redeploy the resource if the domain was not serving it yet."
            : "Set the domain's TLS strategy to manual, then redeploy, to serve it.";
        return `Uploaded the manual certificate of ${domain.host}.\n${describe(uploaded)}${strategy}\n`;
      });
      return;
    }
    const current = await unwrap(certificate.get());
    emit(context, current, () => describe(current));
  },
};

export const domainCertificatesCheck: Command = {
  name: "domain certificates check",
  usage: "acorn domain certificates check",
  summary: "Run the certificate expiry check now and list the alerts it sent (instance owners)",
  async run(context) {
    const [extra] = context.args.positionals;
    if (extra !== undefined) throw usageError(`Unexpected argument: ${extra}`);
    const client = await context.client();
    const checked = await unwrap(client.api.v1.certificates["expiry-check"].post());
    emit(context, checked, () =>
      renderTable(
        ["HOST", "STRATEGY", "EXPIRES", "DAYS LEFT", "THRESHOLD"],
        checked.items.map(alert => [
          alert.host,
          alert.strategy,
          formatDate(alert.notAfter),
          String(alert.daysLeft),
          `J-${alert.thresholdDays}`,
        ]),
        "No certificate reached a new expiry threshold: no alert sent."
      )
    );
  },
};
