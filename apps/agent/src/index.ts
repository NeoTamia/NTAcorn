import { startAgent } from "./bootstrap";
import { loadAgentEnv } from "./env";
import { loadAgentLogsSettings } from "./logs";
import { errorFields, log } from "./logger";

export type { AgentApp } from "./app";

// Entry point of acorn-agent. The build also writes dist/index.d.ts, whose AgentApp type the agent
// client imports (never the sources), like api-client does with the API.
try {
  const agent = await startAgent(await loadAgentEnv(), { logs: await loadAgentLogsSettings(process.env) });
  const shutdown = () => void agent.stop().then(() => process.exit(0));
  process.once("SIGINT", shutdown);
  process.once("SIGTERM", shutdown);
} catch (error) {
  // Configuration errors are written by this code and hold no secret; others are reduced to a type.
  const message = error instanceof Error && !(error as { code?: unknown }).code ? error.message : undefined;
  log("error", "agent.start_failed", { ...errorFields(error), ...(message ? { reason: message } : {}) });
  process.exit(1);
}
