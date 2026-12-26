// Lot L (NTA-13, spec M2 4.2): RemoteAgent implements AgentClient over Eden Treaty on the agent's app
// type and the mutual TLS fetch of packages/transport/mtls.

export { createRemoteAgent, type RemoteAgent, type RemoteAgentOptions } from "./remote";
export { SseParser, readSse, type SseItem } from "./sse";
export { openRemoteTerminal, type RemoteTerminalOptions } from "./terminal";
export { createAgentTreaty, type AgentApp, type AgentTreaty } from "./treaty";
