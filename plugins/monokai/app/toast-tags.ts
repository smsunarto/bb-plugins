import type { PluginContentScriptContext } from "@get-bb/plugin-sdk/app";

const TOAST = "[data-sonner-toast].bb-app-toast";
const TITLE = '[data-testid="app-toast-title"]';
const DESCRIBED = '[data-testid="app-toast-description"]';
const DISMISS = 'button[aria-label="Dismiss notification"]';
const MARK = "data-monokai-archive-toast";
const DESCRIPTION = "data-monokai-archive-description";
const ROW = "data-monokai-toast-row";
const INFO = 'svg[data-icon="Info"]';

/**
 * The toast's action buttons, without bb's own dismiss, "Show more" (right
 * after the title), and any button a caller put inside the title.
 */
function actions(toast: Element, title: Element): Element[] {
  return Array.from(toast.querySelectorAll("button")).filter(
    (button) =>
      !button.matches(DISMISS) && button !== title.nextElementSibling && !title.contains(button),
  );
}

/**
 * Tags bb's toasts for the theme's single-row layouts: archive confirmations
 * with Undo, and any toast that has one action and no description. bb stacks
 * the action under the title, and only the parts present tell the shapes
 * apart; the theme allows no `:has()`, so a rule alone cannot pick them.
 */
export function mountToastTags({ signal }: Pick<PluginContentScriptContext, "signal">) {
  const marked = new Set<Element>();

  function clear(toast: Element) {
    toast.removeAttribute(MARK);
    toast.removeAttribute(ROW);
    for (const description of toast.querySelectorAll(`[${DESCRIPTION}]`))
      description.removeAttribute(DESCRIPTION);
    marked.delete(toast);
  }

  function reconcile(toast: Element) {
    clear(toast);
    const title = toast.querySelector(TITLE);
    if (title === null) return;
    const buttons = actions(toast, title);
    const description = toast.querySelector(DESCRIBED);
    if (description === null && buttons.length === 1) {
      // bb's "i" marks a plain message; the other icons carry its tone.
      toast.setAttribute(ROW, toast.querySelector(INFO) === null ? "tone" : "plain");
      marked.add(toast);
    }
    const text = title.textContent?.trim();
    const undo = buttons.some((button) => button.textContent?.trim() === "Undo");
    if ((text !== "Thread archived" && text !== "Threads archived") || !undo) return;
    toast.setAttribute(MARK, "");
    description?.parentElement?.setAttribute(DESCRIPTION, "");
    marked.add(toast);
  }

  function inspect(node: Node) {
    // The mutation target already accounted for an enclosing toast. Text
    // cannot introduce a toast, and its parent may hold a whole stream.
    if (!(node instanceof Element)) return;
    if (node.matches(TOAST)) reconcile(node);
    else if (node.firstElementChild) {
      for (const child of node.querySelectorAll(TOAST)) reconcile(child);
    }
  }

  // One initial document scan. Subsequent work stays inside changed subtrees.
  for (const toast of document.querySelectorAll(TOAST)) reconcile(toast);
  const observer = new MutationObserver((records) => {
    for (const toast of marked) if (!toast.isConnected) clear(toast);
    for (const record of records) {
      const element =
        record.target instanceof Element ? record.target : record.target.parentElement;
      const toast = element?.closest(TOAST);
      if (toast) reconcile(toast);
      else for (const node of record.addedNodes) inspect(node);
    }
  });
  observer.observe(document.body, { childList: true, subtree: true });
  const dispose = () => {
    observer.disconnect();
    for (const toast of marked) clear(toast);
    signal.removeEventListener("abort", dispose);
  };
  if (signal.aborted) dispose();
  else signal.addEventListener("abort", dispose, { once: true });
  return dispose;
}
