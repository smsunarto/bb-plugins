import type { PluginComposerApi } from "@get-bb/plugin-sdk/app";
import type { StoredEphemeralSecret } from "../../contract/secrets";
import {
  isValidSecretVariableName,
  suggestUniqueVariableName,
  type DetectedSecret,
} from "../../core/secret-detect";

export const PENDING_SECRETS_SUBMIT_BLOCKED_REASON =
  "Secure or remove pending secrets before sending.";
export const PENDING_SECRETS_SAVE_BLOCKED_REASON =
  "Secure or remove pending secrets before saving.";

export interface StagedSecret {
  readonly id: string;
  readonly name: string;
  readonly value: string;
  readonly masked: string;
  readonly provider: string | null;
  readonly source: "assignment" | "bare";
  readonly rawLine: string;
}

export interface EphemeralStorageTarget {
  readonly threadId?: string;
  readonly environmentId?: string;
  readonly hostId?: string;
  readonly projectId?: string;
}

/**
 * Merge newly detected pasted secrets into local staged state.
 * - Identical `(name, value)` or already-staged bare values are deduplicated.
 * - Bare tokens that collide with an existing staged name receive a unique `_2`, `_3` suffix.
 * - Explicit `NAME=value` assignments keep their parsed name even when it collides with an
 *   existing staged chip (with a different value) so the user can choose Rename or Replace existing.
 */
export function stageDetectedSecrets(
  existing: readonly StagedSecret[],
  detected: readonly DetectedSecret[],
  createId: () => string,
): StagedSecret[] {
  const next = [...existing];
  const takenNames = new Set(existing.map((secret) => secret.name));

  for (const item of detected) {
    const exactMatch = next.some(
      (secret) =>
        secret.value === item.value && (item.source === "bare" || secret.name === item.name),
    );
    if (exactMatch) continue;

    const name =
      item.source === "bare" ? suggestUniqueVariableName(item.name, takenNames) : item.name;
    takenNames.add(name);

    next.push({
      id: createId(),
      name,
      value: item.value,
      masked: item.masked,
      provider: item.provider,
      source: item.source,
      rawLine: item.rawLine,
    });
  }

  return next;
}

/** Variable names shared by two or more staged chips. */
export function duplicateSecretNames(secrets: readonly StagedSecret[]): Set<string> {
  const counts = new Map<string, number>();
  for (const secret of secrets) {
    counts.set(secret.name, (counts.get(secret.name) ?? 0) + 1);
  }
  const duplicates = new Set<string>();
  for (const [name, count] of counts) {
    if (count > 1) duplicates.add(name);
  }
  return duplicates;
}

export function findConflictingSecret(
  secrets: readonly StagedSecret[],
  id: string,
  candidateName: string,
): StagedSecret | null {
  return secrets.find((secret) => secret.id !== id && secret.name === candidateName) ?? null;
}

export function renameStagedSecret(
  secrets: readonly StagedSecret[],
  id: string,
  nextName: string,
  mode: "rename" | "replace",
): StagedSecret[] {
  const trimmed = nextName.trim();
  if (!isValidSecretVariableName(trimmed)) return [...secrets];
  const next: StagedSecret[] = [];
  for (const secret of secrets) {
    if (secret.id === id) {
      next.push({
        id: secret.id,
        name: trimmed,
        value: secret.value,
        masked: secret.masked,
        provider: secret.provider,
        source: secret.source,
        rawLine: secret.rawLine,
      });
    } else if (mode !== "replace" || secret.name !== trimmed) {
      next.push(secret);
    }
  }
  return next;
}

export function removeStagedSecret(secrets: readonly StagedSecret[], id: string): StagedSecret[] {
  return secrets.filter((secret) => secret.id !== id);
}

/** Format clean, non-secret references inserted into the composer draft after securing. */
export function formatStoredSecretReferences(stored: readonly StoredEphemeralSecret[]): string {
  return stored
    .map((entry) => `${entry.name} (stored in ${entry.filePath}, expires in 24h)`)
    .join("\n");
}

/** Format staged secrets back into raw text when the user explicitly confirms "Paste as is". */
export function formatRawSecretsForPaste(secrets: readonly StagedSecret[]): string {
  return secrets
    .map((secret) => {
      if (secret.source === "assignment") {
        // If user renamed an assignment chip, reflect the updated name on paste-as-is.
        const currentPrefix = new RegExp(`^(?:export[ \\t]+)?${secret.name}[ \\t]*=`, "u");
        if (!currentPrefix.test(secret.rawLine.trim())) {
          return `${secret.name}=${secret.value}`;
        }
      }
      return secret.rawLine;
    })
    .join("\n");
}

function resolveNewThreadTarget(
  projectId: string | null | undefined,
  selection: PluginComposerApi["selection"],
): EphemeralStorageTarget {
  const target: { hostId?: string; environmentId?: string; projectId?: string } = {};
  const resolvedProject = selection?.projectId ?? projectId ?? undefined;
  if (resolvedProject) target.projectId = resolvedProject;

  const env = selection?.environment;
  if (env?.type === "host" && env.hostId) target.hostId = env.hostId;
  else if (env?.type === "reuse") target.environmentId = env.environmentId;
  else if (env?.type === "provider" && env.machine?.type === "existing") {
    target.hostId = env.machine.hostId;
  }
  return target;
}

/** Derive the target thread/environment/host/project identifiers from the active composer handle. */
export function resolveEphemeralTarget(
  composer: Pick<PluginComposerApi, "scope" | "selection">,
): EphemeralStorageTarget {
  const { scope, selection } = composer;
  switch (scope.kind) {
    case "thread":
    case "queued-message": {
      const target: { threadId: string; environmentId?: string; projectId: string } = {
        threadId: scope.threadId,
        projectId: scope.projectId,
      };
      if (scope.environmentId) target.environmentId = scope.environmentId;
      return target;
    }
    case "threads": {
      const target: { threadId?: string; environmentId?: string; projectId?: string } = {};
      if (scope.threadIds[0]) target.threadId = scope.threadIds[0];
      if (scope.environmentId) target.environmentId = scope.environmentId;
      if (scope.projectId) target.projectId = scope.projectId;
      return target;
    }
    case "new-thread":
      return resolveNewThreadTarget(scope.projectId, selection);
    default: {
      const _exhaustive: never = scope;
      return _exhaustive;
    }
  }
}
