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
  const pressed = mock(() => setOpen(!saved.open));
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

test("a section already on screen is closed when the script starts", () => {
  const bb = bbCard();
  document.body.append(bb.holder);
  mount();
  expect(bb.isOpen()).toBe(false);
});

test("a section that arrives closed is not pressed", async () => {
  mount();
  setOpen(false);
  const bb = bbCard();
  document.body.append(bb.holder);
  await observed();
  expect(bb.pressed).not.toHaveBeenCalled();
});

test("a section drawn after its card, as bb does once a request returns, is closed", async () => {
  mount();
  const bb = bbCard();
  const root = bb.section.parentElement!;
  bb.section.remove();
  document.body.append(bb.holder);
  await observed();
  root.append(bb.section);
  await observed();
  expect(bb.isOpen()).toBe(false);
});

test("a section opened in one pane stays open beside another pane's hidden card", async () => {
  mount();
  // Unpinned, a wide pane keeps its card mounted but hidden; a narrow one shows it in a popover.
  const wide = bbCard();
  wide.card.hidden = true;
  const popover = bbCard();
  document.body.append(wide.holder, popover.holder);
  await observed();
  expect(popover.isOpen()).toBe(false);

  popover.toggle.click();
  await observed();
  expect(popover.isOpen()).toBe(true);
  wide.section.append(document.createElement("p"));
  await observed();
  expect(popover.isOpen()).toBe(true);

  wide.card.hidden = false;
  await observed();
  expect(wide.isOpen()).toBe(false);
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
  await observed();
  next.card.hidden = true;
  await observed();
  expect(next.isOpen()).toBe(false);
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
  setOpen(false);
  const bb = bbCard();
  const before = bb.holder.innerHTML;
  document.body.append(bb.holder);
  await observed();
  expect(bb.toggle.getAttribute("data-ks-mcp-fold")).toBe("toggle");
  expect(bb.line.getAttribute("data-ks-mcp-fold")).toBe("line");
  expect(document.querySelector("[data-ks-mcp-fold-style]")).not.toBeNull();

  dispose();
  expect(bb.holder.innerHTML).toBe(before);
  expect(document.querySelector("[data-ks-mcp-fold-style]")).toBeNull();
  setOpen(true);
  const later = bbCard();
  document.body.append(later.holder);
  await observed();
  expect(later.isOpen()).toBe(true);
});
