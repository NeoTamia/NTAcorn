import type { Variable, VariableInput } from "@neotamia/ntacorn-contracts";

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
    }));
}

export function emptyDraft(): VariableDraft {
  return { id: nextDraftId++, key: "", value: "", isSecret: false, storedSecret: false, replace: false };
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
    if (keepsStoredSecret(draft)) return { key, isSecret: true };
    return { key, value: draft.value, isSecret: draft.isSecret };
  });
}

/** Whether the drafts differ from what the API returned. */
export function draftsChanged(drafts: readonly VariableDraft[], variables: readonly Variable[]): boolean {
  if (drafts.length !== variables.length) return true;
  const byKey = new Map(variables.map(variable => [variable.key, variable]));
  return drafts.some(draft => {
    const stored = byKey.get(draft.key.trim());
    if (!stored || stored.isSecret !== draft.isSecret) return true;
    return draft.isSecret ? !keepsStoredSecret(draft) : stored.value !== draft.value;
  });
}
