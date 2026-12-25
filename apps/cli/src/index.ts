#!/usr/bin/env bun
// Entry point of the `acorn` CLI (lot G): the only file that touches the real process.
import { parsePaasYaml } from "@neotamia/ntacorn-project-config";
import { homedir } from "node:os";
import { run } from "./cli";

process.exitCode = await run(Bun.argv.slice(2), {
  env: process.env,
  home: process.env.HOME || homedir(),
  stdout: text => process.stdout.write(text),
  stderr: text => process.stderr.write(text),
  readStdin: () => Bun.stdin.text(),
  stdinIsTty: process.stdin.isTTY === true,
  sleep: ms => Bun.sleep(ms),
  now: () => Date.now(),
  parsePaasYaml,
});
