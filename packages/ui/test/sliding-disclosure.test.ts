/** The panel every fold in the sidebar slides through: its motion, its exit copy, its clip. */
import assert from "node:assert/strict";
import { afterAll, afterEach, beforeEach, describe, it, vi } from "vite-plus/test";
import { createElement, type ComponentType } from "react";
import { installDom } from "@bb-plugins/testing";

installDom();
const { act, cleanup, fireEvent, render } = await import("@testing-library/react");
const { SlidingDisclosure } = await import("../src/sliding-disclosure");
const { DEFAULT_DISCLOSURE_TIMING, disclosureTiming } = await import("../src/disclosure-motion");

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

it("unmounts live rows before a disclosure exits and ignores an obsolete exit after reopening", async () => {
  let completeAnimation = () => {};
  // A reduced-motion fold is instant and keeps no exit copy; this test is
  // about the copy, so it runs with motion. The fade's end finishes a fold.
  setReducedMotion(false);
  await withElementAnimate(
    (keyframes: { opacity?: unknown }[]) => ({
      finished:
        keyframes[0]?.opacity === undefined
          ? new Promise<void>(() => {})
          : new Promise<void>((resolve) => {
              completeAnimation = resolve;
            }),
      cancel() {},
    }),
    async () => {
      const measure = vi.fn((_element: HTMLButtonElement | null) => {});
      function Content({ open }: { open: boolean }) {
        return createElement(
          SlidingDisclosure,
          { id: "panel", open },
          createElement(
            "button",
            {
              ref: measure,
              id: "live-row",
              "data-sidebar-thread-shortcut-target": "",
              "data-sidebar-thread-id": "thread",
              "data-index": "3",
              "data-fixture-row": "thread",
            },
            "Thread",
          ),
        );
      }
      const slot = mount(Content, true);
      try {
        const original = slot.container.querySelector("button");
        const panel = slot.container.querySelector<HTMLDivElement>("[data-sidebar-disclosure]");
        assert.ok(original && panel);
        slot.lifecycle.rerender(createElement(Content, { open: false }));
        assert.equal(original.isConnected, false);
        assert.equal(measure.mock.calls.at(-1)?.[0], null);
        assert.ok(panel.hasAttribute("inert"));
        assert.equal(panel.getAttribute("aria-hidden"), "true");
        assert.equal(panel.textContent, "Thread", "the exit still has a visual copy");
        assert.equal(
          panel.querySelector(
            "[data-index], [data-fixture-row], [data-sidebar-thread-shortcut-target], [id]",
          ),
          null,
        );
        const completeExit = completeAnimation;
        slot.lifecycle.rerender(createElement(Content, { open: true }));
        await act(async () => completeExit());
        assert.equal(panel.querySelectorAll("button").length, 1);
        assert.ok(panel.querySelector("#live-row"));
        assert.equal(panel.hasAttribute("inert"), false);
        fireEvent.focus(panel.querySelector("button")!);
        assert.equal(
          panel.style.overflow,
          "visible",
          "keyboard focus cannot land behind the opening clip",
        );
        slot.lifecycle.rerender(createElement(Content, { open: false }));
        await act(async () => completeAnimation());
        assert.equal(panel.childElementCount, 0, "the completed exit releases its copy");
      } finally {
        slot.lifecycle.unmount();
      }
    },
  );
});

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

it("takes the fold's duration and curve from the theme, with Linear's as the fallback", async () => {
  const host = document.createElement("div");
  document.body.append(host);
  try {
    assert.deepEqual(disclosureTiming(host), DEFAULT_DISCLOSURE_TIMING);
    host.style.setProperty("--monokai-disclosure-duration", "0.25s");
    host.style.setProperty("--monokai-disclosure-ease", "ease-out");
    assert.deepEqual(disclosureTiming(host), { duration: 250, easing: "ease-out" });
    host.style.setProperty("--monokai-disclosure-duration", "soon");
    assert.equal(disclosureTiming(host).duration, 170);
  } finally {
    host.remove();
  }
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

  it("spans only the part of the list on screen, past its fade", async () => {
    const list = await slideHarness();
    try {
      // The group's top sits 168px above the list's bottom edge; the window
      // is taller, so the slide must follow the list, not the window.
      list.place(432, 0);
      list.fold(true);
      assert.deepEqual(list.slides.at(-1)?.heights, ["0px", "184px"]);
      list.place(432, 2000);
      list.fold(false);
      assert.deepEqual(list.slides.at(-1)?.heights, ["184px", "0px"]);
    } finally {
      list.dispose();
    }
  });

  it("reads the group's height once, before it writes a style", async () => {
    const list = await slideHarness();
    try {
      const written: string[] = [];
      Object.defineProperty(list.panel, "scrollHeight", {
        configurable: true,
        get() {
          written.push(list.panel.style.overflow);
          return 2000;
        },
      });
      list.place(432, 0);
      list.panel.style.overflow = "";
      list.fold(true);
      assert.deepEqual(written, [""]);
    } finally {
      list.dispose();
    }
  });

  it("slides and fades on one 170ms timing both ways, whatever the group's height", async () => {
    const list = await slideHarness();
    try {
      // Only 184px of the 2000px group shows; a tall group keeps the pace.
      list.place(432, 0);
      list.fold(true);
      assert.equal(list.slides.at(-1)?.duration, 170);
      assert.equal(list.fades.at(-1)?.duration, 170, "the fade tracks the slide");
      list.place(432, 2000);
      list.fold(false);
      assert.equal(list.slides.at(-1)?.duration, 170);
      assert.equal(list.fades.at(-1)?.duration, 170);
      Object.defineProperty(list.panel, "scrollHeight", { configurable: true, value: 120 });
      list.place(432, 0);
      list.fold(true);
      assert.deepEqual(list.slides.at(-1)?.heights, ["0px", "120px"]);
      assert.equal(list.slides.at(-1)?.duration, 170);
      list.place(432, 120);
      list.fold(false);
      assert.equal(list.slides.at(-1)?.duration, 170);
    } finally {
      list.dispose();
    }
  });

  it("closes from its pinned header with the rows on screen holding still", async () => {
    const list = await slideHarness();
    try {
      list.place(432, 0);
      list.fold(true);
      // Scrolled 932px into the group: its header pins at the list's top
      // and the rows under it start 932px into the panel.
      list.scrollTop = 1500;
      list.place(-800, 2000, 132);
      list.fold(false);
      assert.deepEqual(list.slides.at(-1)?.heights, ["484px", "0px"]);
      const exit = list.panel.firstElementChild as HTMLElement;
      assert.equal(exit.style.translate, "0px -932px", "the rows on screen keep their place");
      assert.equal(list.scrollTop, 568, "the header returns to its own place, still at the top");
    } finally {
      list.dispose();
    }
  });

  it("lands at once when the list scrolls during an opening slide", async () => {
    const list = await slideHarness();
    try {
      list.place(432, 0);
      list.fold(true);
      assert.equal(list.panel.style.overflow, "clip");
      list.scroller.dispatchEvent(new window.Event("scroll"));
      assert.equal(list.slides.at(-1)?.canceled, true);
      assert.equal(list.panel.style.overflow, "visible", "every row shows as the list scrolls");
      assert.equal(list.fades.at(-1)?.canceled, false, "the rows still fade in");
    } finally {
      list.dispose();
    }
  });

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

  it("reverses mid-fold from where the panel is", async () => {
    const list = await slideHarness();
    try {
      list.place(432, 0);
      list.fold(true);
      const opening = list.slides.at(-1);
      list.place(432, 90);
      list.fold(false);
      assert.equal(opening?.canceled, true);
      assert.deepEqual(list.slides.at(-1)?.heights, ["90px", "0px"]);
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
