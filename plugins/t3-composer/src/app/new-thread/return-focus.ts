const TOASTS = "[data-t3-dispatch-toast-stack]";

function isEditable(element: HTMLElement) {
  return element.matches('input, textarea, [contenteditable="true"]');
}

/**
 * Finds where focus goes back to when the popup closes. A mouse press focuses the button that
 * opens the popup, so a half-written message is one step behind it.
 */
export function trackReturnFocus() {
  let target: EventTarget | null = null;
  let from: HTMLElement | null = null;
  function moved(event: FocusEvent) {
    target = event.target;
    from = event.relatedTarget instanceof HTMLElement ? event.relatedTarget : null;
  }
  window.addEventListener("focusin", moved);
  return {
    find(opener: Element | null): HTMLElement | null {
      if (!(opener instanceof HTMLElement)) return null;
      if (opener !== target || !from?.isConnected) return opener;
      // A toast leaves with its button. A keyboard user walked to any other button on purpose.
      const back =
        opener.closest(TOASTS) || (isEditable(from) && !opener.matches(":focus-visible"));
      return back ? from : opener;
    },
    stop: () => window.removeEventListener("focusin", moved),
  };
}

/** Keeps a send key that is still held down from repeating into whatever focus goes back to. */
export function ignoreHeldKey() {
  function repeated(event: KeyboardEvent) {
    if (!event.repeat) return stop();
    event.preventDefault();
    event.stopImmediatePropagation();
  }
  // Letting go of Shift first leaves Enter repeating.
  function released(event: KeyboardEvent) {
    if (event.key === "Enter") stop();
  }
  function stop() {
    window.removeEventListener("keydown", repeated, true);
    window.removeEventListener("keyup", released, true);
  }
  window.addEventListener("keydown", repeated, true);
  window.addEventListener("keyup", released, true);
}
