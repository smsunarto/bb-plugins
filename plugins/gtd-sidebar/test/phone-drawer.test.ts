import assert from "node:assert/strict";
import { afterAll, afterEach, beforeEach, it } from "vite-plus/test";
import { installDom } from "@bb-plugins/testing";
import { setWindowMatchMedia } from "./helpers.ts";

installDom();
const { mountPhoneDrawer } = await import("../lib/phone-drawer.ts");
afterAll(setWindowMatchMedia((query) => query === "(max-width: 767px)"));

// Each step is one task of bb's sidebar code; the observer sees its batch after.
const task = (mutate: () => void) => {
  mutate();
  return new Promise((resolve) => setTimeout(resolve, 0));
};

let inset: HTMLElement;
let openings: number;
let plays: number;
let controller: AbortController;

beforeEach(() => {
  inset = document.createElement("main");
  inset.setAttribute("data-sidebar", "inset");
  inset.setAttribute("data-sidebar-shelf", "closed");
  document.body.append(inset);
  openings = 0;
  plays = 0;
  controller = new AbortController();
  mountPhoneDrawer(document, controller.signal, {
    opening: () => openings++,
    opened: () => plays++,
  });
});

afterEach(() => {
  controller.abort();
  inset.remove();
});

const startSlide = () => inset.setAttribute("data-vaul-animate", "false");
// bb's inline styles: a finger drag, then a settle toward open (the drawer's width) or closed.
const drag = (px: number) => {
  inset.style.translate = `${px}px`;
  inset.style.transition = "none";
};
const settle = (px: number) => {
  inset.style.translate = `${px}px`;
  inset.style.transition = "translate 220ms ease";
};
const endSlide = () => inset.removeAttribute("data-vaul-animate");
const shelf = (state: "open" | "closed") => inset.setAttribute("data-sidebar-shelf", state);

it("dismisses the keyboard of a field on the page as the drawer opens", async () => {
  controller.abort();
  const own = new AbortController();
  mountPhoneDrawer(document, own.signal);
  const composer = document.createElement("textarea");
  inset.append(composer);
  composer.focus();
  assert.equal(document.activeElement, composer);
  await task(startSlide);
  assert.notEqual(document.activeElement, composer);
  own.abort();
});

// The right panel: bb's full-screen shelf, and the page's slide toward it.
const mountPanel = (state: "full" | "closed" = "closed") => {
  const panel = document.createElement("div");
  panel.setAttribute("data-testid", "secondary-panel-shelf");
  panel.setAttribute("data-state", state);
  document.body.append(panel);
  return panel;
};
const panelState = (panel: HTMLElement, state: "full" | "closed") =>
  panel.setAttribute("data-state", state);
const clearSlide = () => {
  inset.style.translate = "";
  inset.style.transition = "";
};

it("ignores the left drawer's slide for the right panel", async () => {
  const panel = mountPanel();
  await task(() => {
    shelf("open");
    startSlide();
    drag(120);
  });
  await task(() => settle(300));
  await task(endSlide);
  assert.deepEqual([openings, plays], [1, 1]);
  panel.remove();
});

it("plays for a swipe toward a right panel that mounted after the script", async () => {
  const panel = mountPanel();
  await task(() => drag(-80));
  await task(() => settle(-390));
  assert.deepEqual([openings, plays], [1, 1]);
  await task(() => {
    panelState(panel, "full");
    clearSlide();
  });
  assert.deepEqual([openings, plays], [1, 1]);
  panel.remove();
});

// The observers run only at compact width and watch the page and panel directly.
