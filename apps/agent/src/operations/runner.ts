import { rm } from "node:fs/promises";
import { join } from "node:path";
import type { BackupTransferRunner } from "@neotamia/ntacorn-backup/transfer";
import {
  AcornError,
  withServerLabels,
  deliveredSecretResolver,
  type AgentBuildRequest,
  type Artifact,
  type BackupEndpoint,
  type BackupTransfer,
  type Builder,
  type FetchedSource,
  type GitSource,
  type LogSink,
  type RuntimeAdapter,
  type SourceFetcher,
} from "@neotamia/ntacorn-contracts";
import type { OperationContext, OperationRunner } from ".";

// What each operation kind does on the node, with the same logic as the in-process LocalAgent of
// apps/api: deploy applies then verifies, build clones the pinned commit on this node (M2-B) and
// runs the local builder, reconcile repairs from the desired state. The runtime carries the server
// id, so it labels and filters everything by server (I25).

export interface OperationRunnerDependencies {
  runtime: RuntimeAdapter;
  /** Builders by build type (`image`, `dockerfile`). */
  builders: ReadonlyMap<string, Builder>;
  /**
   * A git fetcher for one clone. `credential` is the token the control plane sent with the build:
   * kept in memory for this clone only, never written nor logged.
   */
  fetcherFor(credential: string | undefined): SourceFetcher;
  /** ACORN_AGENT_STATE_DIR: clones go to `<stateDir>/builds/<deploymentId>` and are removed after. */
  stateDir: string;
  /** M5 (lot AD): backups, restores and seeds on this node. Absent: `backup` operations are refused. */
  transferBackup?: BackupTransferRunner | undefined;
  /** Server of the agent: a volume a restore creates carries its label (I25). */
  serverId?: string | undefined;
  /** M5-E (lot AB): the node's file log of the build, written beside the journal. */
  buildLog?: ((request: AgentBuildRequest) => LogSink) | undefined;
}

const LOG_LINE_MAX_LENGTH = 4000;

/** Build output as `log` runtime events, like the build log of the control plane, and to `file`. */
function logSink(ctx: OperationContext, file: LogSink | undefined): LogSink {
  return {
    write: line => {
      file?.write(line);
      ctx.emit({ type: "log", message: line.slice(0, LOG_LINE_MAX_LENGTH), data: { step: "build" } });
    },
  };
}

/** The repository to clone, pinned to the commit the control plane resolved. */
function pinnedSource(source: NonNullable<AgentBuildRequest["source"]>): GitSource {
  const { credentialRef: _ignored, ...git } = source.git;
  // The fetcher only asks for a token when the source names a credential: the clear credential the
  // control plane sent stands for whatever reference it resolved.
  return {
    ...git,
    ref: source.commitSha,
    ...(source.credential ? { credentialRef: source.git.credentialRef ?? { provider: "agent", key: "build" } } : {}),
  };
}

async function build(
  dependencies: OperationRunnerDependencies,
  request: AgentBuildRequest,
  ctx: OperationContext
): Promise<Artifact> {
  const builder = dependencies.builders.get(request.build.type);
  if (!builder)
    throw new AcornError("UNSUPPORTED_BUILD_TYPE", `Builds of type ${request.build.type} are not supported`);
  const log = logSink(ctx, dependencies.buildLog?.(request));
  const workdir = join(dependencies.stateDir, "builds", request.deploymentId);
  try {
    let source: FetchedSource | undefined;
    if (request.source) {
      ctx.emit({ type: "step", message: "Cloning the source on the node", data: { step: "fetch" } });
      // A clone left behind by an interrupted build would make the fetcher refuse the directory.
      await rm(workdir, { recursive: true, force: true });
      source = await dependencies
        .fetcherFor(request.source.credential)
        .fetch(pinnedSource(request.source), { signal: ctx.signal, workdir, log });
      if (!source.commitSha.startsWith(request.source.commitSha))
        throw new AcornError("SOURCE_FETCH_FAILED", "The node checked out another commit than the control plane");
    }
    ctx.emit({ type: "step", message: "Building on the node", data: { step: "build" } });
    const { source: _remote, ...fields } = request;
    return await builder.build(
      { ...fields, source, ...(request.source ? { repository: request.source.git } : {}) },
      { signal: ctx.signal, log }
    );
  } finally {
    await rm(workdir, { recursive: true, force: true });
  }
}

/** The transfer with the server label on its subjects' specs, as a deploy of this agent applies them. */
function labelled(transfer: BackupTransfer, serverId: string | undefined): BackupTransfer {
  if (!serverId) return transfer;
  const endpoint = (side: BackupEndpoint): BackupEndpoint =>
    side.kind === "source"
      ? { kind: "source", subject: { ...side.subject, spec: withServerLabels(side.subject.spec, serverId) } }
      : side;
  return { ...transfer, from: endpoint(transfer.from), to: endpoint(transfer.to) };
}

export function createOperationRunner(dependencies: OperationRunnerDependencies): OperationRunner {
  const { runtime } = dependencies;
  return async (body, ctx) => {
    switch (body.kind) {
      case "deploy": {
        const spec = body.deploy?.spec;
        if (!spec) throw new AcornError("VALIDATION_ERROR", "A deploy operation requires its deploy payload");
        // M5-A: the delivered values, in memory, answer the runtime's resolver for this spec only.
        const secrets = body.deploy?.secrets;
        const runtimeCtx = secrets?.length ? { ...ctx, resolveSecret: deliveredSecretResolver(spec, secrets) } : ctx;
        const applied = await runtime.apply(spec, runtimeCtx);
        // Between both, so that the deployment shows `verifying` during health checks (apps/api).
        ctx.emit({ type: "step", message: "Verifying health", data: { step: "verify" } });
        const verified = await runtime.verify(spec, runtimeCtx);
        return { ...applied, ...verified };
      }
      case "build": {
        if (!body.build) throw new AcornError("VALIDATION_ERROR", "A build operation requires its build payload");
        return build(dependencies, body.build, ctx);
      }
      case "reconcile": {
        if (!body.reconcile)
          throw new AcornError("VALIDATION_ERROR", "A reconcile operation requires its reconcile payload");
        return runtime.reconcile(body.reconcile.desired, ctx);
      }
      case "backup": {
        if (!body.backup) throw new AcornError("VALIDATION_ERROR", "A backup operation requires its backup payload");
        if (!dependencies.transferBackup) throw new AcornError("UNSUPPORTED", "This agent does not run backups");
        return dependencies.transferBackup(labelled(body.backup, dependencies.serverId), ctx);
      }
    }
  };
}
