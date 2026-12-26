// Public API of @neotamia/ntacorn-runtime-docker. Every Docker concern lives here (Engine API
// client, managed networks, Compose emitter and CLI wrapper) without any assumption about the
// transport, so that apps/agent (M2) reuses it unchanged. Posed by the socle: lots A and B do not
// edit this file, they fill src/emitter and src/{engine,network,compose,probe,adapter}.
export * from "./adapter";
export * from "./emitter";
// Interactive `docker exec` of the terminals (NTA-96), shared by the LocalAgent and acorn-agent.
export * from "./exec";
