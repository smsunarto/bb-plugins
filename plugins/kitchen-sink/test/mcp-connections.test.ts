import { afterEach, beforeEach, expect, test, vi } from "vite-plus/test";
import { readFileSync } from "node:fs";
import { installDom } from "@bb-plugins/testing";

installDom();
Object.defineProperty(globalThis, "Event", { configurable: true, value: window.Event });
const { mountMcpConnectionsFold } = await import("../src/app/mcp-connections/fold.ts");

/** bb 0.52.0's card with the section open, captured from a running bb; rows trimmed. */
const CARD_HTML = readFileSync(
  new URL("../../../scripts/fixtures/bb-0.52-thread-context-card/card-open.html", import.meta.url),
  "utf8",
);

/** What bb saves: whether the section is open, for every card at once. */
let saved: { open: boolean; draw: Set<() => void> };
function setOpen(open: boolean) {
  saved.open = open;
  for (const draw of saved.draw) draw();
}

/** One of bb's cards, folding as bb does: a closed section has no body or Manage. */
function bbCard() {
  const holder = document.createElement("div");
  holder.innerHTML = CARD_HTML;
  const card = holder.querySelector<HTMLElement>("[data-thread-context-card]")!;
  const section = card.querySelector('section[aria-label="MCP connections"]')!;
  const toggle = section.querySelector<HTMLButtonElement>("button[aria-expanded]")!;
  const line = section.firstElementChild!;
  const body = section.lastElementChild!;
  const manage = line.lastElementChild!;
  const draw = () => {
    toggle.setAttribute("aria-expanded", String(saved.open));
    if (saved.open) {
      section.append(body);
      line.append(manage);
    } else {
      body.remove();
      manage.remove();
    }
  };
  draw();
  saved.draw.add(draw);
  const pressed = vi.fn(() => setOpen(!saved.open));
  toggle.addEventListener("click", pressed);
  const isOpen = () => toggle.getAttribute("aria-expanded") === "true";
  return { holder, card, section, line, toggle, isOpen, pressed };
}

/** Mutation observers have run, as they have before a browser paints. */
const observed = () => new Promise<void>((done) => queueMicrotask(() => queueMicrotask(done)));

let script: AbortController;
beforeEach(() => {
  script = new AbortController();
  saved = { open: true, draw: new Set() };
});
afterEach(() => {
  script.abort();
  document.body.replaceChildren();
});
const mount = () => mountMcpConnectionsFold({ signal: script.signal });

test("the next thread's card, a card shown again, and leaving the page start closed", async () => {
  mount();
  const first = bbCard();
  document.body.append(first.holder);
  await observed();
  first.toggle.click();
  first.holder.remove();
  // bb shares the open state, so the next thread's section arrives open.
  const next = bbCard();
  document.body.append(next.holder);
  await observed();
  expect(next.isOpen()).toBe(false);

  next.toggle.click();
  await observed();
  next.card.hidden = true;
  await observed();
  expect(next.isOpen()).toBe(true);
  next.card.hidden = false;
  await observed();
  expect(next.isOpen()).toBe(false);

  next.toggle.click();
  window.dispatchEvent(new Event("pagehide"));
  expect(next.isOpen()).toBe(false);
});
