import { afterEach, beforeEach, expect, mock, test } from "bun:test";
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

/** bb's card, folding as bb does: its state is shared, and a closed section has no body or Manage. */
function bbCard({ open = true } = {}) {
  const holder = document.createElement("div");
  holder.innerHTML = CARD_HTML;
  const card = holder.querySelector<HTMLElement>("[data-thread-context-card]")!;
  const section = card.querySelector('section[aria-label="MCP connections"]')!;
  const toggle = section.querySelector<HTMLButtonElement>("button[aria-expanded]")!;
  const body = section.lastElementChild!;
  const manage = section.firstElementChild!.lastElementChild!;
  const draw = (next: boolean) => {
    toggle.setAttribute("aria-expanded", String(next));
    if (next) {
      section.append(body);
      section.firstElementChild!.append(manage);
    } else {
      body.remove();
      manage.remove();
    }
  };
  draw(open);
  const pressed = mock(() => draw(!isOpen()));
  toggle.addEventListener("click", pressed);
  const isOpen = () => toggle.getAttribute("aria-expanded") === "true";
  return { holder, card, section, toggle, isOpen, pressed };
}

/** Mutation observers have run, as they have before a browser paints. */
const observed = () => new Promise<void>((done) => queueMicrotask(() => queueMicrotask(done)));

let script: AbortController;
beforeEach(() => {
  script = new AbortController();
});
afterEach(() => {
  script.abort();
  document.body.replaceChildren();
});
const mount = () => mountMcpConnectionsFold({ signal: script.signal });

test("a section that arrives open is closed before paint, once", async () => {
  mount();
  const bb = bbCard();
  document.body.append(bb.holder);
  await observed();
  expect(bb.isOpen()).toBe(false);
  expect(bb.pressed).toHaveBeenCalledTimes(1);

  bb.toggle.click();
  await observed();
  expect(bb.isOpen()).toBe(true);
  bb.section.append(document.createElement("p"));
  await observed();
  expect(bb.isOpen()).toBe(true);
});

test("a section already on screen, already closed, or arriving after its card is closed too", async () => {
  const early = bbCard();
  document.body.append(early.holder);
  mount();
  expect(early.isOpen()).toBe(false);

  const closed = bbCard({ open: false });
  document.body.append(closed.holder);
  await observed();
  expect(closed.pressed).not.toHaveBeenCalled();

  // bb mounts the section's root with the card and draws the section after a request.
  const late = bbCard();
  const root = late.section.parentElement!;
  late.section.remove();
  document.body.append(late.holder);
  await observed();
  root.append(late.section);
  await observed();
  expect(late.isOpen()).toBe(false);
});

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
  next.card.hidden = true;
  await observed();
  next.card.hidden = false;
  await observed();
  expect(next.isOpen()).toBe(false);

  next.toggle.click();
  window.dispatchEvent(new Event("pagehide"));
  expect(next.isOpen()).toBe(false);
});

test("other sections, and the Info tab's copy, are left alone", async () => {
  mount();
  const other = bbCard();
  other.section.closest("[data-bb-plugin]")!.setAttribute("data-bb-plugin", "bb--core");
  const info = bbCard();
  info.card.removeAttribute("data-thread-context-card");
  document.body.append(other.holder, info.holder);
  await observed();
  for (const bb of [other, info]) {
    expect(bb.isOpen()).toBe(true);
    expect(bb.holder.querySelectorAll("[data-ks-mcp-fold]")).toHaveLength(0);
  }
});

test("markup the script does not know is left as bb drew it", async () => {
  mount();
  const bb = bbCard();
  const heading = bb.toggle.parentElement!;
  const div = document.createElement("div");
  heading.replaceWith(div);
  div.append(bb.toggle);
  const before = bb.holder.innerHTML;
  document.body.append(bb.holder);
  await observed();
  expect(bb.holder.innerHTML).toBe(before);
});

test("disposal removes every trace and stops closing", async () => {
  const dispose = mount();
  const bb = bbCard({ open: false });
  const before = bb.holder.innerHTML;
  document.body.append(bb.holder);
  await observed();
  expect(bb.toggle.getAttribute("data-ks-mcp-fold")).toBe("toggle");
  expect(document.querySelector("[data-ks-mcp-fold-style]")).not.toBeNull();

  dispose();
  expect(bb.holder.innerHTML).toBe(before);
  expect(document.querySelector("[data-ks-mcp-fold-style]")).toBeNull();
  const later = bbCard();
  document.body.append(later.holder);
  await observed();
  expect(later.isOpen()).toBe(true);
});
