/**
 * DOM hack: floating "Ask in side chat" pill when the user selects text inside
 * an assistant message (`[data-message-column="assistant"]`).
 *
 * bb's native `app.slots.messageAction` (`experimental_selectionItem`) already
 * adds "Ask in side chat" to bb's built-in selection menu. This lightweight
 * content script provides an immediate fallback when the user selects assistant
 * text without bb's native selection menu showing (e.g. keyboard selection or
 * surfaces where the native menu does not open), and automatically yields when
 * a native "Ask in side chat" button is already visible so buttons never duplicate.
 *
 * Cost: zero MutationObservers (never fires on streaming timeline text),
 * one rAF-batched geometry read only while a non-collapsed selection lives inside
 * `[data-message-column="assistant"]`. Cleans up all listeners, the button, and
 * its `<style>` tag on `signal` abort or disposer call.
 */
import { hasSideChatOpener, openSideChatForThread, subscribeSideChatOpener } from "./target.ts";

const ASSISTANT_SELECTOR = '[data-message-column="assistant"]';
const BUTTON_ATTR = "data-ks-side-chat-selection";
const STYLE_ATTR = "data-ks-side-chat-selection-style";
const SVG_NS = "http://www.w3.org/2000/svg";
const MAX_QUOTED_CHARS = 4000;
const VIEWPORT_PADDING = 10;

const STYLE_CSS = `
button[${BUTTON_ATTR}] {
  position: fixed;
  top: 0;
  left: 0;
  z-index: 60;
  display: inline-flex;
  align-items: center;
  gap: 0.375rem;
  min-height: 2rem;
  padding: 0.25rem 0.625rem;
  border-radius: 0.5rem;
  border: 1px solid var(--border);
  background: var(--popover);
  color: var(--popover-foreground);
  font-size: 0.75rem;
  font-weight: 500;
  line-height: 1;
  white-space: nowrap;
  cursor: pointer;
  box-shadow: var(--shadow-md, 0 4px 12px var(--shadow-color, currentColor));
}
button[${BUTTON_ATTR}][hidden] {
  display: none;
}
button[${BUTTON_ATTR}]:hover {
  background: var(--accent);
  color: var(--accent-foreground);
}
@media (pointer: coarse) {
  button[${BUTTON_ATTR}] {
    min-height: 2.75rem;
    min-width: 2.75rem;
    padding-inline: 0.875rem;
  }
}
`;

function createChatIcon(doc: Document): SVGElement {
  const svg = doc.createElementNS(SVG_NS, "svg");
  svg.setAttribute("aria-hidden", "true");
  svg.setAttribute("width", "13");
  svg.setAttribute("height", "13");
  svg.setAttribute("viewBox", "0 0 16 16");
  svg.setAttribute("fill", "none");
  const path = doc.createElementNS(SVG_NS, "path");
  path.setAttribute(
    "d",
    "M3 3.5H13C13.55 3.5 14 3.95 14 4.5V10.5C14 11.05 13.55 11.5 13 11.5H6.2L3.5 13.5V11.5H3C2.45 11.5 2 11.05 2 10.5V4.5C2 3.95 2.45 3.5 3 3.5Z",
  );
  path.setAttribute("stroke", "currentColor");
  path.setAttribute("stroke-width", "1.4");
  path.setAttribute("stroke-linejoin", "round");
  svg.append(path);
  return svg;
}

function elementForNode(node: Node | null): Element | null {
  if (!node) return null;
  if (node.nodeType === 1) return node as Element;
  return node.parentElement;
}

function findAssistantContainer(selection: Selection): Element | null {
  const anchorEl = elementForNode(selection.anchorNode);
  const focusEl = elementForNode(selection.focusNode);
  if (!anchorEl || !focusEl) return null;
  if (anchorEl.closest('[data-testid="side-chats-tab"]')) return null;
  if (anchorEl.closest("[data-bb-plugin]")) return null;
  const anchorMessage = anchorEl.closest(ASSISTANT_SELECTOR);
  if (!anchorMessage) return null;
  const focusMessage = focusEl.closest(ASSISTANT_SELECTOR);
  return focusMessage === anchorMessage ? anchorMessage : null;
}

function nativeSelectionActionVisible(doc: Document, ownButton: HTMLButtonElement): boolean {
  const buttons = doc.querySelectorAll('button[aria-label="Ask in side chat"], button');
  for (const candidate of buttons) {
    if (candidate === ownButton) continue;
    const text = candidate.textContent?.trim();
    if (text !== "Ask in side chat") continue;
    if ((candidate as HTMLElement).hidden) continue;
    return true;
  }
  return false;
}

export interface AssistantSelectionMountOptions {
  /** Override opener availability check (used by tests). */
  isAvailable?: () => boolean;
  /** Override opener callback (used by tests). */
  onAsk?: (quotedText: string) => boolean;
}

/**
 * Mount the assistant-selection "Ask in side chat" helper until `signal` aborts
 * or the returned disposer runs.
 */
export function mountAssistantSelectionAsk(
  doc: Document,
  signal: AbortSignal,
  options?: AssistantSelectionMountOptions,
): () => void {
  const view = doc.defaultView;
  if (!view || signal.aborted) return () => {};

  const scope = new view.AbortController();
  const isAvailable = options?.isAvailable ?? (() => hasSideChatOpener());
  const onAsk =
    options?.onAsk ??
    ((quotedText: string) => openSideChatForThread({ kind: "compose", quotedText }));

  // Remove any stale copies before mounting (idempotent across hot reloads).
  for (const stale of doc.querySelectorAll(`button[${BUTTON_ATTR}], style[${STYLE_ATTR}]`)) {
    stale.remove();
  }

  const style = doc.createElement("style");
  style.setAttribute(STYLE_ATTR, "");
  style.textContent = STYLE_CSS;
  doc.head.append(style);

  const button = doc.createElement("button");
  button.type = "button";
  button.setAttribute(BUTTON_ATTR, "");
  button.setAttribute("aria-label", "Ask in side chat");
  button.hidden = true;
  button.append(createChatIcon(doc));
  const label = doc.createElement("span");
  label.textContent = "Ask in side chat";
  button.append(label);
  doc.body.append(button);

  let currentQuote = "";
  let rafId: number | null = null;

  const hide = () => {
    currentQuote = "";
    button.hidden = true;
  };

  const evaluate = () => {
    rafId = null;
    if (scope.signal.aborted) return;
    if (!isAvailable()) {
      hide();
      return;
    }
    const selection = view.getSelection();
    if (!selection || selection.isCollapsed || selection.rangeCount === 0) {
      hide();
      return;
    }
    const text = selection.toString().trim();
    if (text.length < 2) {
      hide();
      return;
    }
    const container = findAssistantContainer(selection);
    if (!container) {
      hide();
      return;
    }
    if (nativeSelectionActionVisible(doc, button)) {
      hide();
      return;
    }

    const range = selection.getRangeAt(0);
    const rect = range.getBoundingClientRect();
    if (rect.width === 0 && rect.height === 0) {
      hide();
      return;
    }

    currentQuote = text.slice(0, MAX_QUOTED_CHARS);
    button.hidden = false;

    const btnWidth = button.offsetWidth || 140;
    const btnHeight = button.offsetHeight || 32;
    const maxLeft = Math.max(VIEWPORT_PADDING, view.innerWidth - btnWidth - VIEWPORT_PADDING);
    const left = Math.min(
      maxLeft,
      Math.max(VIEWPORT_PADDING, Math.round(rect.left + rect.width / 2 - btnWidth / 2)),
    );
    const preferredTop = Math.round(rect.top - btnHeight - 8);
    const top =
      preferredTop >= VIEWPORT_PADDING
        ? preferredTop
        : Math.min(view.innerHeight - btnHeight - VIEWPORT_PADDING, Math.round(rect.bottom + 8));
    button.style.transform = `translate3d(${left}px, ${Math.max(VIEWPORT_PADDING, top)}px, 0)`;
  };

  const schedule = () => {
    if (scope.signal.aborted || rafId !== null) return;
    rafId = view.requestAnimationFrame(evaluate);
  };

  button.addEventListener(
    "pointerdown",
    (event) => {
      event.preventDefault();
    },
    { signal: scope.signal },
  );
  button.addEventListener(
    "mousedown",
    (event) => {
      event.preventDefault();
    },
    { signal: scope.signal },
  );
  button.addEventListener(
    "click",
    () => {
      if (!currentQuote) return;
      const quote = currentQuote;
      const opened = onAsk(quote);
      hide();
      if (opened) {
        view.getSelection()?.removeAllRanges();
      }
    },
    { signal: scope.signal },
  );

  doc.addEventListener("selectionchange", schedule, { signal: scope.signal });
  doc.addEventListener("pointerup", schedule, { signal: scope.signal, passive: true });
  doc.addEventListener("keyup", schedule, { signal: scope.signal, passive: true });
  view.addEventListener("scroll", hide, { signal: scope.signal, passive: true, capture: true });
  view.addEventListener("resize", hide, { signal: scope.signal, passive: true });

  const unsubscribeOpener = subscribeSideChatOpener(schedule);

  const dispose = () => {
    if (rafId !== null) {
      view.cancelAnimationFrame(rafId);
      rafId = null;
    }
    unsubscribeOpener();
    scope.abort();
    button.remove();
    style.remove();
  };

  signal.addEventListener("abort", dispose, { once: true });

  return () => {
    signal.removeEventListener("abort", dispose);
    dispose();
  };
}
