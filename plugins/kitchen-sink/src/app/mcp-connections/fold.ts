/**
 * DOM hack: keeps the MCP connections section of bb's thread context card closed
 * until someone opens it.
 *
 * bb already folds the section by its heading, but starts it open, remembers an
 * opened one for every thread, and draws no chevron. This script presses bb's
 * own heading button when the section arrives open, so bb keeps owning the state
 * and `aria-expanded`, and marks that heading for the style below. Without a
 * match nothing is marked and the section stays as bb drew it.
 *
 * Depends on bb's `[data-thread-context-card]`, on the `data-bb-plugin` of the
 * plugin that draws the section, and on its heading being
 * `div > div > h3 > button[aria-expanded]`.
 */
import type { PluginContentScriptContext } from "@get-bb/plugin-sdk/app";

const CARD = "[data-thread-context-card]";
const TOGGLE = '[data-bb-plugin="bb--mcp-gateway"] div > h3 > button[aria-expanded]';
const PART = "data-ks-mcp-fold";

// bb's own disclosure chevron, as a mask so it takes the text color.
const CHEVRON = `url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 16 16' fill='none' stroke='black' stroke-width='1.5' stroke-linecap='round' stroke-linejoin='round'%3E%3Cpath d='M6 4l4 4-4 4'/%3E%3C/svg%3E")`;

/*
 * The heading fills its line, so all of it opens and closes the section. bb's
 * margin under the line is for the open list. On touch, a 44px target surrounds
 * bb's shorter heading.
 */
const CSS = `
[${PART}="fill"], [${PART}="toggle"] { flex: 1 1 0%; }
[${PART}="toggle"] { position: relative; text-align: start; }
[${PART}="toggle"]::after {
  content: "";
  flex: none;
  width: 0.75rem;
  height: 0.75rem;
  margin-inline-start: 0.25rem;
  background: var(--subtle-foreground);
  mask: ${CHEVRON} center / contain no-repeat;
  transition: transform 150ms, background-color 150ms;
}
[${PART}="toggle"][aria-expanded="true"]::after { transform: rotate(90deg); }
[${PART}="line"]:has([aria-expanded="false"]) { margin-bottom: 0; }
@media (hover: hover) {
  [${PART}="toggle"]:hover::after { background: var(--foreground); }
}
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

interface FollowedCard {
  close(): void;
  stop(): void;
}

/** Follows one card until it leaves the page. */
function followCard(card: HTMLElement): FollowedCard {
  let toggle: HTMLElement | null = null;
  let { hidden } = card;

  function close() {
    if (toggle?.getAttribute("aria-expanded") === "true") toggle.click();
  }

  /** The button, the heading and group it fills, and the line that holds them. */
  function mark(on: boolean) {
    let part = toggle;
    for (const name of ["toggle", "fill", "fill", "line"]) {
      if (on) part?.setAttribute(PART, name);
      else part?.removeAttribute(PART);
      part = part?.parentElement ?? null;
    }
  }

  function pass() {
    const found = card.querySelector<HTMLElement>(TOGGLE);
    if (found !== toggle) {
      mark(false);
      toggle = found;
      mark(true);
      // Observers run before the browser paints, and React applies a click at once.
      close();
    }
    // Unpinning hides the card without unmounting it; it must come back closed. bb
    // shares the open state, so a card that stays hidden must leave it to the others.
    if (card.hidden !== hidden) {
      hidden = card.hidden;
      close();
    }
  }

  const changes = new MutationObserver(pass);
  changes.observe(card, { attributeFilter: ["hidden"], childList: true, subtree: true });
  pass();
  return {
    close,
    stop() {
      changes.disconnect();
      mark(false);
    },
  };
}

export function mountMcpConnectionsFold({
  signal,
}: Pick<PluginContentScriptContext, "signal">): () => void {
  if (signal.aborted) return () => {};
  const style = document.createElement("style");
  style.setAttribute("data-ks-mcp-fold-style", "");
  style.textContent = CSS;
  document.head.append(style);

  const cards = new Map<HTMLElement, FollowedCard>();
  const follow = (card: HTMLElement) => {
    if (!cards.has(card)) cards.set(card, followCard(card));
  };
  // One initial document scan. After it, only added subtrees are searched.
  for (const card of document.querySelectorAll<HTMLElement>(CARD)) follow(card);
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
  arrivals.observe(document.body, { childList: true, subtree: true });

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
