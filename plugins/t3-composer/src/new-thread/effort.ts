import {
  createContext,
  useContext,
  useEffect,
  useEffectEvent,
  useRef,
  type RefObject,
} from "react";
import type { ComposerSelection, PluginComposerApi } from "@get-bb/plugin-sdk/app";
import { applySelection } from "../composer-settings/apply-selection";
import type { CatalogModel } from "../model-picker/catalog";

export type EffortRequest = RefObject<ComposerSelection | null>;
// Wide page picks can supersede a deferred mobile restore without enabling popup defaults.
export const CancelPageEffort = createContext<(() => void) | null>(null);
export const PopupSeed = createContext<{
  request?: EffortRequest;
  onRestore?: (target: ComposerSelection, level: string) => () => void;
} | null>(null);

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

// Leave bb’s own default untouched when there is no preference.
export function resolveEffort(selection: ComposerSelection, model: CatalogModel) {
  if (selection.reasoningLevel) return selection.reasoningLevel;
  const key = keyFor(selection);
  if (!key) return;
  let saved;
  try {
    saved = localStorage.getItem(key);
  } catch {
    return;
  }
  if (!saved) return;
  return model.supportedReasoningEfforts.some((e) => e.reasoningEffort === saved)
    ? saved
    : model.defaultReasoningEffort;
}

// Only requests without a model need a second step. An explicit choice
// supersedes any unresolved request, even before the SDK publishes it.
export function requestEffort(
  pending: EffortRequest,
  request: ComposerSelection,
  model?: CatalogModel,
) {
  pending.current = !model && !request.reasoningLevel ? request : null;
  if (!model) return request;
  const reasoningLevel = resolveEffort(request, model);
  return reasoningLevel ? { ...request, reasoningLevel } : request;
}

export function usePopupEffort(composer: PluginComposerApi, model: CatalogModel | undefined) {
  const seed = useContext(PopupSeed);
  const pending = useRef<ComposerSelection | null>({});
  const request = seed && (seed.request ?? pending);
  const providerId = composer.selection?.providerId;
  // A provider switch can briefly pair the new provider with the old model.
  // Only a model belonging to this provider identifies a resolved selection.
  const selectedModel = model?.model;
  const onSelection = useEffectEvent(async () => {
    const target = request?.current;
    if (!request || !target || !providerId || !model) return;
    if (target.providerId && target.providerId !== providerId) return;
    if (target.model && target.model !== selectedModel && target.model !== model.id) return;
    const { reasoningLevel } = requestEffort(
      request,
      { ...target, providerId, model: selectedModel },
      model,
    );
    if (!reasoningLevel || reasoningLevel === composer.selection?.reasoningLevel) return;
    const cancelRestore = seed?.onRestore?.(target, reasoningLevel);
    const { applied } = await applySelection(composer, { reasoningLevel });
    if (applied?.reasoningLevel !== reasoningLevel) cancelRestore?.();
  });
  // Returning to compact can expose the request after the catalog is already ready.
  useEffect(() => {
    if (request && providerId && selectedModel) void onSelection();
  }, [providerId, selectedModel, request]);
  return request;
}
