import type { PluginContentScriptContext } from "@get-bb/plugin-sdk/app";

const TOAST = "[data-sonner-toast].bb-app-toast";
const TITLE = '[data-testid="app-toast-title"]';
const DESCRIBED = '[data-testid="app-toast-description"]';
const DISMISS = 'button[aria-label="Dismiss notification"]';
const ARCHIVE = "data-monokai-archive-toast";
const DESCRIPTION = "data-monokai-archive-description";
const ROW = "data-monokai-toast-row";
const PART = "data-monokai-toast-part";

/** The one attribute each tagged element carries: its name and value. */
type Tags = Map<Element, readonly [name: string, value: string]>;

/** What the theme needs to know about a toast; empty for bb's stacked layout. */
function tagsFor(toast: Element): Tags {
  const title = toast.querySelector(TITLE);
  if (title === null) return new Map();
  const dismiss = toast.querySelector(DISMISS);
  const more = title.nextElementSibling; // bb's "Show more", once the title is cut
  const actions = Array.from(toast.querySelectorAll("button")).filter(
    (button) => button !== dismiss && button !== more && !title.contains(button),
  );
  const description = toast.querySelector(DESCRIBED);
  const undo = actions.some((button) => button.textContent?.trim() === "Undo");
  if (undo && /^\s*Threads? archived\s*$/.test(title.textContent ?? "")) {
    const tags: Tags = new Map([[toast, [ARCHIVE, ""]]]);
    if (description?.parentElement) tags.set(description.parentElement, [DESCRIPTION, ""]);
    return tags;
  }
  const icon = toast.querySelector("[data-icon]");
  const [action] = actions;
  if (icon === null || action === undefined || actions.length > 1 || description) return new Map();
  return rowTags(toast, icon, title, action, { more, dismiss });
}

/**
 * The parts of a single row. bb nests the title and the action in wrappers
 * that stack them; those are `flat`, which makes both items of the row itself.
 */
function rowTags(
  toast: Element,
  icon: Element,
  title: Element,
  action: Element,
  others: Record<"more" | "dismiss", Element | null>,
): Tags {
  // bb's "i" marks a plain message; the other icons carry its tone.
  const kind = icon.getAttribute("data-icon") === "Info" ? "plain" : "tone";
  const tags: Tags = new Map([[toast, [ROW, kind]]]);
  // The row is the closest element around the leading icon, title and action.
  let row = title;
  while (!row.contains(icon) || !row.contains(action)) row = row.parentElement!;
  for (const part of [title, action])
    for (let wrap = part.parentElement!; wrap !== row; wrap = wrap.parentElement!)
      tags.set(wrap, [PART, "flat"]);
  const lead = Array.from(row.children).find((child) => child.contains(icon));
  for (const [part, element] of Object.entries({ row, icon: lead, title, action, ...others }))
    if (element) tags.set(element, [PART, part]);
  return tags;
}

/**
 * Tags bb's toasts for the theme's single-row layouts. bb stacks the action
 * under the title, and only the parts present tell the shapes apart; the theme
 * allows no `:has()`, so a rule alone cannot pick them.
 */
export function mountToastTags({ signal }: Pick<PluginContentScriptContext, "signal">) {
  const shown = new Map<Element, { tags: Tags; updates: MutationObserver }>();

  /** Writes only what differs, so an unchanged toast is not restyled. */
  function write(toast: Element, next: Tags) {
    const entry = shown.get(toast);
    if (entry === undefined) return;
    for (const [element, [name]] of entry.tags)
      if (next.get(element)?.[0] !== name) element.removeAttribute(name);
    for (const [element, [name, value]] of next)
      if (element.getAttribute(name) !== value) element.setAttribute(name, value);
    entry.tags = next;
  }

  function watch(toast: Element) {
    if (shown.has(toast)) return;
    const updates = new MutationObserver(() => write(toast, tagsFor(toast)));
    shown.set(toast, { tags: new Map(), updates });
    write(toast, tagsFor(toast));
    // React updates a toast in place: a new text or icon may add no node.
    const attributeFilter = ["data-icon"];
    updates.observe(toast, {
      attributeFilter,
      characterData: true,
      childList: true,
      subtree: true,
    });
  }

  function unwatch(toast: Element) {
    shown.get(toast)?.updates.disconnect();
    write(toast, new Map());
    shown.delete(toast);
  }

  // One initial document scan. After it, only added subtrees are searched.
  for (const toast of document.querySelectorAll(TOAST)) watch(toast);
  const arrivals = new MutationObserver((records) => {
    for (const { addedNodes } of records)
      for (const node of addedNodes) {
        if (!(node instanceof Element)) continue;
        if (node.matches(TOAST)) watch(node);
        else if (node.firstElementChild)
          for (const toast of node.querySelectorAll(TOAST)) watch(toast);
      }
    for (const toast of shown.keys()) if (!toast.isConnected) unwatch(toast);
  });
  arrivals.observe(document.body, { childList: true, subtree: true });
  const dispose = () => {
    arrivals.disconnect();
    for (const toast of shown.keys()) unwatch(toast);
    signal.removeEventListener("abort", dispose);
  };
  if (signal.aborted) dispose();
  else signal.addEventListener("abort", dispose, { once: true });
  return dispose;
}
