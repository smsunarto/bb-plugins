import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "vite-plus/test";
import { focusRowWhenBack, handOffRowFocus, neighbourFocusTarget } from "../lib/row-focus.ts";
import { installReactDom } from "./helpers.ts";

const { window, document } = installReactDom();

// The list as the windowed rows draw it: each row in an `li[data-gtd-row]`,
// a family's children in the sibling `li` after it.
const LIST = `
  <section aria-label="Next Action">
    <h2><span>Next Action</span></h2>
    <ul>
      <li data-gtd-row="a"><div><a href="#" data-sidebar-thread-id="a">A</a><button id="park-a">Snooze</button></div></li>
      <li data-gtd-row="b"><div><a href="#" data-sidebar-thread-id="b">B</a><button id="park-b">Snooze</button></div></li>
      <li><div><ul data-gtd-family=""><li data-gtd-row="b1"><a href="#" data-sidebar-thread-id="b1">B1</a></li></ul></div></li>
      <li data-gtd-row="c"><a href="#" data-sidebar-thread-id="c">C</a></li>
      <li><div inert><ul data-gtd-family=""><li data-gtd-row="c1"><a href="#" data-sidebar-thread-id="c1">C1</a></li></ul></div></li>
    </ul>
  </section>
  <section aria-label="Snoozed">
    <h2><button id="snoozed-fold">Snoozed</button></h2>
    <ul><li data-gtd-row="s"><a href="#" data-sidebar-thread-id="s">S</a><button id="wake-s">Wake</button></li></ul>
  </section>
  <div data-sonner-toaster><button id="undo">Undo</button></div>
  <textarea id="composer"></textarea>`;

beforeEach(() => {
  document.body.innerHTML = LIST;
  document.body.focus();
});

afterEach(() => {
  document.body.innerHTML = "";
});

const row = (id: string) => document.querySelector(`[data-gtd-row="${id}"]`)!;
const frames = (count: number) =>
  new Promise<void>((resolve) => {
    const step = (left: number) =>
      left === 0 ? resolve() : window.requestAnimationFrame(() => step(left - 1));
    step(count);
  });

describe("neighbourFocusTarget", () => {
  it("picks the next row in the shelf, skipping the row's own family", () => {
    assert.deepEqual(neighbourFocusTarget(row("b")), { threadId: "c" });
  });

  it("falls back to the previous row, and never into a folded family", () => {
    assert.deepEqual(neighbourFocusTarget(row("c")), { threadId: "b1" });
  });

  it("falls back to the shelf's fold button when the row was the last", () => {
    const target = neighbourFocusTarget(row("s"));
    assert.ok(target !== null && "element" in target);
    assert.equal(target.element.id, "snoozed-fold");
  });
});

describe("handOffRowFocus", () => {
  it("moves focus to the neighbour once the focused row leaves", async () => {
    document.getElementById("park-a")!.focus();
    handOffRowFocus(document, "a");
    row("a").remove();
    await frames(2);
    assert.equal(document.activeElement?.getAttribute("data-sidebar-thread-id"), "b");
  });

  it("lands on the moved row when the move removed its neighbour too", async () => {
    document.getElementById("wake-s")!.focus();
    handOffRowFocus(document, "s");
    // Waking the last snoozed row removes the whole Snoozed shelf...
    document.querySelector('section[aria-label="Snoozed"]')!.remove();
    // ...and the row lands open on Next Action.
    const back = document.createElement("li");
    back.setAttribute("data-gtd-row", "s");
    back.innerHTML = `<a href="#" data-sidebar-thread-id="s">S</a>`;
    document.querySelector('section[aria-label="Next Action"] ul')!.append(back);
    await frames(2);
    assert.equal(document.activeElement?.getAttribute("data-sidebar-thread-id"), "s");
  });

  it("returns focus to a row that stays", async () => {
    const item = document.createElement("div");
    item.setAttribute("role", "menu");
    item.tabIndex = -1;
    document.body.append(item);
    item.focus();
    handOffRowFocus(document, "a", false);
    item.remove();
    await frames(2);
    assert.equal(document.activeElement?.getAttribute("data-sidebar-thread-id"), "a");
  });

  it("lets go of a row that stays as soon as it has the focus", async () => {
    const link = document.querySelector<HTMLElement>('a[data-sidebar-thread-id="a"]')!;
    link.focus();
    handOffRowFocus(document, "a", false);
    await frames(2);
    link.blur();
    await frames(2);
    assert.equal(document.activeElement, document.body);
  });

  it("leaves focus alone when it was elsewhere, as after a pointer click", async () => {
    document.getElementById("composer")!.focus();
    handOffRowFocus(document, "a");
    row("a").remove();
    await frames(2);
    assert.equal(document.activeElement?.id, "composer");
  });
});

describe("focusRowWhenBack", () => {
  it("focuses the row once it returns after the toast that held focus is gone", async () => {
    row("s").remove();
    const undo = document.getElementById("undo")!;
    undo.focus();
    focusRowWhenBack(document, "s");
    await frames(2);
    undo.remove();
    await frames(2);
    assert.equal(document.activeElement, document.body);
    const back = document.createElement("li");
    back.setAttribute("data-gtd-row", "s");
    back.innerHTML = `<a href="#" data-sidebar-thread-id="s">S</a>`;
    document.querySelector('section[aria-label="Next Action"] ul')!.append(back);
    await frames(2);
    assert.equal(document.activeElement?.getAttribute("data-sidebar-thread-id"), "s");
  });

  it("stands down once the user focuses something else", async () => {
    focusRowWhenBack(document, "s");
    document.getElementById("composer")!.focus();
    await frames(2);
    assert.equal(document.activeElement?.id, "composer");
  });
});
