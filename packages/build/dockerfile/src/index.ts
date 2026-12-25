// Public API of @neotamia/ntacorn-build-dockerfile (lot D, NTA-26): BuildKit build of a fetched
// source, tagged acorn.local/<hex(resourceId)>:<hex(deploymentId)> (builtImageTag), never pushed.
import { mkdir, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import {
  AcornError,
  LABELS,
  builtImageTag,
  type Artifact,
  type BuildRequest,
  type Builder,
} from "@neotamia/ntacorn-contracts";
import { resolveInside } from "./paths";
import { run, type RunResult } from "@neotamia/ntacorn-process";

export { resolveInside } from "./paths";

export interface DockerfileBuilderOptions {
  /** ACORN_STATE_DIR. Holds the image id file of a running build. */
  stateDir: string;
  /** docker binary. Default "docker" from PATH. */
  dockerBinary?: string | undefined;
}

/**
 * Labels of a built image. There is no image kind among the managed object kinds, so the image only
 * carries its owner labels; containers inherit them, and their own service labels override them.
 */
export function imageLabels(request: BuildRequest): Record<string, string> {
  return {
    [LABELS.deployment]: request.deploymentId,
    [LABELS.environment]: request.environmentId,
    [LABELS.instance]: request.instanceId,
    [LABELS.managed]: "true",
    [LABELS.project]: request.projectId,
    [LABELS.resource]: request.resourceId,
  };
}

export interface BuildInvocation {
  docker: string;
  dockerfile: string;
  context: string;
  tag: string;
  iidFile: string;
  labels: Record<string, string>;
  target?: string | undefined;
  args?: Record<string, string> | undefined;
}

/** `docker buildx build --load`: BuildKit always, and the image ends up in the local daemon. */
export function buildArgs(invocation: BuildInvocation): string[] {
  const args = [
    invocation.docker,
    "buildx",
    "build",
    "--load",
    "--progress",
    "plain",
    "--file",
    invocation.dockerfile,
    "--tag",
    invocation.tag,
    "--iidfile",
    invocation.iidFile,
  ];
  for (const [key, value] of Object.entries(invocation.labels).toSorted(([a], [b]) => a.localeCompare(b)))
    args.push("--label", `${key}=${value}`);
  if (invocation.target !== undefined) args.push("--target", invocation.target);
  for (const [key, value] of Object.entries(invocation.args ?? {}).toSorted(([a], [b]) => a.localeCompare(b)))
    args.push("--build-arg", `${key}=${value}`);
  args.push("--", invocation.context);
  return args;
}

/** Safe error for a failed build. The build output itself stays in the build log. */
export function classifyBuildFailure(stderr: readonly string[], exitCode: number): AcornError {
  const text = stderr.join("\n").toLowerCase();
  if (
    /cannot connect to the docker daemon|permission denied while trying to connect|is the docker daemon running/.test(
      text
    )
  )
    return new AcornError("RUNTIME_UNAVAILABLE", "Docker is not reachable");
  if (/'buildx' is not a docker command|unknown command "buildx"|buildx component is missing/.test(text))
    return new AcornError("RUNTIME_UNAVAILABLE", "Docker buildx is not installed");
  return new AcornError("BUILD_FAILED", "The image build failed, see the build log", { exitCode });
}

const cancelled = (): AcornError => new AcornError("CANCELLED", "The build was cancelled");

const IMAGE_ID = /^sha256:[0-9a-f]{64}$/;
const TARGET = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

export function createDockerfileBuilder(options: DockerfileBuilderOptions): Builder {
  const docker = options.dockerBinary ?? "docker";
  return {
    kind: "dockerfile",
    async build(request, ctx): Promise<Artifact> {
      if (ctx.signal.aborted) throw cancelled();
      const { build, source } = request;
      if (build.type !== "dockerfile")
        throw new AcornError("UNSUPPORTED_BUILD_TYPE", "The dockerfile builder only handles dockerfile builds");
      if (!source) throw new AcornError("BUILD_FAILED", "A dockerfile build needs a fetched source");
      if (build.target !== undefined && !TARGET.test(build.target))
        throw new AcornError("BUILD_FAILED", "The build target is not valid");

      const context = await resolveInside(source.path, build.context ?? ".", "directory", "build context");
      const dockerfile = await resolveInside(source.path, build.dockerfile ?? "Dockerfile", "file", "Dockerfile");
      const tag = builtImageTag(request.resourceId, request.deploymentId);
      const tmp = join(options.stateDir, "tmp");
      await mkdir(tmp, { recursive: true });
      const iidFile = join(tmp, `build-${request.deploymentId}.iid`);

      let result: RunResult;
      try {
        ctx.log.write(`Building ${tag}`);
        try {
          result = await run(
            buildArgs({
              docker,
              dockerfile,
              context,
              tag,
              iidFile,
              labels: imageLabels(request),
              target: build.target,
              args: build.args,
            }),
            {
              env: { ...process.env } as Record<string, string>,
              signal: ctx.signal,
              onLine: line => ctx.log.write(line),
            }
          );
        } catch (error) {
          if (ctx.signal.aborted) throw cancelled();
          if ((error as NodeJS.ErrnoException).code === "ENOENT")
            throw new AcornError("RUNTIME_UNAVAILABLE", "The docker binary was not found");
          throw new AcornError("RUNTIME_UNAVAILABLE", "docker could not be started");
        }
        // Killing the docker client ends its BuildKit session, which cancels the build.
        if (ctx.signal.aborted) throw cancelled();
        if (result.exitCode !== 0) throw classifyBuildFailure(result.stderrTail, result.exitCode);
        const imageId = (await readFile(iidFile, "utf8").catch(() => "")).trim();
        ctx.log.write(`Built ${tag}${IMAGE_ID.test(imageId) ? ` (${imageId})` : ""}`);
        const artifact: Artifact = { imageRef: tag, builtAt: new Date().toISOString() };
        if (IMAGE_ID.test(imageId)) artifact.imageDigest = imageId;
        return artifact;
      } finally {
        await rm(iidFile, { force: true });
      }
    },
  };
}
