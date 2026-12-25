import { describe, expect, test } from "bun:test";
import type { Issue } from "@neotamia/ntacorn-contracts";
import { PAAS_YAML_MAX_BYTES, parsePaasYaml } from "@/index";
import { locateYaml, syntaxErrorLine } from "@/yaml-lines";

const SPEC_EXAMPLE = `version: 1
build:
  type: dockerfile
  dockerfile: Dockerfile
  context: .
services:
  api:
    port: 3000
    healthCheck:
      type: http
      path: /health
      interval: 10s
`;

function issuesOf(text: string): Issue[] {
  const result = parsePaasYaml(text);
  if (result.ok) throw new Error("expected issues");
  return result.error;
}
/** path, line and code of every issue, the message left out. */
const located = (text: string) => issuesOf(text).map(({ path, line, code }) => ({ path, line, code }));

describe("parsePaasYaml: valid files", () => {
  test("accepts the spec example and fills the health check timing", () => {
    const result = parsePaasYaml(SPEC_EXAMPLE);
    expect(result).toEqual({
      ok: true,
      value: {
        version: 1,
        build: { type: "dockerfile", dockerfile: "Dockerfile", context: "." },
        services: {
          api: {
            port: 3000,
            healthCheck: {
              type: "http",
              path: "/health",
              interval: "10s",
              timeout: "5s",
              startPeriod: "10s",
              retries: 3,
            },
          },
        },
      },
    });
  });

  test.each([
    ["an image build", "version: 1\nbuild:\n  type: image\n  image: traefik/whoami:v1.10\n"],
    ["a flow mapping", "version: 1\nbuild: { type: image, image: nginx }\n"],
    ["build args", "version: 1\nbuild:\n  type: dockerfile\n  args:\n    NODE_ENV: production\n"],
    ["comments and blank lines", "# app\n\nversion: 1 # v1\nbuild:\n  # how\n  type: dockerfile\n"],
    ["CRLF line endings", "version: 1\r\nbuild:\r\n  type: dockerfile\r\n"],
    ["a document marker", "---\nversion: 1\nbuild:\n  type: dockerfile\n"],
    [
      "a command health check",
      "version: 1\nbuild:\n  type: dockerfile\nservices:\n  worker:\n    healthCheck:\n      type: command\n      command:\n        - pg_isready\n        - -q\n",
    ],
    ["a quoted key", 'version: 1\n"build":\n  type: dockerfile\n'],
  ])("accepts %s", (_, text) => {
    expect(parsePaasYaml(text).ok).toBe(true);
  });
});

describe("parsePaasYaml: errors carry a JSON pointer and a line", () => {
  test.each([
    ["an unknown top-level key", "version: 1\nbuild:\n  type: dockerfile\ndomains: []\n", "/domains", 4],
    ["an unknown build key", "version: 1\nbuild:\n  type: dockerfile\n  file: Dockerfile\n", "/build/file", 4],
    [
      "an unknown service key",
      "version: 1\nbuild:\n  type: dockerfile\nservices:\n  web:\n    replicas: 2\n",
      "/services/web/replicas",
      6,
    ],
    [
      "an unknown health check key",
      "version: 1\nbuild:\n  type: dockerfile\nservices:\n  web:\n    healthCheck:\n      type: tcp\n      port: 80\n      host: x\n",
      "/services/web/healthCheck/host",
      9,
    ],
    ["another version", "version: 2\nbuild:\n  type: dockerfile\n", "/version", 1],
    ["a version given as a string", 'version: "1"\nbuild:\n  type: dockerfile\n', "/version", 1],
    ["a missing build type", "version: 1\nbuild:\n  image: nginx\n", "/build/type", 2],
    ["an unknown build type", "version: 1\nbuild:\n  type: buildpack\n", "/build/type", 3],
    ["a build that is not an object", "version: 1\nbuild: dockerfile\n", "/build", 2],
    [
      "an invalid service name",
      "version: 1\nbuild:\n  type: dockerfile\nservices:\n  Web_API:\n    port: 80\n",
      "/services/Web_API",
      5,
    ],
    [
      "a port out of range",
      "version: 1\nbuild:\n  type: dockerfile\nservices:\n  web:\n    port: 70000\n",
      "/services/web/port",
      6,
    ],
    [
      "a port given as a string (no implicit conversion)",
      'version: 1\nbuild:\n  type: dockerfile\nservices:\n  web:\n    port: "80"\n',
      "/services/web/port",
      6,
    ],
    [
      "a relative health check path",
      "version: 1\nbuild:\n  type: dockerfile\nservices:\n  web:\n    healthCheck:\n      type: http\n      path: health\n",
      "/services/web/healthCheck/path",
      8,
    ],
    [
      "an invalid duration",
      "version: 1\nbuild:\n  type: dockerfile\nservices:\n  web:\n    healthCheck:\n      type: tcp\n      port: 80\n      interval: soon\n",
      "/services/web/healthCheck/interval",
      9,
    ],
    [
      "an unknown health check type",
      "version: 1\nbuild:\n  type: dockerfile\nservices:\n  web:\n    healthCheck:\n      type: grpc\n",
      "/services/web/healthCheck/type",
      7,
    ],
    [
      "an empty command",
      "version: 1\nbuild:\n  type: dockerfile\nservices:\n  w:\n    healthCheck:\n      type: command\n      command: []\n",
      "/services/w/healthCheck/command",
      8,
    ],
    [
      "an invalid build arg name",
      "version: 1\nbuild:\n  type: dockerfile\n  args:\n    1BAD: x\n",
      "/build/args/1BAD",
      5,
    ],
    [
      "a context leaving the repository",
      "version: 1\nbuild:\n  type: dockerfile\n  context: ../..\n",
      "/build/context",
      4,
    ],
    [
      "an absolute dockerfile",
      "version: 1\nbuild:\n  type: dockerfile\n  dockerfile: /etc/passwd\n",
      "/build/dockerfile",
      4,
    ],
    ["an error inside a flow mapping", "version: 1\nbuild: { type: image }\n", "/build", 2],
  ])("refuses %s", (_, text, path, line) => {
    const issues = issuesOf(text);
    expect(issues).toContainEqual(expect.objectContaining({ path, line, code: "INVALID_PAAS_CONFIG" }));
  });

  test("a missing build is reported at the root, without a line", () => {
    expect(located("version: 1\n")).toEqual([{ path: "", line: undefined, code: "INVALID_PAAS_CONFIG" }]);
  });

  test("an unknown key is reported once, at its own path", () => {
    const issues = issuesOf("version: 1\nbuild:\n  type: dockerfile\nextra: 1\n");
    expect(issues).toEqual([{ path: "/extra", code: "INVALID_PAAS_CONFIG", message: 'Unknown key "extra"', line: 4 }]);
  });

  test("a build union only reports the errors of the member its type names", () => {
    const issues = issuesOf("version: 1\nbuild:\n  type: image\n  image: nginx\n  context: .\n");
    expect(issues).toEqual([
      { path: "/build/context", code: "INVALID_PAAS_CONFIG", message: 'Unknown key "context"', line: 5 },
    ]);
  });

  test("errors of every section are reported together, sorted by line", () => {
    const text = `version: 1
build:
  type: dockerfile
  file: Dockerfile
services:
  API:
    port: 1
  web:
    healthCheck:
      type: http
      path: health
`;
    expect(located(text)).toEqual([
      { path: "/build/file", line: 4, code: "INVALID_PAAS_CONFIG" },
      { path: "/services/API", line: 6, code: "INVALID_PAAS_CONFIG" },
      { path: "/services/web/healthCheck/path", line: 11, code: "INVALID_PAAS_CONFIG" },
    ]);
  });

  test("a compose build is refused in M1 with UNSUPPORTED_BUILD_TYPE", () => {
    expect(located("version: 1\nbuild:\n  type: compose\n  composeFile: compose.yaml\n")).toEqual([
      { path: "/build/type", line: 3, code: "UNSUPPORTED_BUILD_TYPE" },
    ]);
  });
});

describe("parsePaasYaml: YAML level problems", () => {
  test.each([
    ["an unclosed flow sequence", "version: 1\nbuild:\n  type: [oops\n", 3],
    ["a bad indentation", "version: 1\n  build: x\n", 2],
    ["a tab indentation", "version: 1\nbuild:\n\ttype: dockerfile\n", 3],
    ["an unclosed quote", "version: 1\nbuild:\n  type: 'dockerfile\n", 3],
  ])("reports %s with its line", (_, text, line) => {
    const issues = issuesOf(text);
    expect(issues).toHaveLength(1);
    expect(issues[0]).toMatchObject({ path: "", code: "INVALID_PAAS_CONFIG", line });
    expect(issues[0]?.message).toStartWith("Invalid YAML: ");
  });

  test("a duplicate key is an error: Bun.YAML would silently keep the last value", () => {
    const text = "version: 1\nbuild:\n  type: dockerfile\nservices:\n  web:\n    port: 80\n    port: 8080\n";
    expect(located(text)).toEqual([{ path: "/services/web/port", line: 7, code: "INVALID_PAAS_CONFIG" }]);
  });

  test("a duplicate key next to schema errors is reported with them", () => {
    const text = "version: 2\nversion: 1\nbuild:\n  type: dockerfile\n";
    expect(located(text)).toEqual([{ path: "/version", line: 2, code: "INVALID_PAAS_CONFIG" }]);
  });

  test.each([
    ["an empty file", ""],
    ["a file of comments", "# nothing\n"],
    ["a null document", "~\n"],
  ])("refuses %s", (_, text) => {
    expect(issuesOf(text)).toEqual([{ path: "", code: "INVALID_PAAS_CONFIG", message: "paas.yaml is empty" }]);
  });

  test("refuses several YAML documents", () => {
    const issues = issuesOf("version: 1\nbuild:\n  type: dockerfile\n---\nversion: 1\n");
    expect(issues[0]?.message).toBe("paas.yaml must hold a single YAML document");
  });

  test.each([
    ["a scalar", "dockerfile\n"],
    ["a sequence", "- version: 1\n"],
  ])("refuses %s at the root", (_, text) => {
    expect(located(text)).toEqual([{ path: "", line: undefined, code: "INVALID_PAAS_CONFIG" }]);
  });

  test("refuses a file over the size cap before parsing it", () => {
    const text = `version: 1\nbuild:\n  type: dockerfile\n# ${"x".repeat(PAAS_YAML_MAX_BYTES)}\n`;
    expect(issuesOf(text)[0]?.message).toContain("must not exceed");
  });

  test("an alias bomb is refused by Bun.YAML", () => {
    let text = 'a: &a ["x","x","x","x","x","x","x","x","x"]\n';
    for (let level = 1, previous = "a"; level < 10; level += 1, previous = `l${level - 1}`)
      text += `l${level}: &l${level} [${Array(9).fill(`*${previous}`).join(",")}]\n`;
    expect(issuesOf(text)[0]?.message).toStartWith("Invalid YAML: ");
  });

  test("__proto__ is a plain unknown key, never a prototype", () => {
    const issues = issuesOf("version: 1\nbuild:\n  type: dockerfile\n__proto__:\n  polluted: true\n");
    expect(issues).toEqual([
      { path: "/__proto__", code: "INVALID_PAAS_CONFIG", message: 'Unknown key "__proto__"', line: 4 },
    ]);
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
  });
});

describe("YAML line locator", () => {
  test("locates block mappings, sequence items and quoted keys", () => {
    const { lines, duplicates } = locateYaml(`version: 1
build:
  type: dockerfile
  args:
    "A_B": x
services:
  w:
    healthCheck:
      command:
      - echo
      - "a: b"
`);
    expect(Object.fromEntries(lines)).toEqual({
      "/version": 1,
      "/build": 2,
      "/build/type": 3,
      "/build/args": 4,
      "/build/args/A_B": 5,
      "/services": 6,
      "/services/w": 7,
      "/services/w/healthCheck": 8,
      "/services/w/healthCheck/command": 9,
      "/services/w/healthCheck/command/0": 10,
      "/services/w/healthCheck/command/1": 11,
    });
    expect(duplicates).toEqual([]);
  });

  test("skips block scalars and multi-line flow collections", () => {
    const { lines } = locateYaml(`a: |
  not: a key
  neither: this
b: [1,
  c: 2]
d: >-
  folded: text
e: 1
`);
    expect(Object.fromEntries(lines)).toEqual({ "/a": 1, "/b": 4, "/d": 6, "/e": 8 });
  });

  test("sequences of mappings get one index per item", () => {
    const { lines } = locateYaml("list:\n  - name: a\n    value: 1\n  - name: b\n");
    expect(Object.fromEntries(lines)).toEqual({
      "/list": 1,
      "/list/0": 2,
      "/list/0/name": 2,
      "/list/0/value": 3,
      "/list/1": 4,
      "/list/1/name": 4,
    });
  });

  test("keys with JSON pointer characters are escaped", () => {
    expect(locateYaml('"a/b~c": 1\n').lines.get("/a~1b~0c")).toBe(1);
  });

  test("a parse error line ignores constructs a later line closes", () => {
    expect(syntaxErrorLine("a: 'multi\n  line'\nb: [\n")).toBe(3);
    expect(syntaxErrorLine("a: 1\n")).toBeUndefined();
  });
});
