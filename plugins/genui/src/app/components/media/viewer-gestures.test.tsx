// @vitest-environment jsdom
// The full-screen pane under a finger: a double tap zooms, and a zoomed pan
// coasts on its release velocity until a finger catches it. Driven by touch
// events on a laid-out 390×700 pane, with animation frames run by hand.
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { ZoomPane } from "./viewer";

vi.mock("@get-bb/plugin-sdk/app", () => ({
  experimental_usePluginId: () => "genui",
  useSettings: () => ({ values: { animations: true }, isLoading: false }),
  experimental_Icon: () => <span aria-hidden="true" />,
}));

const PANE = { width: 390, height: 700 };

let root: Root;
let clock = 1000;
let nextFrame = 0;
const frames = new Map<number, FrameRequestCallback>();

/** Runs one animation frame `ms` after the last. */
function frame(ms = 16) {
  clock += ms;
  const due = [...frames.values()];
  frames.clear();
  act(() => {
    for (const callback of due) callback(clock);
  });
}

/** Runs frames until nothing is moving. */
function settle() {
  for (let count = 0; count < 300 && frames.size > 0; count++) frame();
}

function render(onBackdropTap = () => undefined) {
  root = createRoot(document.body.appendChild(document.createElement("div")));
  act(() =>
    root.render(
      <ZoomPane content={{ width: 1200, height: 800 }} onBackdropTap={onBackdropTap}>
        <div data-testid="drawing" />
      </ZoomPane>,
    ),
  );
}

const drawing = () => document.querySelector<HTMLElement>("[data-testid=drawing]")!;
const media = () => document.querySelector<HTMLElement>("[data-genui-viewer-media]")!;
const mediaX = () => Number(/translate\(([-\d.e]+)px/.exec(media().style.transform)?.[1]);

type Finger = { readonly x: number; readonly y: number };

/** One touch event of finger 0, at `t` ms. */
function touch(
  type: "touchstart" | "touchmove" | "touchend",
  at: Finger,
  t: number,
  target: Element = drawing(),
) {
  const event = new Event(type, { bubbles: true, cancelable: true });
  const point = [{ identifier: 0, clientX: at.x, clientY: at.y, target }];
  Object.defineProperties(event, {
    touches: { value: type === "touchend" ? [] : point },
    changedTouches: { value: point },
    timeStamp: { value: t },
  });
  act(() => target.dispatchEvent(event));
}

/** A drag through `points`, one touchmove each, `step` ms apart, lifted at the last right after reaching it. */
function drag(points: readonly Finger[], start: number, step = 16) {
  const [first, ...rest] = points;
  touch("touchstart", first!, start);
  rest.forEach((point, index) => touch("touchmove", point, start + step * (index + 1)));
  touch("touchend", points[points.length - 1]!, start + step * rest.length + 4);
}

function tap(at: Finger, t: number) {
  touch("touchstart", at, t);
  touch("touchend", at, t + 30);
}

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      disconnect() {}
    },
  );
  vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => {
    frames.set(++nextFrame, callback);
    return nextFrame;
  });
  vi.stubGlobal("cancelAnimationFrame", (id: number) => frames.delete(id));
  vi.spyOn(performance, "now").mockImplementation(() => clock);
  Object.defineProperty(HTMLElement.prototype, "clientWidth", {
    configurable: true,
    get: () => PANE.width,
  });
  Object.defineProperty(HTMLElement.prototype, "clientHeight", {
    configurable: true,
    get: () => PANE.height,
  });
});

afterEach(() => {
  act(() => root.unmount());
  document.body.replaceChildren();
  frames.clear();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  delete (HTMLElement.prototype as { clientWidth?: number }).clientWidth;
  delete (HTMLElement.prototype as { clientHeight?: number }).clientHeight;
});

describe("panning a zoomed picture", () => {
  it("coasts on its release velocity to the edge, whatever rounding the clamp left", () => {
    render();
    // A double tap at the centre zooms to 2.5×: 975 px wide in the 390 px pane, its left edge at −292.5.
    tap({ x: 195, y: 350 }, 0);
    tap({ x: 195, y: 350 }, 100);
    expect(mediaX()).toBeCloseTo(-292.5, 3);
    // Five 20 px steps right at 500 px/s: 100 px, and a projected 249.5 px more, past the edge at 0.
    drag(
      [0, 1, 2, 3, 4, 5].map((step) => ({ x: 100 + step * 20, y: 350 })),
      1000,
      40,
    );
    settle();
    expect(mediaX()).toBeCloseTo(0, 3);
  });

  it("is caught by a finger that lands while it coasts, and stays there", () => {
    render();
    tap({ x: 195, y: 350 }, 0);
    tap({ x: 195, y: 350 }, 100);
    drag(
      [0, 1, 2, 3].map((step) => ({ x: 100 + step * 20, y: 350 })),
      1000,
      40,
    );
    frame();
    frame();
    const caught = mediaX();
    expect(caught).toBeGreaterThan(-292.5);
    touch("touchstart", { x: 200, y: 400 }, 1200);
    settle();
    expect(mediaX()).toBe(caught);
  });

  it("does not take the end of a drag as a tap beside the drawing", () => {
    const onBackdropTap = vi.fn();
    render(onBackdropTap);
    const pane = document.querySelector<HTMLElement>("[data-genui-viewer-pane]")!;
    act(() => pane.click());
    expect(onBackdropTap).toHaveBeenCalledOnce();
    tap({ x: 195, y: 350 }, 0);
    tap({ x: 195, y: 350 }, 100);
    drag(
      [0, 1, 2].map((step) => ({ x: 100 + step * 20, y: 350 })),
      1000,
    );
    act(() => pane.click());
    expect(onBackdropTap).toHaveBeenCalledOnce();
  });
});
