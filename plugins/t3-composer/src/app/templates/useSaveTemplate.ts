import type { PluginComposerApi } from "@get-bb/plugin-sdk/app";
import { useEffect } from "react";
import { shared } from "../window";
import { stashComposerDraft } from "./draft-templates";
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
    const { saves } = shared.templates;
    saves.setUploading(key, isUploading);
    return () => saves.setUploading(key, false);
  }, [key, isUploading]);
  useEffect(() => shared.templates.saves.noteDraft(key, draft), [key, draft]);
  return (report = showError) =>
    stashComposerDraft({ composer, mutate, uploadsInFlight: isUploading, showError: report });
}
