/**
 * DOM hack: keeps the MCP connections section of bb's thread context card closed
 * until someone opens it.
 *
 * bb already folds the section by its heading, but remembers an opened one for
 * every thread and draws neither a chevron nor what is wrong inside. This script
 * presses bb's own heading button when the section arrives open, so bb keeps
 * owning the state and `aria-expanded`, and marks that heading for the style
 * below. Without a match nothing is marked and the section stays as bb drew it.
 *
 * Depends on bb's `[data-thread-context-card]`, on the `data-bb-plugin` of the
 * plugin that draws the section, and on its heading being
 * `div > div > h3 > button[aria-expanded]`.
 */
import type { PluginContentScriptContext } from "@get-bb/plugin-sdk/app";

export const GATEWAY_PLUGIN_ID = "bb--mcp-gateway";
/** Carried by the element in the card that says what the closed heading should warn about. */
export const NOTICE_ATTRIBUTE = "data-ks-mcp-notice";
/** Fired on that element when the section closes: its switches may have changed. */
export const CLOSED_EVENT = "ks-mcp-closed";

const CARD = "[data-thread-context-card]";
const TOGGLE = `[data-bb-plugin="${GATEWAY_PLUGIN_ID}"] div > h3 > button[aria-expanded]`;
const PART = "data-ks-mcp-fold";
const STYLE = "data-ks-mcp-fold-style";

// bb's own disclosure chevron, as a mask so it takes the text color.
const CHEVRON = `url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 16 16' fill='none' stroke='black' stroke-width='1.5' stroke-linecap='round' stroke-linejoin='round'%3E%3Cpath d='M6 4l4 4-4 4'/%3E%3C/svg%3E")`;

/*
 * The heading fills its line, so all of it opens and closes the section. The
 * notice takes only the room left over, so a long one never shortens the label.
 * On touch, a 44px target surrounds bb's shorter heading.
 */
const CSS = `
[${PART}="fill"] { flex: 1 1 0%; }
[${PART}="toggle"] { position: relative; flex: 1 1 0%; text-align: start; }
[${PART}="toggle"]::after {
  content: "";
  order: 1;
  flex: none;
  width: 0.75rem;
  height: 0.75rem;
  margin-inline-start: 0.25rem;
  background: var(--subtle-foreground);
  mask: ${CHEVRON} center / contain no-repeat;
  transition: transform 150ms;
}
[${PART}="toggle"][aria-expanded="true"]::after { transform: rotate(90deg); }
[${PART}="notice"] {
  order: 2;
  flex: 1 1 0%;
  min-width: 0;
  padding-inline-start: 0.5rem;
  overflow: hidden;
  color: var(--warning-text);
  font-weight: 400;
  text-align: end;
  text-overflow: ellipsis;
  white-space: nowrap;
}
[aria-expanded="true"] > [${PART}="notice"] { display: none; }
@media (pointer: coarse) {
  [${PART}="toggle"]::before {
    content: "";
    position: absolute;
    inset-inline: 0;
    inset-block: calc((100% - 44px) / 2);
  }
}
@media (prefers-reduced-motion: reduce) {
  [${PART}="toggle"]::after { transition: none; }
}
`;

const isOpen = (toggle: Element) => toggle.getAttribute("aria-expanded") === "true";

interface FollowedCard {
  close(): void;
  stop(): void;
}

/** Follows one card until it leaves the page. */
function followCard(card: HTMLElement): FollowedCard {
  let toggle: HTMLElement | null = null;
  let open = false;

  function close() {
    if (toggle !== null && isOpen(toggle)) toggle.click();
  }

  function unmark() {
    if (toggle === null) return;
    toggle.querySelector(`[${PART}="notice"]`)?.remove();
    for (const part of [toggle, toggle.parentElement, toggle.parentElement?.parentElement])
      part?.removeAttribute(PART);
  }

  function writeNotice(source: Element | null) {
    if (toggle === null) return;
    const text = source?.getAttribute(NOTICE_ATTRIBUTE) ?? "";
    let notice = toggle.querySelector<HTMLElement>(`[${PART}="notice"]`);
    if (text === "") return notice?.remove();
    if (notice === null) {
      notice = card.ownerDocument.createElement("span");
      notice.setAttribute(PART, "notice");
      toggle.append(notice);
    }
    const title = source?.getAttribute("title") ?? "";
    if (notice.textContent !== text) notice.textContent = text;
    if (notice.title !== title) notice.title = title;
  }

  function pass() {
    const found = card.querySelector<HTMLElement>(TOGGLE);
    if (found !== toggle) {
      unmark();
      toggle = found;
      open = false;
      if (toggle !== null) {
        toggle.setAttribute(PART, "toggle");
        toggle.parentElement?.setAttribute(PART, "fill");
        toggle.parentElement?.parentElement?.setAttribute(PART, "fill");
        // Observers run before the browser paints, and React applies a click at once.
        close();
      }
    }
    // Unpinning hides the card without unmounting it; it must come back closed.
    if (card.hidden) close();
    const source = card.querySelector(`[${NOTICE_ATTRIBUTE}]`);
    writeNotice(source);
    const wasOpen = open;
    open = toggle !== null && isOpen(toggle);
    if (wasOpen && !open) source?.dispatchEvent(new Event(CLOSED_EVENT));
  }

  const changes = new MutationObserver(pass);
  changes.observe(card, {
    attributeFilter: ["aria-expanded", "hidden", "title", NOTICE_ATTRIBUTE],
    childList: true,
    subtree: true,
  });
  pass();
  return {
    close,
    stop() {
      changes.disconnect();
      unmark();
    },
  };
}

export function mountMcpConnectionsFold({
  signal,
  document: doc = document,
}: Pick<PluginContentScriptContext, "signal"> & { document?: Document }): () => void {
  if (signal.aborted) return () => {};
  const style = doc.createElement("style");
  style.setAttribute(STYLE, "");
  style.textContent = CSS;
  doc.head.append(style);

  const cards = new Map<HTMLElement, FollowedCard>();
  const follow = (card: HTMLElement) => {
    if (!cards.has(card)) cards.set(card, followCard(card));
  };
  // One initial document scan. After it, only added subtrees are searched.
  for (const card of doc.querySelectorAll<HTMLElement>(CARD)) follow(card);
  const arrivals = new MutationObserver((records) => {
    for (const { addedNodes } of records)
      for (const node of addedNodes) {
        if (!(node instanceof HTMLElement)) continue;
        if (node.matches(CARD)) follow(node);
        else if (node.firstElementChild)
          for (const card of node.querySelectorAll<HTMLElement>(CARD)) follow(card);
      }
    for (const [card, followed] of cards)
      if (!card.isConnected) {
        followed.stop();
        cards.delete(card);
      }
  });
  arrivals.observe(doc.body, { childList: true, subtree: true });

  // Best effort (a reload can drop the save): the next load may draw what bb saved before this runs.
  const onLeave = () => {
    for (const followed of cards.values()) followed.close();
  };
  window.addEventListener("pagehide", onLeave);

  const dispose = () => {
    window.removeEventListener("pagehide", onLeave);
    signal.removeEventListener("abort", dispose);
    arrivals.disconnect();
    for (const followed of cards.values()) followed.stop();
    cards.clear();
    style.remove();
  };
  signal.addEventListener("abort", dispose, { once: true });
  return dispose;
}
