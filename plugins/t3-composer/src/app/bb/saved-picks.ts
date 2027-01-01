import { refusedSettingMessage, withoutUnset } from "../../core/selection";
import { createContext, useContext, useEffect, useEffectEvent, useMemo } from "react";
import type { ComposerSelection, PluginComposerApi } from "@get-bb/plugin-sdk/app";
import { HandPicksContext } from "../new-thread/context";
import { pickByHand, type HandPicks } from "../new-thread/pick-by-hand";
import { shared } from "../window";
import { applySelection } from "../composer/apply-selection";

// The popup shares the picks bb's own New thread page saves, so either one opens on the last
// pick made in the other. The SDK keeps an embedded composer's picks local and has no API for
// the saved ones, so this reads and writes bb's private storage keys, with the rules of bb's
// `persisted-selection-fields.ts` and `createTabScopedStorage`: one provider, then a model,
// effort and speed per provider; the tab's value wins over the browser's, and "" means unset.
// If bb renames the keys, the popup opens on the project's defaults.

const PROVIDER_KEY = "bb.promptbox.provider";
const FIELDS = {
  model: "bb.promptbox.model",
  reasoningLevel: "bb.promptbox.reasoning",
  serviceTier: "bb.promptbox.service-tier",
} as const;
const FIELD_NAMES = ["model", "reasoningLevel", "serviceTier"] as const;

type Execution = Pick<ComposerSelection, "providerId" | "model" | "reasoningLevel" | "serviceTier">;

function fieldKey(field: keyof typeof FIELDS, providerId: string) {
  return `${FIELDS[field]}-${encodeURIComponent(providerId.trim())}-1`;
}

function read(key: string): string | undefined {
  try {
    return (sessionStorage.getItem(key) ?? localStorage.getItem(key)) || undefined;
  } catch {
    return undefined; // Storage can be disabled.
  }
}

function write(key: string, value: string) {
  try {
    sessionStorage.setItem(key, value);
    localStorage.setItem(key, value);
  } catch {
    // Storage can be full or disabled. The pick still applies to this thread.
  }
}

/** The saved model, effort and speed for one provider. */
function savedFor(providerId: string): Execution {
  const saved: Execution = { providerId };
  for (const field of FIELD_NAMES) {
    const value = read(fieldKey(field, providerId));
    if (value) Object.assign(saved, { [field]: value });
  }
  return saved;
}

/**
 * What bb's New thread page would select. Without a saved provider bb uses the project's, which
 * the caller passes once the composer has resolved it.
 */
export function savedPicks(projectProviderId?: string): Execution {
  const saved = read(PROVIDER_KEY) ?? projectProviderId;
  const providerId = shared.catalog.parentOf(saved) ?? saved;
  return providerId ? savedFor(providerId) : {};
}

/**
 * Saves the parts of a pick that changed the composer, as bb's page does for its own picks. A
 * value bb filled in, such as another project's default, is not a pick, so only what was
 * `requested` counts.
 */
export function savePicks(
  before: ComposerSelection,
  after: ComposerSelection,
  requested: ComposerSelection = after,
) {
  const { providerId, model, reasoningLevel, serviceTier } = after;
  if (!providerId || shared.catalog.parentOf(providerId)) return;
  const switched = Boolean(requested.providerId) && providerId !== before.providerId;
  const newModel = requested.model && model && (switched || model !== before.model);
  // A model picked under the project's own provider leaves the provider unset, as in bb.
  if (switched || (newModel && read(PROVIDER_KEY))) write(PROVIDER_KEY, providerId);
  if (newModel) write(fieldKey("model", providerId), model);
  // bb saves the effort a new model settles on, picked or not.
  if (reasoningLevel && (newModel || changed("reasoningLevel")))
    write(fieldKey("reasoningLevel", providerId), reasoningLevel);
  if (serviceTier && changed("serviceTier"))
    write(fieldKey("serviceTier", providerId), serviceTier);

  function changed(field: "reasoningLevel" | "serviceTier") {
    return requested[field] !== undefined && after[field] !== before[field];
  }
}

/**
 * An open popup's link to the saved picks, null in every other composer: bb saves its own page's
 * picks itself. `following` is false for a popup opened on its own selection, such as a resumed
 * draft or a prompt link; its picks are still saved. `applying` counts the picks in flight.
 */
export interface PopupPicks {
  following: boolean;
  applying: number;
}
export const PopupPicksContext = createContext<PopupPicks | null>(null);

/** What a pick in a composer has to do besides applying. */
export interface DraftPicks {
  hand: HandPicks | null;
  popup: PopupPicks | null;
}

export function useDraftPicks(): DraftPicks {
  const hand = useContext(HandPicksContext);
  const popup = useContext(PopupPicksContext);
  return useMemo(() => ({ hand, popup }), [hand, popup]);
}

type Settable = Pick<PluginComposerApi, "setSelection">;

/** Puts the saved picks back where bb reset the popup to its opening ones or a default. */
async function follow(composer: Settable, popup: PopupPicks, current: ComposerSelection) {
  // A plugin can toggle a variant directly through composer.setSelection. Reapplying the
  // saved parent when its models arrive would silently undo that draft's choice.
  if (!popup.following || popup.applying > 0 || shared.catalog.parentOf(current.providerId))
    return current;
  const saved = savedPicks(current.providerId);
  const stale = (["providerId", ...FIELD_NAMES] as const).some(
    (field) => saved[field] !== undefined && saved[field] !== current[field],
  );
  if (!stale) return current;
  // A saved pick this machine does not offer falls back silently, as on bb's page.
  return (await applySelection(composer, saved)).applied ?? current;
}

/** Applies a pick made by hand, which presets then leave alone. */
export function applyPick(
  composer: Settable,
  { hand, popup }: DraftPicks,
  before: ComposerSelection | null,
  requested: ComposerSelection,
) {
  return pickByHand(hand, requested, () => applyAndSave(composer, popup, before, requested));
}

/**
 * Applies a pick or a preset. In the popup it also does what bb's page does: a provider switch
 * brings back that provider's saved model, effort and speed, and the result is saved unless
 * the caller, which `stands` asks, is about to put things back.
 */
export async function applyAndSave(
  composer: Settable,
  popup: PopupPicks | null,
  before: ComposerSelection | null,
  requested: ComposerSelection,
  stands: (applied: ComposerSelection) => boolean = () => true,
): ReturnType<typeof applySelection> {
  if (!popup) return applySelection(composer, requested);
  const { providerId } = requested;
  const change =
    providerId && providerId !== before?.providerId
      ? { ...savedFor(providerId), ...withoutUnset(requested) }
      : requested;
  popup.applying++;
  let applied: ComposerSelection | null;
  let error: string | null;
  try {
    ({ applied, error } = await applySelection(composer, change));
  } finally {
    popup.applying--;
  }
  if (!applied) return { applied, error };
  error = refusedSettingMessage(requested, applied);
  if (!stands(applied)) return { applied, error };
  if (!error) savePicks(before ?? {}, applied, requested);
  return { applied: await follow(composer, popup, applied), error };
}

/**
 * Keeps a following popup on the saved picks when bb resolves the project's provider or resets
 * the composer for another project. Waits for `ready`, the selected model's catalog entry, so
 * it cannot land after a pick made meanwhile.
 */
export function useFollowSavedPicks(composer: PluginComposerApi, ready: boolean): void {
  const popup = useContext(PopupPicksContext);
  const { projectId, providerId } = composer.selection ?? {};
  const run = useEffectEvent(() => {
    if (popup && composer.selection) void follow(composer, popup, composer.selection);
  });
  useEffect(() => {
    if (ready && providerId) run();
    // oxlint-disable-next-line react/exhaustive-effect-dependencies -- a new project is a trigger: bb resets the composer for it.
  }, [ready, projectId, providerId]);
}
