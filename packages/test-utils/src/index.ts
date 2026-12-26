// Shared test helpers: factories of valid contracts and in-memory fakes of every port. Depends on
// the contracts only, so every package can use it without a workspace cycle. The fake GitHub server
// (Elysia) is the `./github` entry, so that importing the fakes never loads a server.
export * from "./factories";
export * from "./fakes/auth";
export * from "./fakes/git";
export * from "./fakes/ports";
export * from "./fakes/store";
