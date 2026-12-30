import { useLayoutEffect, useRef } from "react";

/** What had the focus, or the menu's button when it was an item of a menu that is closing. */
function opener(): HTMLElement | null {
  const from = document.activeElement;
  const button = from?.closest("[role=menu]")?.getAttribute("aria-labelledby");
  return (button ? document.getElementById(button) : from) as HTMLElement | null;
}

/**
 * The `onCloseAutoFocus` of a dialog that has no trigger of its own to hand the focus back to:
 * closing it returns the focus to what opened it.
 */
export function useFocusReturn(open: boolean): (event?: Event) => void {
  const back = useRef<HTMLElement>(null);
  // A dialog takes the focus only after this effect.
  useLayoutEffect(() => {
    if (open) back.current = opener();
  }, [open]);
  return (event) => {
    event?.preventDefault();
    back.current?.focus();
  };
}
