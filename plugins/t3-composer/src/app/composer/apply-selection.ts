import type { ComposerSelection, PluginComposerApi } from "@get-bb/plugin-sdk/app";
import { refusedSettingMessage } from "../../core/selection";

/**
 * Sets this composer's pickers through BB, for every input that can: the pickers, the cycle
 * shortcuts and the `#` keywords. Never rejects: `error` says why BB refused or applied
 * something else, and `applied` is null when BB refused outright.
 */
export async function applySelection(
  composer: Pick<PluginComposerApi, "setSelection">,
  requested: ComposerSelection,
): Promise<{ applied: ComposerSelection | null; error: string | null }> {
  try {
    const applied = await composer.setSelection(requested);
    return { applied, error: refusedSettingMessage(requested, applied) };
  } catch (reason) {
    return { applied: null, error: reason instanceof Error ? reason.message : String(reason) };
  }
}
