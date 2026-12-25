// Public API of @neotamia/ntacorn-build-image (lot D, NTA-16): resolves and pulls an image
// reference, returns its digest. Throws AcornError IMAGE_PULL_FAILED on a missing image.
import { AcornError, type Artifact, type Builder } from "@neotamia/ntacorn-contracts";
import { run, type RunResult } from "@neotamia/ntacorn-process";
import { parseImageReference, selectDigest } from "./reference";

export { familiarName, parseImageReference, selectDigest, type ImageReference } from "./reference";

export interface ImageBuilderOptions {
  /** docker binary. Default "docker" from PATH. */
  dockerBinary?: string | undefined;
}

export function pullArgs(docker: string, ref: string): string[] {
  return [docker, "pull", "--", ref];
}

export function inspectArgs(docker: string, ref: string): string[] {
  return [docker, "image", "inspect", "--format", "{{json .RepoDigests}}", "--", ref];
}

/** Safe error for a failed pull, from docker's stderr. The raw output only reaches the build log. */
export function classifyPullFailure(ref: string, stderr: readonly string[]): AcornError {
  const text = stderr.join("\n").toLowerCase();
  if (
    /cannot connect to the docker daemon|permission denied while trying to connect|is the docker daemon running/.test(
      text
    )
  )
    return new AcornError("RUNTIME_UNAVAILABLE", "Docker is not reachable");
  if (/connection refused|no such host|i\/o timeout|tls handshake timeout|network is unreachable/.test(text))
    return new AcornError("IMAGE_PULL_FAILED", `The registry of image ${ref} could not be reached`, { image: ref });
  if (/not found|manifest unknown|pull access denied|repository does not exist|unauthorized|denied/.test(text))
    return new AcornError("IMAGE_PULL_FAILED", `Image ${ref} was not found or access was denied`, { image: ref });
  return new AcornError("IMAGE_PULL_FAILED", `Image ${ref} could not be pulled`, { image: ref });
}

export function createImageBuilder(options: ImageBuilderOptions = {}): Builder {
  const docker = options.dockerBinary ?? "docker";
  return {
    kind: "image",
    async build(request, ctx): Promise<Artifact> {
      if (request.build.type !== "image")
        throw new AcornError("UNSUPPORTED_BUILD_TYPE", "The image builder only handles image builds");
      const ref = request.build.image;
      const reference = parseImageReference(ref);
      if (!reference) throw new AcornError("IMAGE_PULL_FAILED", "The image reference is not valid");
      const exec = async (cmd: string[], onLine?: (line: string) => void): Promise<RunResult> => {
        if (ctx.signal.aborted) throw new AcornError("CANCELLED", "The image pull was cancelled");
        let result: RunResult;
        try {
          result = await run(cmd, { env: { ...process.env } as Record<string, string>, signal: ctx.signal, onLine });
        } catch (error) {
          if (ctx.signal.aborted) throw new AcornError("CANCELLED", "The image pull was cancelled");
          if ((error as NodeJS.ErrnoException).code === "ENOENT")
            throw new AcornError("RUNTIME_UNAVAILABLE", "The docker binary was not found");
          throw new AcornError("RUNTIME_UNAVAILABLE", "docker could not be started");
        }
        if (ctx.signal.aborted) throw new AcornError("CANCELLED", "The image pull was cancelled");
        return result;
      };

      ctx.log.write(`Pulling ${ref}`);
      const pull = await exec(pullArgs(docker, ref), line => ctx.log.write(line));
      if (pull.exitCode !== 0) throw classifyPullFailure(ref, pull.stderrTail);

      const inspect = await exec(inspectArgs(docker, ref));
      let repoDigests: string[] = [];
      if (inspect.exitCode === 0) {
        try {
          const parsed: unknown = JSON.parse(inspect.stdout);
          if (Array.isArray(parsed)) repoDigests = parsed.filter((entry): entry is string => typeof entry === "string");
        } catch {
          // A missing digest only loses the pin; the image itself was pulled.
        }
      }
      const imageDigest = selectDigest(reference, repoDigests);
      ctx.log.write(imageDigest ? `Pulled ${ref} (${imageDigest})` : `Pulled ${ref} (no registry digest)`);
      return imageDigest ? { imageRef: ref, imageDigest } : { imageRef: ref };
    },
  };
}
