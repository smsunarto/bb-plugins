import { createContext, useContext, useEffect } from "react";
import type { ComposerSelection } from "@get-bb/plugin-sdk/app";

export const draftKey = "t3-composer:new-thread";
const selectionKey = draftKey + ":selection";
export const PopupComposer = createContext(false);

export function readSelection(): ComposerSelection | null {
  try {
    const saved = JSON.parse(localStorage.getItem(selectionKey) ?? "null");
    return typeof saved?.projectId === "string" ? saved : null;
  } catch {
    return null;
  }
}

export function saveSelection(selection: ComposerSelection | null) {
  try {
    if (selection) localStorage.setItem(selectionKey, JSON.stringify(selection));
    else localStorage.removeItem(selectionKey);
  } catch {
    // Storage can be disabled along with bb's local draft persistence.
  }
}

// Only the nested T3 renderer has bb's live picker state. The page and
// other plugins' new-thread editors have the same scope, but no marker.
export function usePopupSelection(selection: ComposerSelection | null, empty: boolean) {
  const popup = useContext(PopupComposer);
  useEffect(() => {
    if (popup && selection) saveSelection(empty ? null : selection);
  }, [popup, selection, empty]);
}
