import { chmod, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { Type, type Static } from "typebox";
import { Value } from "typebox/value";
import { IdSchema, ServerEndpointSchema } from "@neotamia/ntacorn-contracts";

// The agent's identity on disk, in `<ACORN_AGENT_STATE_DIR>/identity` (mode 0700): what the join
// returned, the agent key and certificate, the instance CA, and the key of a pending renewal. Every
// file is written to a temporary name, then renamed, so a crash never leaves half a key; keys are
// mode 0600. The join token is never stored.

export const AgentStateSchema = Type.Object(
  {
    serverId: IdSchema,
    instanceId: IdSchema,
    /** CN the agent requires from its clients (I23). */
    controlPlaneSubject: Type.String({ minLength: 1 }),
    endpoint: ServerEndpointSchema,
    joinedAt: Type.String(),
  },
  { additionalProperties: false }
);
export type AgentState = Static<typeof AgentStateSchema>;

export interface AgentIdentity {
  state: AgentState;
  keyPem: string;
  certificatePem: string;
  caPem: string;
}

export interface IdentityStore {
  readonly dir: string;
  /** The saved identity, or null before the first join. Throws when the files are incomplete. */
  load(): Promise<AgentIdentity | null>;
  save(identity: AgentIdentity): Promise<void>;
  /** Key of the CSR handed to the control plane for a renewal, until its certificate comes back. */
  savePendingKey(keyPem: string): Promise<void>;
  loadPendingKey(): Promise<string | null>;
  /** Makes the pending key and this certificate the agent identity. */
  promote(certificatePem: string): Promise<AgentIdentity>;
}

const FILES = {
  state: "agent.json",
  key: "agent-key.pem",
  certificate: "agent-cert.pem",
  ca: "ca.pem",
  pendingKey: "pending-key.pem",
} as const;
const SECRET_MODE = 0o600;
const PUBLIC_MODE = 0o644;

async function readOptional(path: string): Promise<string | null> {
  try {
    return await readFile(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

export function createIdentityStore(dir: string): IdentityStore {
  const path = (name: string) => join(dir, name);

  async function write(name: string, content: string, mode: number): Promise<void> {
    await mkdir(dir, { recursive: true, mode: 0o700 });
    await chmod(dir, 0o700);
    const temporary = path(`.${name}.tmp`);
    await writeFile(temporary, content, { mode });
    // writeFile honours the umask: set the mode explicitly before the file gets its real name.
    await chmod(temporary, mode);
    await rename(temporary, path(name));
  }

  async function load(): Promise<AgentIdentity | null> {
    const [stateText, keyPem, certificatePem, caPem] = await Promise.all([
      readOptional(path(FILES.state)),
      readOptional(path(FILES.key)),
      readOptional(path(FILES.certificate)),
      readOptional(path(FILES.ca)),
    ]);
    if (stateText === null && keyPem === null && certificatePem === null) return null;
    if (stateText === null || keyPem === null || certificatePem === null || caPem === null)
      throw new Error(`The agent identity in ${dir} is incomplete: remove the directory and join again`);
    const state: unknown = JSON.parse(stateText);
    if (!Value.Check(AgentStateSchema, state)) throw new Error(`The agent state in ${dir} is invalid`);
    return { state, keyPem, certificatePem, caPem };
  }

  return {
    dir,
    load,
    async save(identity) {
      await write(FILES.key, identity.keyPem, SECRET_MODE);
      await write(FILES.ca, identity.caPem, PUBLIC_MODE);
      await write(FILES.certificate, identity.certificatePem, PUBLIC_MODE);
      // Written last: its presence marks a complete identity.
      await write(FILES.state, `${JSON.stringify(identity.state, null, 2)}\n`, SECRET_MODE);
    },
    savePendingKey: keyPem => write(FILES.pendingKey, keyPem, SECRET_MODE),
    loadPendingKey: () => readOptional(path(FILES.pendingKey)),
    async promote(certificatePem) {
      const keyPem = await readOptional(path(FILES.pendingKey));
      if (keyPem === null) throw new Error("No renewal is pending");
      const current = await load();
      if (!current) throw new Error("The agent has not joined yet");
      // Two atomic writes: a crash in between leaves the new certificate with the old key and the
      // pending key still on disk, which the renewal repairs at start (recoverRenewal).
      await write(FILES.certificate, certificatePem, PUBLIC_MODE);
      await write(FILES.key, keyPem, SECRET_MODE);
      await rm(path(FILES.pendingKey), { force: true });
      return { ...current, keyPem, certificatePem };
    },
  };
}
