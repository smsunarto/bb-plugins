import type { ComposerDraftSnapshot, ExperimentalComposerInput } from "@get-bb/plugin-sdk/app";
import { useState } from "react";
import { areDraftsEqual } from "../../core/draft";
import { useEditorSession } from "./composer-handle";

type History = ExperimentalComposerInput["history"];

/** Where Up and Down are in the sent prompts, and the draft they started from. */
export interface PromptHistorySession {
  index: number;
  original: ComposerDraftSnapshot;
  recalled: ComposerDraftSnapshot;
}

type Recall = PromptHistorySession & { of: unknown };

function isIntact({ of, index, recalled }: Recall, history: History): boolean {
  const entry = history?.entries[index];
  return (
    history !== undefined &&
    entry !== undefined &&
    of === history.resetKey &&
    areDraftsEqual(entry, recalled) &&
    areDraftsEqual(history.currentDraft, recalled)
  );
}

/** Recalls sent prompts. A recall ends once bb changes the entry under it or the person edits it. */
export function usePromptHistory(history: History, onRecall: () => void) {
  const session = useEditorSession();
  const [recall, setRecall] = useState<Recall | null>(null);
  if (recall !== null && !isIntact(recall, history)) setRecall(null);

  /** Puts `draft` in the composer, as step `next` of a recall or, with null, as its end. */
  function show(draft: ComposerDraftSnapshot, next: PromptHistorySession | null) {
    if (!history) return;
    setRecall(next && { ...next, of: history.resetKey });
    onRecall();
    history.onSelectEntry(draft);
    session.settle(() => session.focusEnd());
  }

  return { history, recall, show };
}
export type PromptHistory = ReturnType<typeof usePromptHistory>;
