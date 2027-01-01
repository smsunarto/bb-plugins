import type { useTemplateChange } from "./useTemplateChange";
import {
  experimental_showErrorToast as showErrorToast,
  type PluginComposerApi,
} from "@get-bb/plugin-sdk/app";
import { isDraftEmpty } from "../../core/draft";
import type { PlaceLists } from "../machine-picker/place-store";
import { placementOf } from "../../core/placement";
import {
  templateTitle,
  hasExpiredAttachments,
  type PromptStashContext,
  type PromptStashEntry,
} from "../../core/templates";
import { shared } from "../window";
import { sameDraft } from "./template-saves";

function resolveEnvironmentContext(
  scope: PluginComposerApi["scope"],
  selection: PluginComposerApi["selection"],
  hosts: PlaceLists["hosts"],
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
  const places = shared.places.current();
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

/** Saves the composer's draft as a template and clears it. Returns whether it did both. */
export async function stashComposerDraft({
  composer,
  uploadsInFlight,
  showError,
  mutate,
}: StashDraftOptions): Promise<boolean> {
  const { saves } = shared.templates;
  const { key, draft } = composer;
  if (uploadsInFlight ?? saves.isUploading(key)) {
    reportWarning("Wait for file uploads to finish before saving.", showError);
    return false;
  }
  saves.noteDraft(key, draft);
  const id = isDraftEmpty(draft) ? null : saves.begin(key, draft);
  if (id === null) return false;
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
    saves.confirm(key);
    let cleared = false;
    composer.replace((current) => {
      if (saves.isUploading(key) || !sameDraft(current, draft)) return current;
      cleared = true;
      return { text: "", mentions: [], attachments: [] };
    });
    return cleared;
  } catch (error) {
    reportWarning(error instanceof Error ? error.message : "Could not save template.", showError);
    return false;
  } finally {
    saves.end(key);
  }
}

/**
 * Saves a composer's draft for the dialogs and links outside it. A composer this plugin draws
 * decides, as it does for its own Cmd/Ctrl+S; the draft of any other is saved as it stands.
 */
export async function saveDraftAsTemplate({
  composer,
  mutate,
  showError = reportWarning,
}: Omit<StashDraftOptions, "uploadsInFlight">): Promise<boolean> {
  const open = shared.composers.find(composer.key);
  if (open) return open.submit({ kind: "save-template" }, showError);
  return stashComposerDraft({ composer, mutate, showError });
}

export function restorePromptStash(
  composer: PluginComposerApi,
  entry: PromptStashEntry,
  showError: (message: string) => void,
) {
  if (shared.templates.saves.isUploading(composer.key)) {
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

/** The templates dialog, once `PromptStashOverlay` is mounted. */
export interface TemplatesDialog {
  open: (composer: PluginComposerApi | null) => void;
}

/** Opens the templates dialog, which inserts into `composer` where there is one. */
export function openPromptStashPicker(composer: PluginComposerApi | null): void {
  shared.templates.dialog.current?.open(composer);
}
