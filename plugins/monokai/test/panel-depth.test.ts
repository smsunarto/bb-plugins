import { afterEach, beforeEach, expect, test, vi } from "vite-plus/test";
import { installDom } from "@bb-plugins/testing";
import { mountPanelDepth } from "../app/panel-depth.ts";

installDom();
const flush = () => new Promise((resolve) => setTimeout(resolve, 0));
const WIDTH = window.innerWidth * 0.86;
const matchMedia = window.matchMedia;
const media = Object.assign(new window.EventTarget(), { matches: true });

let inset: HTMLElement;
let controller: AbortController;
let escapes: number;
const onKey = (event: KeyboardEvent) => {
  if (event.key === "Escape") escapes++;
};

beforeEach(() => {
  media.matches = true;
  Object.defineProperty(window, "matchMedia", { configurable: true, value: () => media });
  inset = document.createElement("main");
  inset.setAttribute("data-sidebar", "inset");
  inset.setAttribute("data-panel-shelf", "closed");
  document.body.append(inset);
  escapes = 0;
  document.addEventListener("keydown", onKey);
  controller = new AbortController();
  mountPanelDepth({ signal: controller.signal });
});

afterEach(() => {
  controller.abort();
  Object.defineProperty(window, "matchMedia", { configurable: true, value: matchMedia });
  document.removeEventListener("keydown", onKey);
  document.body.replaceChildren();
});

const washElement = () => inset.querySelector<HTMLElement>("[data-monokai-panel-wash]");
const wash = () => washElement()?.style.opacity ?? "";
const depth = () => inset.getAttribute("data-monokai-panel-depth");
const drag = (px: number) => {
  inset.style.translate = `${px}px`;
  inset.style.transition = "none";
};

test("a tap on the wash closes the panel through Escape", async () => {
  inset.setAttribute("data-panel-shelf", "full");
  await flush();
  washElement()!.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
  expect(escapes).toBe(1);
  const child = document.createElement("button");
  inset.append(child);
  child.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
  expect(escapes).toBe(1);
});

const touch = (target: Element, type: string, x: number, y: number) => {
  const point = { identifier: 1, target, clientX: x, clientY: y } as unknown as Touch;
  const event = new window.Event(type, { bubbles: true, cancelable: true }) as TouchEvent;
  const list = type === "touchend" ? [] : [point];
  Object.defineProperty(event, "touches", {
    value: Object.assign(list, { item: (i: number) => list[i] ?? null }),
  });
  Object.defineProperty(event, "changedTouches", { value: [point] });
  target.dispatchEvent(event);
};
const swipeAcross = (target: Element, dx: number, dy = 0) => {
  touch(target, "touchstart", 10, 300);
  touch(target, "touchend", 10 + dx, 300 + dy);
};

test("the wash opts out of bb's left drawer swipe, and a rightward swipe on it closes the panel", async () => {
  inset.setAttribute("data-panel-shelf", "full");
  await flush();
  const overlay = washElement()!;
  expect(overlay.hasAttribute("data-no-sidebar-swipe")).toBe(true);
  swipeAcross(overlay, 20);
  swipeAcross(overlay, -80);
  swipeAcross(overlay, 40, 60);
  expect(escapes).toBe(0);
  swipeAcross(overlay, 80, 10);
  expect(escapes).toBe(1);
  const child = document.createElement("section");
  inset.append(child);
  swipeAcross(child, 80);
  expect(escapes).toBe(1);
});

test("desktop style churn skips panel depth while crossing the breakpoint preserves swipes and cleanup", async () => {
  controller.abort();
  media.matches = false;
  inset.removeAttribute("data-panel-shelf");
  controller = new AbortController();
  mountPanelDepth({ signal: controller.signal });
  const row = document.createElement("div");
  inset.append(row);
  const checks = vi.spyOn(row, "matches");
  row.style.translate = "100px";
  await flush();
  expect(checks).not.toHaveBeenCalled();

  media.matches = true;
  media.dispatchEvent(new window.Event("change"));
  inset.setAttribute("data-panel-shelf", "closed");
  await flush();
  drag(-WIDTH / 2);
  await flush();
  expect(Number(wash())).toBeCloseTo(0.5, 2);

  media.matches = false;
  media.dispatchEvent(new window.Event("change"));
  inset.removeAttribute("data-panel-shelf");
  await flush();
  expect([washElement(), depth()]).toEqual([null, null]);
  row.style.translate = "200px";
  await flush();
  expect(checks).not.toHaveBeenCalled();
});
