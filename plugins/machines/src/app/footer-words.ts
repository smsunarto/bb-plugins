import { busiest, inWords } from "./format.ts";
import type { Store } from "./store.ts";

/* workaround:machines/footer-words */
/** bb's own control around the icon: the footer's button, or its line in the More menu. */
const CONTROL = '[data-footer-item] button, [role="menuitem"]';

/**
 * The footer icon's numbers in words. A DOM hack (see AGENTS.md): bb 0.52.1
 * takes a footer item's label once, at load, and hides its icon from screen
 * readers, so there is no other place for words that change.
 *
 * - bb's button gets an `aria-description`, read out after its label.
 * - bb's tooltip for that button gets a second line. The button names the open
 *   tooltip in its `aria-describedby`, which is the one thing observed.
 *
 * The icon lends its element while it is mounted, so nothing searches the page,
 * and the content script decorates what is lent. Should bb's markup change, the
 * icon and bb's plain label are what is left.
 */
export function createFooterWords(store: Store) {
  const lent = new Map<Element, (() => void) | null>();
  let running = false;

  function decorate(icon: Element): () => void {
    const control = icon.closest<HTMLElement>(CONTROL);
    if (!control) return () => {};
    const document = control.ownerDocument;
    const before = control.getAttribute("aria-description");
    const line = document.createElement("span");
    line.setAttribute("data-machines-words", "");
    line.style.cssText = "display:block;white-space:nowrap";

    const describe = (words: string | null) => {
      if (words === null) control.removeAttribute("aria-description");
      else control.setAttribute("aria-description", words);
    };
    const addLine = () => {
      const id = control.getAttribute("aria-describedby");
      const tooltip = id && line.textContent ? document.getElementById(id) : null;
      if (!tooltip) line.remove();
      else if (line.parentElement !== tooltip) tooltip.append(line);
    };
    const update = () => {
      const { machines, now } = store.getView();
      const machine = machines && busiest(machines);
      const words = machine && inWords(machine, now);
      if ((words ?? "") !== line.textContent) line.textContent = words ?? "";
      describe(words ?? before);
      addLine();
    };
    const observer = new MutationObserver(addLine);
    observer.observe(control, { attributeFilter: ["aria-describedby"] });
    const unsubscribe = store.subscribe(update);
    update();
    return () => {
      observer.disconnect();
      unsubscribe();
      line.remove();
      describe(before);
    };
  }

  return {
    /** The icon's element, for as long as it is mounted. */
    lend(icon: Element): () => void {
      lent.set(icon, running ? decorate(icon) : null);
      return () => {
        lent.get(icon)?.();
        lent.delete(icon);
      };
    },
    /** Run by the content script until `signal` aborts. */
    start(signal: AbortSignal) {
      if (signal.aborted) return;
      running = true;
      for (const icon of lent.keys()) lent.set(icon, decorate(icon));
      signal.addEventListener(
        "abort",
        () => {
          running = false;
          for (const [icon, undo] of lent) {
            undo?.();
            lent.set(icon, null);
          }
        },
        { once: true },
      );
    },
  };
}

export type FooterWords = ReturnType<typeof createFooterWords>;
