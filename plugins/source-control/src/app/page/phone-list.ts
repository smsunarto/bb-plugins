/**
 * Whether a phone-wide review page is drawing the Changes list. bb mounts the nav panel's sidebar
 * and its page as separate slots, and on a phone both would draw the same list: the page as its
 * own content and the sidebar in the drawer. The page publishes its list here; the sidebar steps
 * aside while it is mounted. Counted per mount, so a list that remounts never clears another's.
 */
import { useMediaQuery } from "@bb-plugins/ui/hooks/use-media-query";
import { useLayoutEffect, useMemo, useSyncExternalStore } from "react";
import { parseReviewPath } from "../../core/review.ts";
import { PHONE } from "./hooks.ts";

/** The viewport the page can only fill below PHONE: the page is never wider than the window. */
const PHONE_VIEWPORT = `(max-width: ${PHONE - 1}px)`;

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

/**
 * True while the viewport is narrower than PHONE. It changes in the resize's first render, before
 * the page's ResizeObserver width, so the page and the sidebar can switch to the phone list then.
 */
export function usePhoneViewport(): boolean {
  return useMediaQuery(PHONE_VIEWPORT);
}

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

/**
 * True while a review page draws the Changes list itself, or will on its next render. The page
 * learns its width from a ResizeObserver, a render after the window's media queries change, so
 * from the published mount alone the sidebar would show its list for those frames. With no Change
 * picked and a viewport narrower than PHONE, the page can only be the list: answer from that in
 * the same render as the media query.
 */
export function usePagePhoneList(subPath: string): boolean {
  const published = useSyncExternalStore(subscribe, snapshot, serverSnapshot);
  const narrow = usePhoneViewport();
  const picked = useMemo(() => parseReviewPath(subPath).key !== null, [subPath]);
  return published || (narrow && !picked);
}
