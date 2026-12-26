import { issue, pointer, type Issue } from "./common";

// Allowlist of the user's edge labels (`exposure.http.customLabels`, owner decision of 2026-12-27,
// security review H6 and M12). caddy-docker-proxy turns the `caddy` labels of every container into
// one Caddyfile for the whole edge, and keeps its last configuration when that Caddyfile does not
// load: one label Caddy refuses stops the route updates of every tenant (M12), and some directives
// reach past the resource's route (H6). So only directives that change the resource's own requests
// and responses are accepted, each with arguments Caddy 2.11 adapts and loads:
//
// - `header` and `request_header`: response and request headers;
// - `reverse_proxy.header_up` and `reverse_proxy.header_down`: headers to and from the resource's
//   own upstream, the only children of the generated `reverse_proxy`;
// - `encode` (`gzip`, `zstd`), `redir`, `rewrite` and `uri` (`strip_prefix`, `strip_suffix`,
//   `replace`): compression, redirects and rewrites inside the site;
// - `respond`, to answer a path with a status (403 on `/admin*`, say), and `request_body.max_size`,
//   to limit uploads;
// - named matchers (`@name`) of the site with `path`, `method`, `header`, `query`, `protocol`,
//   `remote_ip`, `client_ip` and `not`, to scope the directives above.
//
// Everything else is refused at any depth: other upstreams (`forward_auth`, `php_fastcgi`), the
// edge's files (`root`, `file_server`, `log`), templates, global options, snippets, `handle` blocks
// that would replace the generated route, regular expressions (RE2 only fails once Caddy loads
// them) and matchers that read files or run expressions. Values may only use the request and
// response placeholders below: `{env.*}`, `{$*}` and `{file.*}` read the edge's secrets.

/** Docker label keys of a site: `caddy` or `caddy_<n>`, then dot-separated segments. */
const CUSTOM_KEY = /^caddy(?:_\d+)?(?:\.[A-Za-z0-9_@*+/-]+)+$/;
/** caddy-docker-proxy's parser of a key segment: an ordering prefix `<n>_`, an isolating suffix `_<n>`. */
const SEGMENT = /^(?:\d+_)?(.+?)(?:_\d+)?$/;
const SITE_PREFIX = /^caddy(?:_\d+)?/;
const ADDRESS_KEY = /^caddy(?:_\d+)?$/;
const SITE_KEY = /^caddy(?:_\d+)?\./;
const INGRESS_NETWORK_LABEL = "caddy_ingress_network";
/** User matcher names: no underscore, so that no ordering affix can split a matcher in two. */
const MATCHER_NAME = /^@[A-Za-z][A-Za-z0-9-]*$/;
/** Matchers the edge generates (`@acorn-<hash>` of the wildcard sites). */
const RESERVED_MATCHER = /^@acorn/i;
const MAX_LABELS = 64;
const MAX_VALUE_LENGTH = 1024;

/**
 * Placeholders a value may use: the request, the response and the upstream, with their Caddyfile
 * shorthands. `{file.*}` reads a file of the edge (only the path shorthands `{file.base}` and
 * `{file.ext}` are kept), `{env.*}` and `{$*}` its environment, `{system.*}` the host.
 */
const PLACEHOLDERS = [
  /^(?:uri|path|dir|file|file\.base|file\.ext|fragment|query|host|hostport|port|method|scheme)$/,
  /^(?:remote|remote_host|remote_port|client_ip|upstream_hostport|tls_cipher|tls_version|tls_client_[a-z_]+)$/,
  /^(?:query|header|cookie|labels|host_labels|path|re|vars)\.[A-Za-z0-9_.-]+$/,
  /^http\.(?:request|response|reverse_proxy|regexp|vars)\.[A-Za-z0-9_.:[\]-]+$/,
  /^time\.now(?:\.[a-z_]+)?$/,
];

interface Token {
  text: string;
  quoted: boolean;
}

/**
 * The arguments caddy-docker-proxy's lexer reads from a value: words separated by spaces, or whole
 * double-quoted arguments. Anything its lexer would read differently is refused, not emulated.
 */
function tokenize(value: string): Token[] | string {
  if (value.length > MAX_VALUE_LENGTH) return `a value holds at most ${MAX_VALUE_LENGTH} characters`;
  for (const character of value) {
    const code = character.charCodeAt(0);
    // A newline would end the directive; a tab is whitespace the split below would not see.
    if (code < 0x20 || code === 0x7f) return "a value cannot hold control characters";
  }
  if (/[\\`]/.test(value)) return "a value cannot hold backslashes or backquotes";
  const tokens: Token[] = [];
  let index = 0;
  while (index < value.length) {
    if (value[index] === " ") {
      index += 1;
      continue;
    }
    const quoted = value[index] === '"';
    const end = quoted ? value.indexOf('"', index + 1) : value.indexOf(" ", index);
    const stop = end < 0 ? value.length : end;
    if (quoted && (end < 0 || (value[end + 1] ?? " ") !== " ")) return 'quote a whole argument: "a b"';
    const text = value.slice(quoted ? index + 1 : index, stop);
    if (!quoted && text.includes('"')) return 'quote a whole argument: "a b"';
    tokens.push({ text, quoted });
    index = quoted ? stop + 1 : stop;
  }
  return tokens;
}

/** Why a token would not reach Caddy as one plain argument, or undefined. */
function tokenProblem(token: Token): string | undefined {
  // `#` starts a comment, which would drop the remaining arguments.
  if (!token.quoted && token.text.startsWith("#")) return "an argument cannot start with #: quote it";
  if (token.text.includes("{{") || token.text.includes("}}")) return "a value cannot hold templates";
  for (const match of token.text.matchAll(/\{([^{}]*)\}/g)) {
    const name = match[1] ?? "";
    if (!PLACEHOLDERS.some(pattern => pattern.test(name)))
      return `{${name}} is not an allowed placeholder: only request and response ones are`;
  }
  // Any other brace would open or close a Caddyfile block.
  if (/[{}]/.test(token.text.replaceAll(/\{[^{}]*\}/g, ""))) return "a value cannot open or close a block";
  return undefined;
}

/** Named matchers the user defines on the site of the label (`@api`). */
type Matchers = ReadonlySet<string>;
type Check = (tokens: readonly Token[], matchers: Matchers) => string | undefined;

/** Children named by a predicate rather than listed: the fields of a header block. */
interface FieldChildren {
  accepts: (name: string) => boolean;
  rule: (name: string) => Rule;
  what: string;
}

interface Rule {
  value: Check;
  /** Allowed children by name, or one rule per name a predicate accepts (header fields). */
  children?: Readonly<Record<string, Rule>> | FieldChildren;
  /** A block that is empty without children: a matcher, `not`. */
  needsChild?: boolean;
  /** With children, the value may only name a matcher (`header /api/*` and its fields). */
  matcherOnlyWithChildren?: boolean;
}

const isFieldChildren = (children: Rule["children"]): children is FieldChildren =>
  typeof (children as Partial<FieldChildren> | undefined)?.accepts === "function";

const isMatcherToken = (token: Token | undefined): boolean =>
  token !== undefined && !token.quoted && (token.text === "*" || /^[/@]/.test(token.text));

/** Splits an optional leading matcher (`@name`, `/path`, `*`); a named one must be on the site. */
function withMatcher(tokens: readonly Token[], matchers: Matchers): { rest: readonly Token[]; problem?: string } {
  const [first, ...rest] = tokens;
  if (!first || !isMatcherToken(first)) return { rest: tokens };
  if (first.text.startsWith("@") && !matchers.has(first.text))
    return { rest, problem: `${first.text} is not a matcher defined on this site` };
  return { rest };
}

/** A check on what follows the optional matcher. */
const afterMatcher =
  (check: (rest: readonly Token[]) => string | undefined): Check =>
  (tokens, matchers) => {
    const { rest, problem } = withMatcher(tokens, matchers);
    return problem ?? check(rest);
  };

const RESPONSE_FIELD = /^(?:[+?>]?[A-Za-z0-9][A-Za-z0-9-]*|-[A-Za-z0-9][A-Za-z0-9-]*\*?)$/;
const REQUEST_FIELD = /^[+-]?[A-Za-z0-9][A-Za-z0-9-]*$/;
const MATCHER_FIELD = /^!?[A-Za-z0-9][A-Za-z0-9-]*$/;

/** `<field> [<value> [<replacement>]]`, without a value when the field is deleted (`-Server`). */
function headerOperation(tokens: readonly Token[], field: RegExp): string | undefined {
  const [name, ...values] = tokens;
  if (!name || name.quoted || !field.test(name.text)) return "expected a header field name first";
  if (name.text.startsWith("-") ? values.length > 0 : values.length > 2)
    return "expected <field> [<value> [<replacement>]], and no value for a deleted field";
  return undefined;
}

const nothing: Check = tokens => (tokens.length === 0 ? undefined : "expected no value");
const integerIn =
  (min: number, max: number, usage: string): Check =>
  tokens => {
    const value = Number(tokens[0]?.text);
    const valid = tokens.length === 1 && /^\d+$/.test(tokens[0]?.text ?? "") && value >= min && value <= max;
    return valid ? undefined : `expected ${usage}`;
  };
const oneOf =
  (choices: readonly string[], optional: boolean): Check =>
  tokens =>
    (optional && tokens.length === 0) || (tokens.length === 1 && choices.includes(tokens[0]?.text ?? ""))
      ? undefined
      : `expected ${optional ? "nothing or " : ""}one of ${choices.join(", ")}`;
const every =
  (accepts: (text: string) => boolean, usage: string): Check =>
  tokens =>
    tokens.length > 0 && tokens.every(token => accepts(token.text)) ? undefined : `expected ${usage}`;

const SIZE = /^\d+(?:\.\d+)?(?:[kKmMgG](?:i?[bB])?|[bB])?$/;
const OCTET = "(?:25[0-5]|2[0-4]\\d|1\\d\\d|[1-9]?\\d)";
const IPV4 = new RegExp(`^${OCTET}(?:\\.${OCTET}){3}$`);
const isStatus = (text: string) => /^[1-5]\d\d$/.test(text);

/** An address or CIDR range Go's netip parses, as `remote_ip` and `client_ip` need at load time. */
function isIpRange(text: string): boolean {
  if (text === "private_ranges") return true;
  const [address = "", bits, extra] = text.split("/");
  if (extra !== undefined || (bits !== undefined && !/^\d{1,3}$/.test(bits))) return false;
  if (IPV4.test(address)) return bits === undefined || Number(bits) <= 32;
  if (!/^[0-9A-Fa-f:.]+$/.test(address) || !address.includes(":")) return false;
  // The WHATWG parser accepts exactly the RFC 4291 text forms, as netip does (no zone here).
  if (!URL.canParse(`http://[${address}]/`)) return false;
  return bits === undefined || Number(bits) <= 128;
}

const MATCHER_TYPES: Readonly<Record<string, Rule>> = {
  path: { value: every(text => /^[/*]/.test(text), "paths: /api/*") },
  method: { value: every(text => /^[A-Z]+$/.test(text), "methods: GET POST") },
  header: {
    value: tokens => {
      const [name] = tokens;
      return name && !name.quoted && MATCHER_FIELD.test(name.text) ? undefined : "expected <field> [<values>...]";
    },
  },
  query: { value: every(text => /^[^=]+=/.test(text), "key=value pairs") },
  protocol: { value: oneOf(["http", "https", "grpc"], false) },
  remote_ip: { value: every(isIpRange, "IP addresses or CIDR ranges, or private_ranges") },
  client_ip: { value: every(isIpRange, "IP addresses or CIDR ranges, or private_ranges") },
};

const MATCHER: Rule = {
  value: nothing,
  needsChild: true,
  children: { ...MATCHER_TYPES, not: { value: nothing, needsChild: true, children: MATCHER_TYPES } },
};

const SITE_DIRECTIVES: Readonly<Record<string, Rule>> = {
  header: {
    value: afterMatcher(rest => (rest.length === 0 ? undefined : headerOperation(rest, RESPONSE_FIELD))),
    matcherOnlyWithChildren: true,
    children: {
      accepts: name => name === "defer" || RESPONSE_FIELD.test(name),
      what: "a header field",
      rule: name => ({
        value:
          name === "defer" || name.startsWith("-")
            ? nothing
            : tokens => (tokens.length <= 2 ? undefined : "expected [<value> [<replacement>]]"),
      }),
    },
  },
  request_header: { value: afterMatcher(rest => headerOperation(rest, REQUEST_FIELD)) },
  encode: {
    value: afterMatcher(rest =>
      rest.every(token => token.text === "gzip" || token.text === "zstd") ? undefined : "expected gzip or zstd"
    ),
    children: {
      gzip: {
        value: tokens => (tokens.length === 0 ? undefined : integerIn(1, 9, "a level from 1 to 9")(tokens, new Set())),
      },
      zstd: { value: oneOf(["fastest", "better", "best", "default"], true) },
      minimum_length: { value: integerIn(0, 1 << 30, "a length in bytes") },
    },
  },
  redir: {
    // A lone path is read as a matcher: `redir * /new`, or `redir /new 301`.
    value: afterMatcher(rest => {
      if (rest.length === 0 || rest.length > 2) return "expected [<matcher>] <to> [<code>]";
      const code = rest[1]?.text;
      if (code && !["permanent", "temporary", "html"].includes(code) && !/^(?:3\d\d|401)$/.test(code))
        return "the code is permanent, temporary, html, a 3xx status or 401";
      return undefined;
    }),
  },
  rewrite: { value: afterMatcher(rest => (rest.length === 1 ? undefined : "expected [<matcher>] <to>")) },
  uri: {
    value: afterMatcher(rest => {
      const [operation, ...args] = rest.map(token => token.text);
      if ((operation === "strip_prefix" || operation === "strip_suffix") && args.length === 1) return undefined;
      if (operation === "replace" && (args.length === 2 || (args.length === 3 && /^-?\d+$/.test(args[2] ?? ""))))
        return undefined;
      return "expected strip_prefix <prefix>, strip_suffix <suffix> or replace <find> <replace> [<limit>]";
    }),
  },
  respond: {
    value: afterMatcher(rest => {
      if (rest.length === 0 || rest.length > 2) return "expected [<matcher>] <status>, or <body> [<status>]";
      const last = rest.at(-1)?.text ?? "";
      if (/^\d+$/.test(last) && !isStatus(last)) return "a status is between 100 and 599";
      return rest.length === 2 && !isStatus(last) ? "expected <body> <status>" : undefined;
    }),
  },
  request_body: {
    value: afterMatcher(rest => (rest.length === 0 ? undefined : "expected only a matcher, and the max_size label")),
    children: { max_size: { value: every(text => SIZE.test(text), "a size: 10MB") } },
  },
  // The generated `reverse_proxy` label stays NTAcorn's: only its header children are the user's.
  reverse_proxy: {
    value: () => "the upstream is generated by NTAcorn",
    children: {
      header_up: { value: tokens => headerOperation(tokens, REQUEST_FIELD) },
      header_down: { value: tokens => headerOperation(tokens, RESPONSE_FIELD) },
    },
  },
};

/** What users may set on a site, for messages and documentation. */
export const CUSTOM_EDGE_DIRECTIVES: readonly string[] = Object.freeze([
  ...Object.keys(SITE_DIRECTIVES).filter(name => name !== "reverse_proxy"),
  "reverse_proxy.header_up",
  "reverse_proxy.header_down",
  "@<matcher>",
]);

/** A key segment without caddy-docker-proxy's ordering prefix (`1_`) and isolating suffix (`_1`). */
export function edgeDirectiveName(segment: string): string {
  return SEGMENT.exec(segment)?.[1] ?? segment;
}

/** Site prefix of an edge label key: `caddy` or `caddy_<n>`. */
export function edgeSitePrefix(key: string): string {
  return SITE_PREFIX.exec(key)?.[0] ?? "";
}

/**
 * Keys NTAcorn writes: site addresses, `caddy_ingress_network`, and `reverse_proxy` and `tls*` at
 * any depth and with any affix (`caddy_1.reverse_proxy.lb_policy`, `caddy.1_reverse_proxy`,
 * `caddy.handle.tls`). Only `<site>.reverse_proxy.header_up` and `header_down` are the user's: the
 * exact segment `reverse_proxy` merges with the generated block, where an affixed one would add a
 * second `reverse_proxy` without upstream, which Caddy refuses to load.
 */
export function isReservedEdgeKey(key: string): boolean {
  if (key === INGRESS_NETWORK_LABEL || ADDRESS_KEY.test(key)) return true;
  if (!SITE_KEY.test(key)) return false;
  const raw = key.split(".").slice(1);
  const names = raw.map(edgeDirectiveName);
  if (names.some(name => name.startsWith("tls"))) return true;
  if (!names.includes("reverse_proxy")) return false;
  const headers =
    raw[0] === "reverse_proxy" && raw.length === 2 && ["header_up", "header_down"].includes(names[1] ?? "");
  return !headers || names.indexOf("reverse_proxy", 1) > 0;
}

/** Why a key is not on the allowlist, or the rule its value follows. */
function ruleOf(key: string, hasChildren: boolean): Rule | string {
  const [head = "", ...rest] = key.split(".").slice(1);
  let rule: Rule;
  let path: string;
  if (head.startsWith("@")) {
    if (!MATCHER_NAME.test(head)) return `${head} is not a matcher name: @ then letters, digits and hyphens`;
    if (RESERVED_MATCHER.test(head)) return `${head} is a matcher name reserved by NTAcorn`;
    rule = MATCHER;
    path = head;
  } else {
    const name = edgeDirectiveName(head);
    const directive = SITE_DIRECTIVES[name];
    if (!directive) return `${name} is not an allowed edge directive (allowed: ${CUSTOM_EDGE_DIRECTIVES.join(", ")})`;
    rule = directive;
    path = name;
  }
  for (const segment of rest) {
    const name = edgeDirectiveName(segment);
    const children = rule.children;
    if (!children) return `${path} takes no sub-directive`;
    if (isFieldChildren(children)) {
      if (!children.accepts(name)) return `${segment} is not ${children.what} of ${path}`;
      rule = children.rule(name);
    } else {
      const child = children[name];
      if (!child) return `${name} is not an allowed sub-directive of ${path}`;
      rule = child;
    }
    path = `${path}.${name}`;
  }
  if (rule.needsChild && !hasChildren) return `${path} needs at least one condition below it: ${key}.path=/api/*`;
  return rule;
}

/**
 * Checks user edge labels against the allowlist above, each issue at its JSON pointer below `base`.
 * It knows nothing of the route: the edge checks the site prefixes when it generates the labels.
 */
export function validateCustomEdgeLabels(
  labels: Readonly<Record<string, string>> | undefined,
  base: readonly (string | number)[] = ["customLabels"]
): Issue[] {
  const entries = Object.entries(labels ?? {}).toSorted(([a], [b]) => a.localeCompare(b));
  if (entries.length > MAX_LABELS)
    return [issue(pointer(...base), "VALIDATION_ERROR", `At most ${MAX_LABELS} custom edge labels`)];
  const keys = entries.map(([key]) => key);
  const hasChildren = (key: string) => keys.some(other => other.startsWith(`${key}.`));
  const matchersOf = (prefix: string): Matchers =>
    new Set(
      keys
        .filter(key => edgeSitePrefix(key) === prefix)
        .map(key => key.split(".")[1] ?? "")
        .filter(name => MATCHER_NAME.test(name) && !RESERVED_MATCHER.test(name))
    );
  const issues: Issue[] = [];
  for (const [key, value] of entries) {
    const path = pointer(...base, key);
    if (isReservedEdgeKey(key)) {
      issues.push(issue(path, "EDGE_LABEL_CONFLICT", `${key} is a routing key generated by NTAcorn`));
      continue;
    }
    if (!CUSTOM_KEY.test(key)) {
      issues.push(issue(path, "VALIDATION_ERROR", "Custom edge labels are caddy labels: caddy.<directive>..."));
      continue;
    }
    const rule = ruleOf(key, hasChildren(key));
    if (typeof rule === "string") {
      issues.push(issue(path, "VALIDATION_ERROR", rule));
      continue;
    }
    const tokens = tokenize(value);
    const matchers = matchersOf(edgeSitePrefix(key));
    let problem: string | undefined;
    if (typeof tokens === "string") problem = tokens;
    else problem = tokens.map(tokenProblem).find(Boolean);
    if (!problem && typeof tokens !== "string") {
      if (rule.matcherOnlyWithChildren && hasChildren(key))
        problem =
          tokens.length > 1 || (tokens.length === 1 && !isMatcherToken(tokens[0]))
            ? "with labels below it, the value may only be a matcher"
            : withMatcher(tokens, matchers).problem;
      else problem = rule.value(tokens, matchers);
    }
    if (problem) issues.push(issue(path, "VALIDATION_ERROR", `${key}: ${problem}`));
  }
  return issues;
}
