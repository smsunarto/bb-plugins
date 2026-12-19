import {
  experimental_showErrorToast as showErrorToast,
  type PluginComposerApi,
} from "@get-bb/plugin-sdk/app";
import { isDraftEmpty } from "../composer-draft";
import { currentPlaces } from "../machine-picker/machine-data";
import { placementOf } from "../machine-picker/machine-options";
import {
  deletePromptStash,
  hasExpiredAttachments,
  readPromptStashes,
  savePromptStash,
  type PromptStashContext,
  type PromptStashEntry,
} from "./store";

export const OPEN_PROMPT_STASH_EVENT = "t3-composer:open-prompt-stash";

export interface OpenPromptStashDetail {
  composer: PluginComposerApi | null;
}

const inFlightUploadsByComposer = new Map<string, boolean>();

export function setComposerUploadsInFlight(composerKey: string, inFlight: boolean): void {
  if (inFlight) inFlightUploadsByComposer.set(composerKey, true);
  else inFlightUploadsByComposer.delete(composerKey);
}

export function isComposerUploadsInFlight(composerKey: string): boolean {
  return inFlightUploadsByComposer.get(composerKey) === true;
}

export function resetUploadsInFlightForTest(): void {
  inFlightUploadsByComposer.clear();
}

function resolveEnvironmentContext(
  scope: PluginComposerApi["scope"],
  selection: PluginComposerApi["selection"],
  hosts: ReturnType<typeof currentPlaces>["hosts"],
): { environmentId: string | null; environmentLabel: string | null } {
  let environmentId: string | null = "environmentId" in scope ? scope.environmentId : null;
  const env = selection?.environment;
  if (!env) return { environmentId, environmentLabel: null };

  if (env.type === "reuse" && "environmentId" in env && typeof env.environmentId === "string") {
    environmentId = env.environmentId;
  }
  const placement = placementOf(env);
  if (placement.hostId && hosts) {
    const hostName = hosts.find((host) => host.id === placement.hostId)?.name ?? placement.hostId;
    return { environmentId, environmentLabel: hostName };
  }
  if (env.type === "provider") {
    return { environmentId, environmentLabel: env.environmentProviderId };
  }
  return {
    environmentId,
    environmentLabel: env.type === "project-default" ? null : env.type,
  };
}

function resolveStashContext(composer: PluginComposerApi): PromptStashContext {
  const { scope, selection } = composer;
  const scopeProjectId = "projectId" in scope ? scope.projectId : null;
  const projectId = selection?.projectId ?? scopeProjectId ?? null;
  const places = currentPlaces();
  const projectName =
    projectId && places.projects
      ? (places.projects.find((project) => project.id === projectId)?.name ?? null)
      : null;
  const { environmentId, environmentLabel } = resolveEnvironmentContext(
    scope,
    selection,
    places.hosts,
  );
  const threadId =
    scope.kind === "thread" || scope.kind === "queued-message" ? scope.threadId : null;

  return {
    scopeKind: scope.kind,
    threadId,
    projectId,
    projectName,
    environmentId,
    environmentLabel,
    providerId: selection?.providerId ?? null,
    model: selection?.model ?? null,
    reasoningLevel: selection?.reasoningLevel ?? null,
    serviceTier: selection?.serviceTier ?? null,
    permissionMode: selection?.permissionMode ?? null,
  };
}

function reportWarning(message: string, showError?: (message: string) => void): void {
  if (showError) {
    showError(message);
    return;
  }
  showErrorToast({ error: new Error(message), fallbackMessage: message });
}

export interface StashDraftOptions {
  composer: PluginComposerApi;
  uploadsInFlight?: boolean;
  showError?: (message: string) => void;
}

export type StashDraftOutcome =
  | { kind: "stashed"; entry: PromptStashEntry }
  | { kind: "empty" }
  | { kind: "uploads-in-flight" }
  | { kind: "error"; error: string };

/**
 * Stashes the current draft into localStorage and clears the composer.
 * Refuses to clear if uploads are still in flight or storage fails.
 */
export function stashComposerDraft({
  composer,
  uploadsInFlight,
  showError,
}: StashDraftOptions): StashDraftOutcome {
  const uploading = uploadsInFlight ?? isComposerUploadsInFlight(composer.key);
  if (uploading) {
    reportWarning("Wait for file uploads to finish before stashing.", showError);
    return { kind: "uploads-in-flight" };
  }
  const draft = composer.draft;
  if (isDraftEmpty(draft)) {
    return { kind: "empty" };
  }
  const saved = savePromptStash({
    text: draft.text,
    mentions: draft.mentions,
    attachments: draft.attachments,
    context: resolveStashContext(composer),
  });
  if (!saved.ok) {
    reportWarning(saved.error, showError);
    return { kind: "error", error: saved.error };
  }
  composer.replace({ text: "", mentions: [], attachments: [] });
  return { kind: "stashed", entry: saved.entry };
}

export interface RestoreStashOptions {
  composer: PluginComposerApi;
  entry: PromptStashEntry;
  uploadsInFlight?: boolean;
  showError?: (message: string) => void;
  now?: number;
}

export type RestoreStashOutcome =
  | { kind: "restored"; expiredAttachments: boolean; stashedPrevious: boolean }
  | { kind: "uploads-in-flight" }
  | { kind: "error"; error: string };

/**
 * Restores a stashed entry into the composer and pops it from storage.
 * If the composer currently holds a non-empty draft, stashes it first so no work is lost.
 */
export function restorePromptStash({
  composer,
  entry,
  uploadsInFlight,
  showError,
  now = Date.now(),
}: RestoreStashOptions): RestoreStashOutcome {
  const uploading = uploadsInFlight ?? isComposerUploadsInFlight(composer.key);
  if (uploading) {
    reportWarning("Wait for file uploads to finish before restoring a stash.", showError);
    return { kind: "uploads-in-flight" };
  }

  let stashedPrevious = false;
  if (!isDraftEmpty(composer.draft)) {
    const savedCurrent = savePromptStash({
      text: composer.draft.text,
      mentions: composer.draft.mentions,
      attachments: composer.draft.attachments,
      context: resolveStashContext(composer),
    });
    if (!savedCurrent.ok) {
      reportWarning(savedCurrent.error, showError);
      return { kind: "error", error: savedCurrent.error };
    }
    stashedPrevious = true;
  }

  try {
    composer.replace({
      text: entry.text,
      mentions: [...entry.mentions],
      attachments: [...entry.attachments],
    });
  } catch (cause) {
    const message = cause instanceof Error ? cause.message : "Could not restore stashed draft.";
    reportWarning(message, showError);
    return { kind: "error", error: message };
  }

  deletePromptStash(entry.id);
  composer.focus();

  const expiredAttachments = hasExpiredAttachments(entry, now);
  if (expiredAttachments) {
    reportWarning(
      "Restored stash includes attachments older than 24h; re-attach files if upload expired.",
      showError,
    );
  }

  return { kind: "restored", expiredAttachments, stashedPrevious };
}

export function openPromptStashPicker(composer: PluginComposerApi | null): void {
  if (typeof window === "undefined") return;
  window.dispatchEvent(
    new CustomEvent<OpenPromptStashDetail>(OPEN_PROMPT_STASH_EVENT, {
      detail: { composer },
    }),
  );
}

/**
 * Runs the Cmd/Ctrl+S stash/restore shortcut flow for the focused composer:
 * - In-flight uploads -> warn and abort
 * - Non-empty draft -> stash and clear
 * - Empty draft with 1 stash -> immediately restore latest stash
 * - Empty draft with >1 stashes -> open Stash Picker
 */
export function runPromptStashShortcut(options: StashDraftOptions): void {
  const { composer, uploadsInFlight, showError } = options;
  const uploading = uploadsInFlight ?? isComposerUploadsInFlight(composer.key);
  if (uploading) {
    reportWarning("Wait for file uploads to finish before stashing.", showError);
    return;
  }
  if (!isDraftEmpty(composer.draft)) {
    stashComposerDraft(options);
    return;
  }
  const stashes = readPromptStashes();
  if (stashes.length === 1 && stashes[0]) {
    restorePromptStash({
      composer,
      entry: stashes[0],
      uploadsInFlight: false,
      showError,
    });
    return;
  }
  if (stashes.length > 1) {
    openPromptStashPicker(composer);
  }
}
