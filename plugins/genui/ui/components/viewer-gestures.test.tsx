// @vitest-environment jsdom
// The picture viewer under a finger: swipes page or close from where the
// finger goes and how fast, a finger catches a settling picture, and a zoomed
// pan coasts on its release velocity. Driven by touch events on a laid-out
// 390×700 pane, with animation frames run by hand.
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { UiRuntimeContext, type UiRuntime } from "../runtime";
import { ImageViewer, useViewer, type Viewable } from "./viewer";

vi.mock("@get-bb/plugin-sdk/app", () => ({
  experimental_usePluginId: () => "genui",
  useSettings: () => ({ values: { animations: true }, isLoading: false }),
  experimental_Icon: () => <span aria-hidden="true" />,
}));

const PANE = { width: 390, height: 700 };
const RUNTIME = { openFile: null } as unknown as UiRuntime;
const pictures = (...urls: string[]): Viewable[] =>
  urls.map((url) => ({ url, alt: url, caption: null }));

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

function render(node: ReactNode) {
  root = createRoot(document.body.appendChild(document.createElement("div")));
  act(() =>
    root.render(<UiRuntimeContext.Provider value={RUNTIME}>{node}</UiRuntimeContext.Provider>),
  );
}

/** Every picture in the viewer finishes loading at `width` × `height`. */
function load(width = 1200, height = 800) {
  for (const image of document.querySelectorAll<HTMLImageElement>("[data-genui-viewer] img")) {
    if (image.dataset.loaded !== undefined) continue;
    image.dataset.loaded = "";
    Object.defineProperty(image, "naturalWidth", { value: width });
    Object.defineProperty(image, "naturalHeight", { value: height });
    act(() => image.dispatchEvent(new Event("load")));
  }
}

const picture = () => document.querySelector<HTMLImageElement>("[data-genui-viewer-media] img")!;
const track = () => document.querySelector<HTMLElement>("[data-genui-viewer-track]")!;
const media = () => document.querySelector<HTMLElement>("[data-genui-viewer-media]")!;
const mediaX = () => Number(/translate\(([-\d.e]+)px/.exec(media().style.transform)?.[1]);

type Finger = { readonly x: number; readonly y: number };

/** One touch event of finger 0, at `t` ms. */
function touch(
  type: "touchstart" | "touchmove" | "touchend",
  at: Finger,
  t: number,
  target: Element = picture(),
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
  // The viewer fades in through Web Animations, which jsdom lacks.
  Element.prototype.animate = vi.fn(() => ({ cancel() {} }) as unknown as Animation);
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

describe("swiping between pictures", () => {
  it("pages on a swipe delivered in a single move", () => {
    const onIndex = vi.fn();
    render(
      <ImageViewer
        items={pictures("a.png", "b.png", "c.png")}
        index={0}
        onIndex={onIndex}
        onClose={() => undefined}
      />,
    );
    load();
    drag(
      [
        { x: 320, y: 400 },
        { x: 60, y: 400 },
      ],
      0,
    );
    settle();
    expect(onIndex).toHaveBeenCalledWith(1);
  });

  it("reads a flick's speed from its moves, not from how late the lift arrives", () => {
    const onIndex = vi.fn();
    render(
      <ImageViewer
        items={pictures("a.png", "b.png", "c.png")}
        index={0}
        onIndex={onIndex}
        onClose={() => undefined}
      />,
    );
    load();
    // 15 px every 40 ms (375 px/s), lifted where the last move left the finger 50 ms later.
    touch("touchstart", { x: 280, y: 400 }, 0);
    [265, 250, 235, 220].forEach((x, step) => touch("touchmove", { x, y: 400 }, 40 * (step + 1)));
    touch("touchend", { x: 220, y: 400 }, 210);
    settle();
    expect(onIndex).toHaveBeenCalledWith(1);
  });

  it("stops under a finger that lands on a settling picture, and holds it there", () => {
    const onIndex = vi.fn();
    render(
      <ImageViewer
        items={pictures("a.png", "b.png", "c.png")}
        index={0}
        onIndex={onIndex}
        onClose={() => undefined}
      />,
    );
    load();
    drag(
      [
        { x: 320, y: 400 },
        { x: 290, y: 400 },
        { x: 260, y: 400 },
      ],
      0,
    );
    frame();
    frame();
    const caught = track().style.transform;
    expect(caught).toMatch(/translate3d\(-\d/);
    touch("touchstart", { x: 200, y: 400 }, 100);
    for (let count = 0; count < 30; count++) frame();
    expect(track().style.transform).toBe(caught);
    expect(onIndex).not.toHaveBeenCalled();
  });

  it("catches a picture on its way out after a flick down", () => {
    const onClose = vi.fn();
    render(
      <ImageViewer
        items={pictures("a.png")}
        index={0}
        onIndex={() => undefined}
        onClose={onClose}
      />,
    );
    load();
    drag(
      [
        { x: 200, y: 300 },
        { x: 200, y: 340 },
        { x: 200, y: 380 },
      ],
      0,
    );
    frame();
    const caught = track().style.transform;
    touch("touchstart", { x: 200, y: 420 }, 60);
    for (let count = 0; count < 30; count++) frame();
    expect(track().style.transform).toBe(caught);
    expect(onClose).not.toHaveBeenCalled();
  });

  it("moves on to the next entry when two entries are the same picture, and leaves no track behind", () => {
    function Harness() {
      const { open, viewer } = useViewer(pictures("same.png", "same.png", "other.png"));
      return (
        <>
          <button type="button" onClick={(event) => open(0, event.currentTarget)}>
            open
          </button>
          {viewer}
        </>
      );
    }
    render(<Harness />);
    act(() => document.querySelector<HTMLButtonElement>("button")!.click());
    load();
    expect(document.body.textContent).toContain("1 / 3");
    drag(
      [
        { x: 330, y: 400 },
        { x: 250, y: 400 },
        { x: 170, y: 400 },
        { x: 90, y: 400 },
      ],
      0,
    );
    settle();
    expect(document.body.textContent).toContain("2 / 3");
    expect(document.querySelectorAll("[data-genui-viewer-track]")).toHaveLength(1);
    expect(track().style.transform).toBe("");
  });
});

describe("panning a zoomed picture", () => {
  it("coasts on its release velocity to the edge, whatever rounding the clamp left", () => {
    render(
      <ImageViewer
        items={pictures("wide.png")}
        index={0}
        onIndex={() => undefined}
        onClose={() => undefined}
      />,
    );
    load(1200, 800);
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
});

describe("pictures arriving while one is shown", () => {
  /** A gallery whose entries finish loading in any order: `entries` is what has loaded so far. */
  function Gallery({ entries }: { entries: readonly Viewable[] }) {
    const { open, viewer } = useViewer(entries);
    return (
      <>
        <button type="button" onClick={(event) => open(entries.length - 1, event.currentTarget)}>
          open
        </button>
        {viewer}
      </>
    );
  }
  const shown = () => [
    media().style.transform,
    document.querySelector("dialog")!.getAttribute("aria-label"),
  ];

  function zoomedThenEarlierLoads(loaded: readonly Viewable[], earlier: Viewable) {
    render(<Gallery entries={loaded} />);
    act(() => document.querySelector<HTMLButtonElement>("button")!.click());
    load();
    tap({ x: 195, y: 350 }, 0);
    tap({ x: 195, y: 350 }, 100);
    const before = shown();
    expect(before[0]).toContain("scale(0.8125)");
    act(() =>
      root.render(
        <UiRuntimeContext.Provider value={RUNTIME}>
          <Gallery entries={[earlier, ...loaded]} />
        </UiRuntimeContext.Provider>,
      ),
    );
    return { before, after: shown() };
  }

  it("keeps the shown picture zoomed when an earlier one finishes loading", () => {
    const { before, after } = zoomedThenEarlierLoads(
      [{ id: 1, url: "b.png", alt: "B", caption: "B" }],
      { id: 0, url: "x.png", alt: "X", caption: "X" },
    );
    expect(after).toEqual(before);
  });

  it("keeps the shown entry of a repeated picture when an earlier one finishes loading", () => {
    const { before, after } = zoomedThenEarlierLoads(
      [
        { id: 1, url: "a.png", alt: "A", caption: "A1" },
        { id: 2, url: "a.png", alt: "A", caption: "A2" },
      ],
      { id: 0, url: "x.png", alt: "X", caption: "X" },
    );
    expect(after).toEqual(before);
    expect(after[1]).toBe("A2");
  });
});
