import {
  createContext,
  useContext,
  useEffect,
  useRef,
  useState,
  useCallback,
  type SyntheticEvent,
} from "react";
import type { ComposerSelection } from "@get-bb/plugin-sdk/app";

export const draftKey = "t3-composer:new-thread";
const selectionKey = draftKey + ":selection";
export const PopupComposer = createContext<((selection: ComposerSelection) => void) | null>(null);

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

// bb mirrors the draft between tabs, but its picker defaults are local.
// Follow the same draft's destination without echoing remote or initial seeds.
export function useDraftDestination() {
  const [seed, setSeed] = useState(readSelection);
  const picking = useRef(false);
  useEffect(() => {
    function sync(event: StorageEvent) {
      if (event.key !== selectionKey) return;
      picking.current = false;
      setSeed(readSelection());
    }
    window.addEventListener("storage", sync);
    return () => window.removeEventListener("storage", sync);
  }, []);
  // Picker menus portal outside the dialog but their React events still
  // bubble through it. Typing in the prompt is not a picker interaction.
  function allowPick(event: SyntheticEvent) {
    picking.current =
      event.target instanceof Element && !event.target.closest('[contenteditable="true"],textarea');
  }
  const localPick = useCallback((selection: ComposerSelection) => {
    if (!picking.current) return;
    picking.current = false;
    saveSelection(selection);
  }, []);
  return {
    seed,
    localPick,
    pickerEvents: { onClickCapture: allowPick, onKeyDownCapture: allowPick },
  };
}

// The SDK publishes a stable selection until a picker changes. Draft updates
// (including an idle tab receiving text) must never persist its local defaults.
export function usePopupSelection(selection: ComposerSelection | null) {
  const localPick = useContext(PopupComposer);
  useEffect(() => {
    if (selection) localPick?.(selection);
  }, [localPick, selection]);
}
