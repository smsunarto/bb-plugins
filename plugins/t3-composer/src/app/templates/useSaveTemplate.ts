import type { PluginComposerApi } from "@get-bb/plugin-sdk/app";
import { useEffect } from "react";
import { discardChangedSave, setComposerUploadsInFlight, stashComposerDraft } from "./events";
import { useTemplateChange } from "./useTemplateChange";

/**
 * Saves the composer's draft as a template and clears it. While mounted it also says whether the
 * composer has uploads in flight, which the templates dialog and prompt links wait for.
 */
export function useSaveTemplate({
  composer,
  isUploading,
  showError,
}: {
  composer: PluginComposerApi;
  isUploading: boolean;
  showError: (message: string) => void;
}) {
  const { mutate } = useTemplateChange();
  const { key, draft } = composer;
  useEffect(() => {
    setComposerUploadsInFlight(key, isUploading);
    return () => setComposerUploadsInFlight(key, false);
  }, [key, isUploading]);
  useEffect(() => discardChangedSave(key, draft), [key, draft]);
  return () => stashComposerDraft({ composer, mutate, uploadsInFlight: isUploading, showError });
}
