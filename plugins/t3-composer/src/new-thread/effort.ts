import { createContext, useContext, useEffect, useRef } from "react";
import type { ComposerSelection, PluginComposerApi } from "@get-bb/plugin-sdk/app";
import { applySelection } from "../composer-settings/apply-selection";
import type { CatalogModel } from "../model-picker/catalog";

export const PopupSeed = createContext<ComposerSelection | null>(null);

function keyFor({ providerId, model }: ComposerSelection) {
  return providerId && model
    ? "t3-composer:popup-effort:" + JSON.stringify([providerId, model])
    : null;
}

// Only explicit, accepted picks are preferences. Merely displaying a default
// (including a fallback from another machine) must not replace one.
export function rememberEffort(selection: ComposerSelection) {
  const key = keyFor(selection);
  if (!key || !selection.reasoningLevel) return;
  try {
    localStorage.setItem(key, selection.reasoningLevel);
  } catch {
    // Storage can be disabled. The pick still applies to this thread.
  }
}

export function usePopupEffort(composer: PluginComposerApi, model: CatalogModel | undefined) {
  const seed = useContext(PopupSeed);
  const selection = composer.selection;
  const key = seed && selection && keyFor(selection);
  const restored = useRef(seed?.reasoningLevel ? keyFor(seed) : null);
  useEffect(() => {
    if (!key || !model || restored.current === key) return;
    restored.current = key;
    let saved;
    try {
      saved = localStorage.getItem(key);
    } catch {
      return;
    }
    if (!saved) return;
    const reasoningLevel = model.supportedReasoningEfforts.some((e) => e.reasoningEffort === saved)
      ? saved
      : model.defaultReasoningEffort;
    if (reasoningLevel && reasoningLevel !== selection?.reasoningLevel) {
      void applySelection(composer, { reasoningLevel });
    }
  }, [composer, key, model, selection?.reasoningLevel]);
  return seed !== null;
}
