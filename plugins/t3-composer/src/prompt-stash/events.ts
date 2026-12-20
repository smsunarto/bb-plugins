import { nanoid } from "nanoid";
import type { useTemplateChange } from "./useTemplateChange";
import {
  experimental_showErrorToast as showErrorToast,
  type PluginComposerApi,
  type ComposerDraftSnapshot,
} from "@get-bb/plugin-sdk/app";
import { isDraftEmpty } from "../composer-draft";
import { currentPlaces } from "../machine-picker/machine-data";
import { placementOf } from "../machine-picker/machine-options";
import {
  templateTitle,
  hasExpiredAttachments,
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
  mutate: ReturnType<typeof useTemplateChange>["mutate"];
}

const saving = new Set<string>();
// A failed response may follow a committed INSERT. Keep that operation's ID
// until acknowledgement or a change to this composer's draft.
const pendingSaves = new Map<string, { id: string; draft: ComposerDraftSnapshot }>();
function sameDraft(a: ComposerDraftSnapshot, b: ComposerDraftSnapshot) {
  return (
    a.text === b.text &&
    JSON.stringify(a.mentions) === JSON.stringify(b.mentions) &&
    JSON.stringify(a.attachments) === JSON.stringify(b.attachments)
  );
}
export function discardChangedSave(key: string, draft: ComposerDraftSnapshot) {
  const pending = pendingSaves.get(key);
  if (pending && !sameDraft(pending.draft, draft)) pendingSaves.delete(key);
}

export async function stashComposerDraft({
  composer,
  uploadsInFlight,
  showError,
  mutate,
}: StashDraftOptions) {
  if (uploadsInFlight ?? isComposerUploadsInFlight(composer.key)) {
    reportWarning("Wait for file uploads to finish before saving.", showError);
    return false;
  }
  const draft = composer.draft;
  discardChangedSave(composer.key, draft);
  if (isDraftEmpty(draft) || saving.has(composer.key)) return false;
  const id = pendingSaves.get(composer.key)?.id ?? nanoid();
  pendingSaves.set(composer.key, { id, draft });
  saving.add(composer.key);
  try {
    const confirmed = await mutate({
      type: "save",
      entries: [
        {
          id,
          createdAt: Date.now(),
          revision: 0,
          title: templateTitle(draft.text, draft.attachments),
          text: draft.text,
          mentions: draft.mentions,
          attachments: draft.attachments,
          context: resolveStashContext(composer),
        },
      ],
    });
    if (confirmed !== 1) {
      reportWarning(
        "Save conflict. The template was changed or deleted on another device. Your draft is still here. Edit it to save a new template.",
        showError,
      );
      return false;
    }
    pendingSaves.delete(composer.key);
    let cleared = false;
    composer.replace((current) => {
      if (isComposerUploadsInFlight(composer.key) || !sameDraft(current, draft)) return current;
      cleared = true;
      return { text: "", mentions: [], attachments: [] };
    });
    return cleared;
  } catch (error) {
    reportWarning(error instanceof Error ? error.message : "Could not save template.", showError);
    return false;
  } finally {
    saving.delete(composer.key);
  }
}

export function restorePromptStash(
  composer: PluginComposerApi,
  entry: PromptStashEntry,
  showError: (message: string) => void,
) {
  if (isComposerUploadsInFlight(composer.key)) {
    showError("Wait for file uploads to finish before inserting.");
    return false;
  }
  try {
    composer.replace((current) => {
      const prefix = current.text + (current.text && entry.text ? "\n" : "");
      return {
        text: prefix + entry.text,
        mentions: [
          ...current.mentions,
          ...entry.mentions.map((m) => ({
            ...m,
            from: m.from + prefix.length,
            to: m.to + prefix.length,
          })),
        ],
        attachments: [...current.attachments, ...entry.attachments],
      };
    });
    composer.focus();
    if (hasExpiredAttachments(entry))
      reportWarning("Attachments older than 24 hours may need to be attached again.");
    return true;
  } catch (error) {
    showError(error instanceof Error ? error.message : "Could not insert template.");
    return false;
  }
}
export function openPromptStashPicker(composer: PluginComposerApi | null): void {
  if (typeof window === "undefined") return;
  window.dispatchEvent(
    new CustomEvent<OpenPromptStashDetail>(OPEN_PROMPT_STASH_EVENT, {
      detail: { composer },
    }),
  );
}

export function runPromptStashShortcut(options: StashDraftOptions) {
  if (isDraftEmpty(options.composer.draft) && !options.uploadsInFlight)
    openPromptStashPicker(options.composer);
  else void stashComposerDraft(options);
}
