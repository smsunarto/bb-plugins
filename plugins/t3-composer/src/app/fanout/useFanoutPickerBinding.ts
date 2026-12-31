import { findCatalogModel } from "../../core/catalog";
import { useCallback, useMemo } from "react";
import type { ComposerSelection, PluginComposerApi } from "@get-bb/plugin-sdk/app";
import { listedModelName, type ModelCatalog } from "../model-picker/catalog";
import { modelLabel } from "../../core/model-label";
import { isSideChatComposer } from "../composer/side-chat-composer";
import {
  clearFanoutTargets,
  fanoutTargetKey,
  toggleFanoutTarget,
  updateFanoutReasoningLevel,
  useFanoutScopeKey,
  useFanoutTargets,
} from "./store";
import type { FanoutModelTarget, ModelPickerFanoutProps } from "../../core/fanout";

function resolveCurrentTarget(
  selection: ComposerSelection | null,
  catalog: ModelCatalog,
): FanoutModelTarget | null {
  if (!selection?.providerId || !selection.model) return null;
  const catalogModel = findCatalogModel(
    catalog.catalogFor(selection.providerId).models,
    selection.model,
  );
  const label = modelLabel(
    selection.providerId,
    catalogModel?.displayName ??
      listedModelName(selection.providerId, selection.model) ??
      selection.model,
  );
  return {
    providerId: selection.providerId,
    model: selection.model,
    reasoningLevel: selection.reasoningLevel ?? catalogModel?.defaultReasoningEffort ?? "medium",
    label,
  };
}

/**
 * Connects `ComposerModelControls` / `ModelPicker` to the multi-model fan-out
 * store when mounted in a new-thread composer. Returns `undefined` for existing
 * threads where multi-model fan-out does not apply.
 */
export function useFanoutPickerBinding(args: {
  composer: PluginComposerApi;
  catalog: ModelCatalog;
  apply: (selection: ComposerSelection) => Promise<unknown>;
}): {
  fanout: ModelPickerFanoutProps | undefined;
  syncReasoningLevel: (reasoningLevel: string) => void;
} {
  const { composer, catalog, apply } = args;
  const enabled = composer.scope.kind === "new-thread" && !isSideChatComposer(composer);
  const scopeKey = useFanoutScopeKey(composer.key);
  const targets = useFanoutTargets(scopeKey);
  const selection = composer.selection;

  const selectedKeys = useMemo(
    () => new Set(targets.map((target) => fanoutTargetKey(target.providerId, target.model))),
    [targets],
  );

  const isSelected = useCallback(
    (providerId: string, model: string) => selectedKeys.has(fanoutTargetKey(providerId, model)),
    [selectedKeys],
  );

  const toggleModel = useCallback(
    (toggled: FanoutModelTarget) => {
      const currentTarget = resolveCurrentTarget(selection, catalog);
      const { collapsedTo } = toggleFanoutTarget(scopeKey, currentTarget, toggled);
      if (collapsedTo) {
        void apply({
          providerId: collapsedTo.providerId,
          model: collapsedTo.model,
          reasoningLevel: collapsedTo.reasoningLevel,
        });
      }
    },
    [apply, catalog, scopeKey, selection],
  );

  const clear = useCallback(() => {
    clearFanoutTargets(scopeKey);
  }, [scopeKey]);

  const syncReasoningLevel = useCallback(
    (reasoningLevel: string) => {
      if (!enabled || !selection?.providerId || !selection.model) return;
      updateFanoutReasoningLevel(scopeKey, selection.providerId, selection.model, reasoningLevel);
    },
    [enabled, scopeKey, selection],
  );

  const fanout = useMemo<ModelPickerFanoutProps | undefined>(
    () =>
      enabled
        ? {
            targets,
            isSelected,
            toggleModel,
            clear,
          }
        : undefined,
    [clear, enabled, isSelected, targets, toggleModel],
  );

  return { fanout, syncReasoningLevel };
}
