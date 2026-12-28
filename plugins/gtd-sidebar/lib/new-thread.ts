import type { ExperimentalSidebarNavigationShortcut as Shortcut } from "@get-bb/plugin-sdk/app";
import { useSyncExternalStore } from "react";

// The SDK has no cross-plugin command invocation. Only a mounted overlay
// cancels this event, so the normal action survives disable and reload.
export function requestNewThread(
  projectId: string | null,
  fallback: () => void,
  opener?: HTMLElement | null,
) {
  if (
    typeof window === "undefined" ||
    window.dispatchEvent(
      new CustomEvent("t3-composer:new-thread", {
        cancelable: true,
        detail: { projectId, opener },
      }),
    )
  )
    fallback();
}

const SHORTCUT_EVENT = "t3-composer:new-thread-shortcut";
const SHORTCUT_CHANGED_EVENT = "t3-composer:new-thread-shortcut-changed";

/** The popup's shortcut, null when it has none, undefined when no popup is mounted. */
function readPopupShortcut(): Shortcut | null | undefined {
  const detail: { shortcut?: Shortcut | null } = {};
  window.dispatchEvent(new CustomEvent(SHORTCUT_EVENT, { detail }));
  return detail.shortcut;
}

function subscribeToPopupShortcut(onChange: () => void) {
  window.addEventListener(SHORTCUT_CHANGED_EVENT, onChange);
  return () => window.removeEventListener(SHORTCUT_CHANGED_EVENT, onChange);
}

/**
 * The shortcut for what requestNewThread opens: the popup's while it is
 * mounted, else `pageShortcut`, bb's own. The SDK only reads a plugin its own
 * commands' shortcuts, so t3-composer's overlay answers for the popup
 * (its src/new-thread/shortcut.ts).
 */
export function useNewThreadShortcut(pageShortcut: Shortcut | null): Shortcut | null {
  const popup = useSyncExternalStore(subscribeToPopupShortcut, readPopupShortcut);
  return popup === undefined ? pageShortcut : popup;
}
