import type { SecretRef, Variable, VariableInput } from "@neotamia/ntacorn-contracts";

/** EnvKeySchema of the contracts. */
export const ENV_KEY_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/;

/**
 * One row of the variable editor. A stored secret is never sent back by the API: it keeps its
 * value until `replace` is set and a new value typed.
 */
export interface VariableDraft {
  /** Stable key for the list while the name is edited. */
  id: number;
  key: string;
  value: string;
  isSecret: boolean;
  /** The secret already exists at this level under `originalKey`. */
  storedSecret: boolean;
  originalKey?: string | undefined;
  replace: boolean;
  /** M5: the secret is read from a provider; the row keeps the reference until it is replaced. */
  secretRef?: SecretRef | undefined;
  /** M5-A: a secret mounted as a file at this absolute path; empty for an environment variable. */
  mountPath: string;
}

let nextDraftId = 1;

export function toDrafts(variables: readonly Variable[]): VariableDraft[] {
  return variables
    .toSorted((a, b) => a.key.localeCompare(b.key))
    .map(variable => ({
      id: nextDraftId++,
      key: variable.key,
      value: variable.isSecret ? "" : (variable.value ?? ""),
      isSecret: variable.isSecret,
      storedSecret: variable.isSecret,
      originalKey: variable.key,
      replace: false,
      ...(variable.secretRef ? { secretRef: variable.secretRef } : {}),
      mountPath: variable.mountPath ?? "",
    }));
}

export function emptyDraft(): VariableDraft {
  return { id: nextDraftId++, key: "", value: "", isSecret: false, storedSecret: false, replace: false, mountPath: "" };
}

/** Whether a row still holds the stored secret value (unchanged key, no new value). */
export function keepsStoredSecret(draft: VariableDraft): boolean {
  return draft.storedSecret && draft.isSecret && !draft.replace && draft.key === draft.originalKey;
}

/** Problems that keep the list from being saved, by row id. */
export function draftProblems(drafts: readonly VariableDraft[]): Map<number, string> {
  const problems = new Map<number, string>();
  const seen = new Map<string, number>();
  for (const draft of drafts) {
    const key = draft.key.trim();
    if (!key) problems.set(draft.id, "Enter a name.");
    else if (!ENV_KEY_PATTERN.test(key))
      problems.set(draft.id, "Use letters, digits and underscores, not starting with a digit.");
    else if (seen.has(key)) problems.set(draft.id, `${key} is already in the list.`);
    else if (draft.isSecret && !keepsStoredSecret(draft) && draft.value === "")
      problems.set(draft.id, "Enter the secret value.");
    else if (draft.isSecret && draft.mountPath.trim() && !draft.mountPath.trim().startsWith("/"))
      problems.set(draft.id, "The file path must be absolute.");
    if (key) seen.set(key, draft.id);
  }
  return problems;
}

/**
 * The body of PUT .../variables, which replaces the whole level. A stored secret left as is goes
 * without its value, so the API keeps the stored one; every other row carries its value.
 */
export function toVariableInputs(drafts: readonly VariableDraft[]): VariableInput[] {
  return drafts.map(draft => {
    const key = draft.key.trim();
    const path = draft.mountPath.trim();
    const mount = draft.isSecret && path ? { mountPath: path } : {};
    // A provider reference has no value to keep: it goes back as the reference itself.
    if (keepsStoredSecret(draft) && draft.secretRef) return { key, secretRef: draft.secretRef, ...mount };
    if (keepsStoredSecret(draft)) return { key, isSecret: true, ...mount };
    return { key, value: draft.value, isSecret: draft.isSecret, ...mount };
  });
}

/** Whether the drafts differ from what the API returned. */
export function draftsChanged(drafts: readonly VariableDraft[], variables: readonly Variable[]): boolean {
  if (drafts.length !== variables.length) return true;
  const byKey = new Map(variables.map(variable => [variable.key, variable]));
  return drafts.some(draft => {
    const stored = byKey.get(draft.key.trim());
    if (!stored || stored.isSecret !== draft.isSecret) return true;
    if ((stored.mountPath ?? "") !== (draft.isSecret ? draft.mountPath.trim() : "")) return true;
    return draft.isSecret ? !keepsStoredSecret(draft) : stored.value !== draft.value;
  });
}

/** A deployment in flight that a change of variables does not affect (NTA-44). */
export interface LiveDeployment {
  /** The resource it deploys; left out on that resource's own page. */
  resource?: string;
  revision: number;
}

function listNames(names: readonly string[]): string {
  return names.length < 2 ? (names[0] ?? "") : `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`;
}

/**
 * What the variables editor says about the deployments in flight, while editing (`editing`) and
 * once the change is saved (`saved`). Empty without any.
 */
export function liveDeploymentNotice(live: readonly LiveDeployment[], moment: "editing" | "saved"): string {
  const [first] = live;
  if (!first) return "";
  if (live.length === 1 && first.resource === undefined)
    return moment === "editing"
      ? `Revision ${first.revision} is deploying. It keeps the configuration it started with: this change waits for the next deployment.`
      : `Revision ${first.revision} keeps deploying with the configuration it started with. Deploy again to apply this change.`;
  if (live.length === 1)
    return moment === "editing"
      ? `${first.resource} is deploying revision ${first.revision}. It keeps the configuration it started with: this change waits for its next deployment.`
      : `${first.resource} keeps deploying revision ${first.revision} with the configuration it started with. Deploy it again to apply this change.`;
  const names = listNames(live.map(entry => `${entry.resource ?? "a resource"} (revision ${entry.revision})`));
  return moment === "editing"
    ? `${names} are deploying. They keep the configuration they started with: this change waits for their next deployments.`
    : `${names} keep deploying with the configuration they started with. Deploy them again to apply this change.`;
}
