import { describe, expect, test } from "bun:test";
import { appendFileSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AcornError, type LogLine } from "@neotamia/ntacorn-contracts";
import { createSecretCipher, parseSecretKey } from "@neotamia/ntacorn-database";
import { buildLogLines, sseResponse } from "@/control-plane/logs";

const LINE: LogLine = { at: "2026-12-25T10:00:00.000Z", stream: "stdout", line: "listening on :80" };

describe("log streaming", () => {
  test("sends one bare data event per LogLine, as JSON", async () => {
    const response = sseResponse(async function* () {
      yield LINE;
      yield { ...LINE, line: "ready" };
    });
    expect(response.headers.get("content-type")).toStartWith("text/event-stream");
    expect(await response.text()).toBe(
      `data: ${JSON.stringify(LINE)}\n\ndata: ${JSON.stringify({ ...LINE, line: "ready" })}\n\n`
    );
  });

  test("reports a failure as an SSE comment with the error code only", async () => {
    const response = sseResponse(async function* () {
      yield LINE;
      throw new AcornError("RUNTIME_UNAVAILABLE", "docker.sock: permission denied for token abc");
    });
    const text = await response.text();
    expect(text).toEndWith(": error RUNTIME_UNAVAILABLE\n\n");
    expect(text).not.toContain("permission denied");
  });

  test("follows a build log until the deployment finishes, keeping split UTF-8 intact", async () => {
    const path = join(mkdtempSync(join(tmpdir(), "acorn-logs-")), "build.log");
    let finished = false;
    const lines: string[] = [];
    const reading = (async () => {
      const signal = new AbortController().signal;
      for await (const entry of buildLogLines(path, {
        follow: true,
        finished: async () => finished,
        signal,
        pollMs: 5,
      }))
        lines.push(entry.line);
    })();
    const bytes = Buffer.from("step 1\nété ");
    appendFileSync(path, bytes.subarray(0, 9));
    await Bun.sleep(20);
    appendFileSync(path, Buffer.concat([bytes.subarray(9), Buffer.from("done\nlast")]));
    await Bun.sleep(20);
    finished = true;
    await reading;
    expect(lines).toEqual(["step 1", "été done", "last"]);
  });
});

describe("secret cipher", () => {
  const cipher = createSecretCipher(parseSecretKey("ab".repeat(32)));

  test("round-trips a value bound to its scope", () => {
    const stored = cipher.encrypt("s3cret", "variables/e/-/TOKEN");
    expect(stored).toStartWith("enc:v1:");
    expect(stored).not.toContain("s3cret");
    expect(cipher.decrypt(stored, "variables/e/-/TOKEN")).toBe("s3cret");
    expect(cipher.encrypt("s3cret", "variables/e/-/TOKEN")).not.toBe(stored);
  });

  test("refuses another scope or another key without echoing anything", () => {
    const stored = cipher.encrypt("s3cret", "variables/e/-/TOKEN");
    expect(() => cipher.decrypt(stored, "variables/e/-/OTHER")).toThrow("cannot be decrypted");
    const other = createSecretCipher(parseSecretKey(Buffer.alloc(32, 7).toString("base64")));
    expect(() => other.decrypt(stored, "variables/e/-/TOKEN")).toThrow("cannot be decrypted");
    expect(() => parseSecretKey("too-short")).toThrow("32 bytes");
  });
});
