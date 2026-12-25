import { startAgent } from "./bootstrap";
import { loadAgentEnv } from "./env";

export type { AgentApp } from "./app";

// Entry point of acorn-agent. The build also writes dist/index.d.ts, whose AgentApp type the agent
// client imports (never the sources), like api-client does with the API.
const agent = await startAgent(await loadAgentEnv());
process.once("SIGINT", () => void agent.stop());
process.once("SIGTERM", () => void agent.stop());
