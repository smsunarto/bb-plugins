/** The panel every fold in the sidebar slides through: its motion, its exit copy, its clip. */
import assert from "node:assert/strict";
import { afterAll, afterEach, beforeEach, describe, it, vi } from "vite-plus/test";
import { createElement, type ComponentType } from "react";
import { installDom } from "@bb-plugins/testing";

installDom();
const { act, cleanup, render } = await import("@testing-library/react");
const { SlidingDisclosure } = await import("../src/sliding-disclosure");
const { DEFAULT_DISCLOSURE_TIMING } = await import("../src/disclosure-motion");

let reducedMotion = true;
const setReducedMotion = (next: boolean) => {
  reducedMotion = next;
};
window.matchMedia = (query) =>
  ({
    media: query,
    get matches() {
      return query === "(prefers-reduced-motion: reduce)" && reducedMotion;
    },
    addEventListener() {},
    removeEventListener() {},
  }) as unknown as MediaQueryList;
beforeEach(() => setReducedMotion(true));
afterEach(cleanup);
afterAll(() =>
  assert.equal("animate" in window.Element.prototype, false, "a mock was left behind"),
);

function mount(Content: ComponentType<{ open: boolean }>, open: boolean) {
  const { container, rerender, unmount } = render(createElement(Content, { open }));
  return { container, lifecycle: { rerender, unmount } };
}

/** jsdom has no Web Animations, so taking a mock back removes the property. */
function restoreAnimate(previous: PropertyDescriptor | undefined) {
  if (previous) Object.defineProperty(window.Element.prototype, "animate", previous);
  else Reflect.deleteProperty(window.Element.prototype, "animate");
}

async function withElementAnimate(
  animate: (...args: any[]) => unknown,
  run: () => Promise<void> | void,
): Promise<void> {
  const previous = Object.getOwnPropertyDescriptor(window.Element.prototype, "animate");
  Object.defineProperty(window.Element.prototype, "animate", {
    configurable: true,
    value: animate,
  });
  try {
    await run();
  } finally {
    restoreAnimate(previous);
  }
}

function deferred() {
  let resolve = () => {};
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

it("folds at once under reduced motion: no fade, slide, mask or exit copy", async () => {
  const animate = vi.fn(() => ({ finished: new Promise<void>(() => {}), cancel() {} }));
  await withElementAnimate(animate, () => {
    function Content({ open }: { open: boolean }) {
      return createElement(
        SlidingDisclosure,
        { id: "panel", open },
        createElement("button", null, "Thread"),
      );
    }
    const slot = mount(Content, true);
    try {
      const panel = slot.container.querySelector<HTMLDivElement>("[data-sidebar-disclosure]")!;
      const cloneNode = vi.spyOn(panel, "cloneNode");
      slot.lifecycle.rerender(createElement(Content, { open: false }));
      assert.equal(cloneNode.mock.calls.length, 0, "no exit snapshot is taken");
      assert.equal(panel.childElementCount, 0, "no exit copy");
      assert.equal(panel.style.maskImage, "none");
      slot.lifecycle.rerender(createElement(Content, { open: true }));
      assert.equal(panel.textContent, "Thread");
      assert.equal(panel.style.maskImage, "none");
      assert.equal(animate.mock.calls.length, 0, "nothing animates");
    } finally {
      slot.lifecycle.unmount();
    }
  });
});

it("falls back to the default fold when Web Animations rejects the theme's easing", async () => {
  const runs: { easing: string; duration: number }[] = [];
  setReducedMotion(false);
  // Like Chrome: a list such as `ease, ease-out` is valid CSS but no WAAPI easing.
  await withElementAnimate(
    (_frames: unknown, timing: { easing: string; duration: number }) => {
      if (timing.easing === "ease, ease-out") {
        throw new TypeError(`Invalid easing ${timing.easing}`);
      }
      runs.push(timing);
      return { finished: new Promise<void>(() => {}), cancel() {} };
    },
    () => {
      function Content({ open }: { open: boolean }) {
        return createElement(
          SlidingDisclosure,
          { id: "panel", open },
          createElement("button", null, "Thread"),
        );
      }
      const slot = mount(Content, true);
      try {
        const panel = slot.container.querySelector<HTMLDivElement>("[data-sidebar-disclosure]")!;
        panel.style.setProperty("--monokai-disclosure-ease", "ease, ease-out");
        runs.length = 0;
        slot.lifecycle.rerender(createElement(Content, { open: false }));
        assert.ok(slot.container.querySelector("[data-sidebar-disclosure]"), "the list stays up");
        assert.deepEqual(
          runs.map((run) => [run.duration, run.easing]),
          [
            [DEFAULT_DISCLOSURE_TIMING.duration, DEFAULT_DISCLOSURE_TIMING.easing],
            [DEFAULT_DISCLOSURE_TIMING.duration, DEFAULT_DISCLOSURE_TIMING.easing],
          ],
          "the fade and the slide both run on the default fold",
        );
      } finally {
        slot.lifecycle.unmount();
      }
    },
  );
});

describe("a tall group's slide", () => {
  type Frame = { height?: string };
  async function slideHarness() {
    const previousAnimate = Object.getOwnPropertyDescriptor(window.Element.prototype, "animate");
    // Each fold runs a fade, then a height slide; `slides` keeps the slides.
    type Run = { heights: string[]; duration: number; canceled: boolean; end: () => void };
    const fades: Run[] = [];
    const slides: Run[] = [];
    // The suite reduces motion everywhere; these tests are about the motion.
    setReducedMotion(false);
    Object.defineProperty(window.Element.prototype, "animate", {
      configurable: true,
      value: (keyframes: Frame[], options: { duration: number }) => {
        const heights = keyframes.map((frame) => frame.height ?? "");
        const done = deferred();
        const slide: Run = {
          heights,
          duration: options.duration,
          canceled: false,
          end: () => done.resolve(),
        };
        if (heights[0]) slides.push(slide);
        else fades.push(slide);
        return {
          finished: done.promise,
          cancel() {
            slide.canceled = true;
          },
        };
      },
    });
    // The list scrolls inside a box from y=100 to y=600 under a 32px shelf
    // header that pins to its top.
    function Content({ open }: { open: boolean }) {
      return createElement(
        "div",
        { "data-list": "", style: { overflowY: "auto" } },
        createElement("h2", null, "Settled"),
        createElement(SlidingDisclosure, { id: "panel", open }, createElement("p", null, "Rows")),
      );
    }
    const slot = mount(Content, false);
    const scroller = slot.container.querySelector<HTMLDivElement>("[data-list]")!;
    const header = scroller.querySelector("h2")!;
    const panel = scroller.querySelector<HTMLDivElement>("[data-sidebar-disclosure]")!;
    scroller.getBoundingClientRect = () => ({ top: 100, bottom: 600 }) as DOMRect;
    let scrollTop = 0;
    Object.defineProperty(scroller, "scrollTop", {
      configurable: true,
      get: () => scrollTop,
      set: (value: number) => {
        scrollTop = value;
      },
    });
    // A 2000px group.
    Object.defineProperty(panel, "scrollHeight", { configurable: true, value: 2000 });
    const place = (top: number, height: number, headerBottom = top) => {
      panel.getBoundingClientRect = () => ({ top, height }) as DOMRect;
      header.getBoundingClientRect = () => ({ bottom: headerBottom }) as DOMRect;
    };
    return {
      fades,
      slides,
      scroller,
      panel,
      place,
      get scrollTop() {
        return scrollTop;
      },
      set scrollTop(value: number) {
        scrollTop = value;
      },
      fold: (open: boolean) => slot.lifecycle.rerender(createElement(Content, { open })),
      dispose() {
        slot.lifecycle.unmount();
        setReducedMotion(true);
        restoreAnimate(previousAnimate);
      },
    };
  }

  it("hands an opening group to its own height when the slide lands, then ends with the fade", async () => {
    const list = await slideHarness();
    try {
      list.place(432, 0);
      list.fold(true);
      await act(async () => list.slides.at(-1)?.end());
      assert.equal(
        list.panel.style.overflow,
        "visible",
        "rows past the edge are no longer clipped",
      );
      list.scroller.dispatchEvent(new window.Event("scroll"));
      assert.equal(list.fades.at(-1)?.canceled, false, "a later scroll leaves the fade running");
      await act(async () => list.fades.at(-1)?.end());
      assert.equal(list.panel.style.maskImage, "none");
    } finally {
      list.dispose();
    }
  });

  it("keeps a closing group's copy through its own scroll and removes it with the fade", async () => {
    const list = await slideHarness();
    try {
      list.place(432, 0);
      list.fold(true);
      list.scrollTop = 1500;
      list.place(-800, 2000, 132);
      list.fold(false);
      const exit = list.panel.firstElementChild;
      assert.ok(exit);
      list.scroller.dispatchEvent(new window.Event("scroll"));
      assert.equal(list.panel.firstElementChild, exit, "the close's scroll leaves its copy");
      await act(async () => list.fades.at(-1)?.end());
      assert.equal(list.panel.childElementCount, 0);
    } finally {
      list.dispose();
    }
  });
});
