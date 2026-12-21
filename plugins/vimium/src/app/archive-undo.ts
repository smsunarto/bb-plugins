// bb exposes archive restoration and navigation only through these toast
// controls. Keep core responsible for restoring the thread and children.
const TOAST_SELECTOR = "[data-sonner-toast].bb-app-toast";
// bb's AppToastContent marks its title and description; Undo is the toast's
// cancel action, laid out apart from both (bb 0.51).
const TITLE_SELECTOR = '[data-testid="app-toast-title"]';
const OPEN_SELECTOR = '[data-testid="app-toast-description"] button[title]';
// bb titles it "Thread archived" since bb#5103 and "Thread Archived" before.
const ARCHIVED_TITLE = "thread archived";

function archiveControls(toast: Element) {
  const title = toast.querySelector(TITLE_SELECTOR)?.textContent?.trim().toLowerCase();
  if (title !== ARCHIVED_TITLE) return null;
  const open = toast.querySelector<HTMLButtonElement>(OPEN_SELECTOR);
  const undo = [...toast.querySelectorAll("button")].find(
    (button) => button !== open && button.textContent?.trim() === "Undo",
  );
  return open && undo && !undo.disabled ? { open, undo } : null;
}

export function mountArchiveUndo() {
  const consumed = new WeakSet<Element>();

  function onClick(event: MouseEvent): void {
    const button = event.target instanceof Element ? event.target.closest("button") : null;
    const toast = button?.closest(TOAST_SELECTOR);
    if (!toast || consumed.has(toast) || event.defaultPrevented) return;
    const controls = archiveControls(toast);
    if (!controls || button !== controls.undo) return;
    consumed.add(toast);
    // Bubble after React has run Undo. The same toast's title button owns the
    // exact thread route, including its project, and stays mounted during exit.
    controls.open.click();
  }

  document.addEventListener("click", onClick);
  return {
    // True consumes the key. Only the uncancelled click listener opens a thread.
    undoLatest(): boolean {
      // Sonner renders newest first. Ignore notifications already leaving.
      for (const toast of document.querySelectorAll(TOAST_SELECTOR)) {
        if (consumed.has(toast) || toast.getAttribute("data-removed") === "true") continue;
        const controls = archiveControls(toast);
        if (!controls) continue;
        controls.undo.click();
        return true;
      }
      return false;
    },
    dispose(): void {
      document.removeEventListener("click", onClick);
    },
  };
}
