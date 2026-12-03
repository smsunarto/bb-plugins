/**
 * Whether a phone-wide review page is drawing the Changes list. bb mounts the nav panel's sidebar
 * and its page as separate slots, and on a phone both would draw the same list: the page as its
 * own content and the sidebar in the drawer. The page publishes its list here; the sidebar steps
 * aside while it is mounted. Counted per mount, so a list that remounts never clears another's.
 */
import { useLayoutEffect, useSyncExternalStore } from "react";

let mounted = 0;
const listeners = new Set<() => void>();

function emit(): void {
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

const snapshot = () => mounted > 0;
const serverSnapshot = () => false;

/** Marks the page's phone list as drawn while the calling component is mounted. */
export function usePublishPhoneList(): void {
  // A layout effect, so the sidebar drops its copy before the frame paints.
  useLayoutEffect(() => {
    mounted += 1;
    emit();
    return () => {
      mounted -= 1;
      emit();
    };
  }, []);
}

/** True while a review page draws the Changes list itself. */
export function usePagePhoneList(): boolean {
  return useSyncExternalStore(subscribe, snapshot, serverSnapshot);
}
