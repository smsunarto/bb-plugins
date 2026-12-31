import { useTemplateChange } from "./useTemplateChange";
import { useEffect, useEffectEvent, type RefObject } from "react";
import type { ExperimentalComposerPendingUpload, PluginComposerApi } from "@get-bb/plugin-sdk/app";
import { isImeComposing } from "@bb-plugins/ui/lib/ime-keyboard";
import { currentPlatform } from "../model-picker/model-shortcuts";
import { discardChangedSave, runPromptStashShortcut, setComposerUploadsInFlight } from "./events";

export interface UsePromptStashShortcutOptions {
  formRef: RefObject<HTMLFormElement | null>;
  composer: PluginComposerApi;
  pendingUploads?: readonly ExperimentalComposerPendingUpload[];
  isAttaching?: boolean;
  hasPendingSecrets?: boolean;
  warnPendingSecrets?: () => void;
  showError: (message: string) => void;
}

export function isPromptStashShortcutEvent(
  event: Pick<
    KeyboardEvent,
    "key" | "code" | "metaKey" | "ctrlKey" | "altKey" | "shiftKey" | "isComposing" | "keyCode"
  >,
  platform = currentPlatform(),
): boolean {
  if (isImeComposing(event) || event.altKey || event.shiftKey) return false;
  const isMac = platform === "mac";
  if (isMac ? !event.metaKey || event.ctrlKey : !event.ctrlKey || event.metaKey) return false;
  return event.key.toLowerCase() === "s" || event.code === "KeyS";
}

/**
 * Handles Cmd+S (macOS) / Ctrl+S (Windows/Linux) while focus is inside the composer
 * and tracks in-flight attachment uploads for stash guards.
 */
export function usePromptStashShortcut({
  formRef,
  composer,
  pendingUploads,
  isAttaching = false,
  hasPendingSecrets = false,
  warnPendingSecrets,
  showError,
}: UsePromptStashShortcutOptions): void {
  const { mutate } = useTemplateChange();
  const uploadsInFlight = Boolean(isAttaching || (pendingUploads && pendingUploads.length > 0));

  useEffect(() => {
    setComposerUploadsInFlight(composer.key, uploadsInFlight);
    return () => setComposerUploadsInFlight(composer.key, false);
  }, [composer.key, uploadsInFlight]);

  useEffect(() => {
    discardChangedSave(composer.key, composer.draft);
  }, [composer.key, composer.draft]);
  const handleKeyDown = useEffectEvent((event: KeyboardEvent) => {
    if (event.defaultPrevented || !isPromptStashShortcutEvent(event)) return;
    event.preventDefault();
    event.stopPropagation();
    if (hasPendingSecrets) {
      warnPendingSecrets?.();
      return;
    }
    runPromptStashShortcut({
      mutate,
      composer,
      uploadsInFlight,
      showError,
    });
  });

  useEffect(() => {
    const form = formRef.current;
    if (!form) return;
    const listener = (event: KeyboardEvent) => handleKeyDown(event);
    form.addEventListener("keydown", listener, true);
    return () => form.removeEventListener("keydown", listener, true);
  }, [formRef]);
}
