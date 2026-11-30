import { useEffect, useRef } from "react";
import { isReadOnlyRefusal } from "../shared/block.ts";

/**
 * Focus for a refusal notice. A refusal disables the control that sent it, which would drop
 * focus to `<body>`, so a new refusal moves focus to the notice. When the notice goes while it
 * still holds focus, focus moves to `returnTo()`.
 */
export function useRefusalFocus<T extends HTMLElement>(
  refused: boolean,
  {
    scroll,
    returnTo,
  }: { scroll: ScrollLogicalPosition; returnTo?: () => { focus(): void } | null | undefined },
) {
  const notice = useRef<T>(null);
  const was = useRef(refused);
  // Set while the notice holds focus. A removed node fires no blur, so it stays set then.
  const focused = useRef(false);
  useEffect(() => {
    const before = was.current;
    was.current = refused;
    if (refused && !before) {
      notice.current?.scrollIntoView?.({ block: scroll });
      notice.current?.focus({ preventScroll: true });
    } else if (!refused && before && focused.current) {
      focused.current = false;
      const lost = document.activeElement === null || document.activeElement === document.body;
      if (lost) returnTo?.()?.focus();
    }
    // Acts only when `refused` changes, so a new `returnTo` each render reruns it harmlessly.
  }, [refused, scroll, returnTo]);
  return {
    ref: notice,
    tabIndex: -1,
    onFocus: () => {
      focused.current = true;
    },
    onBlur: () => {
      focused.current = false;
    },
  };
}

/**
 * A catalog change's read-only refusal, shown until a listing fetched after it reports no
 * read-only block. A refusal arrives while the listing is still stale, so the listing in hand
 * when it arrives never clears it. `receivedAt` gives when the listing arrived; it is read only
 * while a refusal is shown, since reading a query's `dataUpdatedAt` re-renders on every refetch.
 * Returns whether the refusal is still shown.
 */
export function useClearedRefusal(
  change: { error: unknown; submittedAt: number; reset: () => void },
  { readOnly, receivedAt }: { readOnly: boolean; receivedAt: () => number },
): boolean {
  const refused = isReadOnlyRefusal(change.error);
  const cleared = refused && !readOnly && receivedAt() > change.submittedAt;
  const { reset } = change;
  useEffect(() => {
    if (cleared) reset();
  }, [cleared, reset]);
  return refused && !cleared;
}
