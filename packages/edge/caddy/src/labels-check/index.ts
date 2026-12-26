import { AcornError, issue, type Issue } from "@neotamia/ntacorn-contracts";

// NTA-119 (security review M12): caddy-docker-proxy merges the labels of every container into one
// Caddyfile. It drops a site block that does not adapt (an unknown directive), but a block that
// adapts and fails when Caddy provisions it (a bad regexp, a bad IP range...) makes Caddy refuse
// the whole configuration: no route, domain or certificate of any tenant changes until the label
// goes. Before a deployment with custom labels starts, its labels are rendered as caddy-docker-proxy
// would and `caddy validate` runs on them inside the edge container, with the edge's own modules.

const DEFAULT_SOCKET = "/var/run/docker.sock";
const REQUEST_TIMEOUT_MS = 10_000;
const VALIDATE_TIMEOUT_MS = 20_000;
/** Longest Caddy error kept in the issue. */
const MAX_MESSAGE = 300;

const SITE_KEY = /^caddy(?:_\d+)?$/;
const EDGE_KEY = /^caddy(?:_\d+)?(?:\.|$)/;
/** caddy-docker-proxy suffix that only orders repeated directives (`handle_0`, `handle_1`). */
const DIRECTIVE_INDEX = /_\d+$/;
/** The generator's templates; user values never hold one (custom-labels.ts refuses `{{`). */
const UPSTREAMS = /\{\{\s*upstreams[^}]*\}\}/g;

interface Node {
  value: string;
  children: Map<string, Node>;
}

const emptyNode = (): Node => ({ value: "", children: new Map() });

function render(name: string, node: Node, depth: number): string[] {
  const indent = "\t".repeat(depth);
  const head = [name.replace(DIRECTIVE_INDEX, ""), node.value].filter(Boolean).join(" ");
  if (node.children.size === 0) return [`${indent}${head}`];
  const inner = [...node.children.keys()]
    .toSorted()
    .flatMap(key => render(key, node.children.get(key) ?? emptyNode(), depth + 1));
  return [`${indent}${head} {`, ...inner, `${indent}}`];
}

/**
 * The site blocks of one container's edge labels, as caddy-docker-proxy renders them, for
 * `caddy validate` only: each site gets a plain HTTP address of its own, `tls` options are left out
 * (the generator writes them, and a DNS issuer would need the edge's token) and so is the shared
 * wildcard site, which takes no user label. Upstream templates point at a loopback address.
 */
export function validationCaddyfile(labels: Readonly<Record<string, string>>): string {
  const sites = new Map<string, Node>();
  for (const [key, raw] of Object.entries(labels)) {
    if (!EDGE_KEY.test(key)) continue;
    const [site = "", ...path] = key.split(".");
    const value = raw.replaceAll(UPSTREAMS, "127.0.0.1:80");
    let node = sites.get(site) ?? emptyNode();
    sites.set(site, node);
    for (const segment of path) {
      const child = node.children.get(segment) ?? emptyNode();
      node.children.set(segment, child);
      node = child;
    }
    node.value = value;
  }
  const blocks: string[] = [];
  for (const [index, site] of [...sites.keys()].toSorted().entries()) {
    const node = sites.get(site) ?? emptyNode();
    if (!SITE_KEY.test(site) || node.value.startsWith("*.")) continue;
    for (const key of node.children.keys())
      if (key.replace(DIRECTIVE_INDEX, "").startsWith("tls")) node.children.delete(key);
    const inner = [...node.children.keys()]
      .toSorted()
      .flatMap(key => render(key, node.children.get(key) ?? emptyNode(), 1));
    blocks.push(`http://acorn-validate-${index}.invalid {`, ...inner, "}");
  }
  return blocks.length === 0 ? "" : `${blocks.join("\n")}\n`;
}

export interface CaddyLabelCheckOptions {
  /** ACORN_DOCKER_SOCKET. Default /var/run/docker.sock. */
  socketPath?: string | undefined;
  /** The edge container, acorn-caddy by default on a node. */
  edgeContainer: string;
  /** How long `caddy validate` may take. Default 20 s. */
  timeoutMs?: number | undefined;
}

/** Checks a container's edge labels against the edge's Caddy; issues when Caddy would refuse them. */
export type CaddyLabelCheck = (labels: Readonly<Record<string, string>>) => Promise<Issue[]>;

const VALIDATE_SCRIPT =
  'umask 077; f=$(mktemp) && printf "%s" "$1" > "$f" && caddy validate --adapter caddyfile --config "$f" 2>&1; ' +
  'c=$?; rm -f "$f"; exit $c';

/** The last ERROR line of `caddy validate`, without colours, paths of the temporary file or controls. */
function caddyError(output: string): string {
  const lines = output
    // oxlint-disable-next-line no-control-regex -- strips the ANSI colours of Caddy's console log
    .replaceAll(/\u001b\[[0-9;]*m/g, "")
    .split(/\r?\n/)
    .filter(line => line.includes("ERROR") || line.startsWith("Error:"));
  const last = lines.at(-1) ?? "";
  const text = last
    .replace(/^.*?\bERROR\b\s*/, "")
    .replace(/^Error:\s*/, "")
    .replaceAll(/\/tmp\/[^\s:]+/g, "<labels>")
    // oxlint-disable-next-line no-control-regex -- control characters never reach the message
    .replaceAll(/[\u0000-\u001f\u007f]+/g, " ")
    .trim();
  return text.length > MAX_MESSAGE ? `${text.slice(0, MAX_MESSAGE)}...` : text;
}

/** `caddy validate` in the edge container, over the Docker Engine API. */
export function createCaddyLabelCheck(options: CaddyLabelCheckOptions): CaddyLabelCheck {
  const socketPath = options.socketPath ?? DEFAULT_SOCKET;
  const edge = encodeURIComponent(options.edgeContainer);
  const timeoutMs = options.timeoutMs ?? VALIDATE_TIMEOUT_MS;
  const unavailable = (detail: string) =>
    new AcornError("EDGE_UNAVAILABLE", `The edge container ${options.edgeContainer} ${detail}`);

  async function engine(path: string, init: { method?: string; json?: unknown; timeout?: number } = {}) {
    let response: Response;
    try {
      response = await fetch(`http://docker${path}`, {
        method: init.method ?? "GET",
        unix: socketPath,
        signal: AbortSignal.timeout(init.timeout ?? REQUEST_TIMEOUT_MS),
        ...(init.json === undefined
          ? {}
          : { body: JSON.stringify(init.json), headers: { "content-type": "application/json" } }),
      });
    } catch {
      throw new AcornError("RUNTIME_UNAVAILABLE", "The Docker engine does not answer");
    }
    if (response.ok) return response;
    await response.body?.cancel();
    if (response.status === 404) throw unavailable("does not exist");
    if (response.status === 409) throw unavailable("is not running");
    throw unavailable(`refused to validate labels (Docker answered ${response.status})`);
  }

  return async labels => {
    const caddyfile = validationCaddyfile(labels);
    if (caddyfile === "") return [];
    const created = await engine(`/containers/${edge}/exec`, {
      method: "POST",
      json: { Cmd: ["sh", "-c", VALIDATE_SCRIPT, "sh", caddyfile], AttachStdout: true, AttachStderr: true, Tty: true },
    });
    const { Id: id } = (await created.json()) as { Id?: unknown };
    if (typeof id !== "string") throw unavailable("gave no exec id");
    // With a TTY the output comes back raw, not multiplexed, and the body ends with the command.
    let output: string;
    try {
      output = await (
        await engine(`/exec/${id}/start`, { method: "POST", json: { Detach: false, Tty: true }, timeout: timeoutMs })
      ).text();
    } catch (error) {
      if (error instanceof AcornError) throw error;
      throw unavailable("did not validate the labels in time");
    }
    const state = (await (await engine(`/exec/${id}/json`)).json()) as { Running?: unknown; ExitCode?: unknown };
    if (state.Running !== false) throw unavailable("did not validate the labels in time");
    if (state.ExitCode === 0) return [];
    const reason = caddyError(output) || "caddy validate refused them";
    return [issue("/customLabels", "EDGE_LABEL_CONFLICT", `acorn-caddy refuses these labels: ${reason}`)];
  };
}
