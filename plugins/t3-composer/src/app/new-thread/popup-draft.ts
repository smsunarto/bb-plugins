import { createContext } from "react";
import { nanoid } from "nanoid";
import type {
  ComposerDraftSnapshot,
  ComposerSelection,
  PluginComposerApi,
} from "@get-bb/plugin-sdk/app";
import { noHandPicks, type HandPicks } from "./pick-by-hand";

/** One prompt written in the New thread popup, with the picks it opens on. */
export interface PopupDraft {
  /** Where bb stores the prompt, and the scope of its fan-out models. */
  readonly key: string;
  /** Null until the popup closes or sends; it then opens on the saved picks. */
  selection: ComposerSelection | null;
  /** The prompt on screen. bb empties its own copy before it calls `onSubmit`. */
  latest: ComposerDraftSnapshot | null;
  /** A failed send's prompt, put back once when the popup opens on this draft. */
  restore: ComposerDraftSnapshot | null;
  /** Why that send failed. */
  error: string | null;
  toastId?: string;
  /** What the user picked by hand, which presets keep. */
  hand: HandPicks;
}

export function newDraft(from: Partial<PopupDraft> = {}): PopupDraft {
  return {
    selection: null,
    latest: null,
    restore: null,
    error: null,
    hand: noHandPicks(),
    ...from,
    key: "t3-composer:new-thread:" + nanoid(),
  };
}

/** The draft the popup shows; null in every other composer. */
export const PopupDraftContext = createContext<PopupDraft | null>(null);

/** Runs before paint for every change of the prompt, so a restored one never shows empty. */
export function syncPrompt(
  draft: PopupDraft,
  prompt: ComposerDraftSnapshot,
  composer: Pick<PluginComposerApi, "replace">,
) {
  const { restore } = draft;
  draft.latest = restore ?? prompt;
  if (!restore) return;
  draft.restore = null;
  composer.replace(restore);
}
