import { useCallback, useLayoutEffect, useRef } from "react";

/**
 * Keeps a block's place in the chat while the block itself is full screen: out of the page's flow,
 * it would leave a gap that closes, and the reader's scroll position with it. `place` goes on an
 * element around the block. Call `hold` just before the block opens; closing lets go.
 */
export function useHeldPlace(full: boolean) {
  const place = useRef<HTMLDivElement>(null);
  const hold = useCallback(() => {
    const element = place.current;
    if (element) element.style.minHeight = `${element.getBoundingClientRect().height}px`;
  }, []);
  useLayoutEffect(() => {
    if (!full) place.current?.style.removeProperty("min-height");
  }, [full]);
  return { place, hold };
}
