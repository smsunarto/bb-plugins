// Ported from yoji (https://github.com/firecrawl/yoji) at 62f6881, src/renderer/src/layers/Submenu.test.ts.
// Copyright 2026 Firecrawl. Licensed under the Apache License 2.0; see LICENSE and NOTICE.
// Unchanged apart from this header and formatting.
// @vitest-environment jsdom
import { act, createElement, useRef, useState, type ReactElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { MenuItem, Picker } from "../store";
import { GRACE, OPEN_DELAY } from "./submenuIntent";

vi.mock("../integrationsData", async (original) => ({
  ...(await original<typeof import("../integrationsData")>()),
  useIntegrations: () => ({ connections: [] }),
}));
const { useSubmenu } = await import("./Submenu");

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

// Geometry jsdom lacks: a 240px menu whose rows are 30px tall from y=100, and a 240 × 200 card.
let menuLeft = 100;
const ROW = 30;
beforeEach(() => {
  vi.useFakeTimers();
  Object.defineProperty(window, "innerWidth", { configurable: true, value: 1200 });
  Object.defineProperty(window, "innerHeight", { configurable: true, value: 800 });
  vi.spyOn(HTMLElement.prototype, "offsetWidth", "get").mockImplementation(
    function (this: HTMLElement) {
      return this.hasAttribute("data-submenu") ? 240 : 0;
    },
  );
  vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockImplementation(
    function (this: HTMLElement) {
      return this.hasAttribute("data-submenu") ? 200 : 0;
    },
  );
  vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (this: Element) {
    const i = this.getAttribute("data-mi");
    const r =
      i !== null
        ? { left: menuLeft + 4, top: 100 + +i * ROW, width: 232, height: ROW }
        : this.matches('[role="menu"]:not([data-submenu])')
          ? { left: menuLeft, top: 96, width: 240, height: 300 }
          : { left: 0, top: 0, width: 0, height: 0 };
    return {
      ...r,
      x: r.left,
      y: r.top,
      right: r.left + r.width,
      bottom: r.top + r.height,
      toJSON: () => r,
    } as DOMRect;
  });
});

let host: HTMLDivElement, root: ReturnType<typeof createRoot>;
beforeEach(() => {
  menuLeft = 100;
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

const TAGS = ["Design", "Launch", "Research"];
const STATUSES = ["Todo", "In progress", "Done"];
let tags: Set<string>, status: string, done: ReturnType<typeof vi.fn<() => void>>;
beforeEach(() => {
  tags = new Set(["Launch"]);
  status = "Todo";
  done = vi.fn<() => void>();
});
const tagPicker = (redraw: () => void) => (): Picker => ({
  placeholder: "Add tags…",
  multi: true,
  items: (q) =>
    TAGS.filter((t) => t.toLowerCase().includes(q.toLowerCase())).map((t): MenuItem => ({
      label: t,
      checked: tags.has(t),
      run: () => (tags.has(t) ? tags.delete(t) : tags.add(t), redraw()),
    })),
});
const statusPicker = (): Picker => ({
  placeholder: "Change status…",
  items: (q) =>
    STATUSES.filter((s) => s.toLowerCase().includes(q.toLowerCase())).map((s): MenuItem => ({
      label: s,
      current: s === status,
      run: () => (status = s),
    })),
});

/** A context menu built on the primitive: Tag (multi), Rename (plain), Status (single). */
function Harness(): ReactElement {
  const box = useRef<HTMLDivElement>(null);
  const [at, setAt] = useState(-1);
  const [, redraw] = useState(0);
  const pickers = [tagPicker(() => redraw((n) => n + 1)), undefined, statusPicker];
  const sub = useSubmenu({ box, picker: (i) => pickers[i], setAt, done });
  return createElement(
    "div",
    null,
    createElement(
      "div",
      { ref: box, role: "menu", ...sub.menu },
      ["Tag", "Rename", "Status"].map((label, i) =>
        createElement(
          "button",
          {
            key: label,
            className: `opt ${at === i ? "on" : ""}`,
            ...sub.item(i),
            onClick: () => sub.open(i),
          },
          label,
        ),
      ),
    ),
    sub.card,
  );
}

const render = (el: ReactElement) => act(() => root.render(el));
const item = (i: number) => host.querySelector<HTMLElement>(`[data-mi="${i}"]`)!;
const card = () => document.querySelector<HTMLElement>("[data-submenu]");
const rows = () => [...(card()?.querySelectorAll(".opt") ?? [])].map((r) => r.textContent);
const lit = () => card()?.querySelector(".opt.on")?.textContent;
const move = (el: Element, x: number, y: number) =>
  act(
    () =>
      void el.dispatchEvent(new MouseEvent("mousemove", { bubbles: true, clientX: x, clientY: y })),
  );
const wait = (ms: number) => act(() => void vi.advanceTimersByTime(ms));
const key = (k: string, target: Element = document.activeElement ?? document.body) =>
  act(
    () =>
      void target.dispatchEvent(
        new KeyboardEvent("keydown", { key: k, bubbles: true, cancelable: true }),
      ),
  );
const typed = (text: string) =>
  act(() => {
    const input = card()!.querySelector("input")!;
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, text);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });

describe("the hover card", () => {
  it(`opens beside the menu after a ${OPEN_DELAY} ms rest on a value item, with no click`, () => {
    render(createElement(Harness));
    move(item(0), 200, 110);
    wait(OPEN_DELAY - 1);
    expect(card()).toBeNull();
    wait(1);
    expect(card()?.style.left).toBe("344px");
    expect(card()?.style.top).toBe("96px");
    expect(card()?.querySelector("input")?.placeholder).toBe("Add tags…");
    expect(item(0).getAttribute("aria-expanded")).toBe("true");
  });

  it("flips to the left of the menu at the right edge of the window", () => {
    menuLeft = 900;
    render(createElement(Harness));
    move(item(2), 1000, 170);
    wait(OPEN_DELAY);
    expect(card()?.style.left).toBe(`${900 - 4 - 240}px`);
    expect(card()?.classList.contains("flip")).toBe(true);
  });

  it("stays open while the pointer cuts across Rename toward it, and hands over when it stops there", () => {
    render(createElement(Harness));
    move(item(0), 300, 110);
    wait(OPEN_DELAY);
    move(item(1), 320, 135);
    expect(card()).not.toBeNull();
    expect(item(1).classList.contains("on")).toBe(false);
    wait(GRACE);
    expect(card()).toBeNull();
    expect(item(1).classList.contains("on")).toBe(true);
  });

  it("toggles tags without closing, and searches them", () => {
    render(createElement(Harness));
    act(() => item(0).click());
    expect(document.activeElement).toBe(card()!.querySelector("input"));
    expect(rows()).toEqual(["Design", "Launch", "Research"]);
    expect(
      [...card()!.querySelectorAll('[aria-checked="true"]')].map((r) => r.textContent),
    ).toEqual(["Launch"]);
    key("Enter");
    expect([...tags].sort()).toEqual(["Design", "Launch"]);
    expect(card()).not.toBeNull();
    act(() => card()!.querySelectorAll<HTMLElement>(".opt")[1]!.click());
    expect([...tags]).toEqual(["Design"]);
    expect(card()!.querySelector('[aria-checked="true"]')?.textContent).toBe("Design");
    typed("res");
    expect(rows()).toEqual(["Research"]);
    key("Enter");
    expect([...tags].sort()).toEqual(["Design", "Research"]);
    expect(done).not.toHaveBeenCalled();
  });

  it("applies a single value and closes the whole menu", () => {
    render(createElement(Harness));
    act(() => item(2).click());
    key("ArrowDown");
    key("ArrowDown");
    expect(lit()).toBe("Done");
    key("ArrowUp");
    expect(lit()).toBe("In progress");
    key("Enter");
    expect(status).toBe("In progress");
    expect(done).toHaveBeenCalledOnce();
    expect(card()).toBeNull();
  });

  it("goes back to the menu with Esc or ←, keeping the item lit", () => {
    render(createElement(Harness));
    act(() => item(2).click());
    key("Escape");
    expect(card()).toBeNull();
    expect(item(2).classList.contains("on")).toBe(true);
    act(() => item(2).click());
    key("ArrowLeft");
    expect(card()).toBeNull();
    expect(done).not.toHaveBeenCalled();
  });
});
