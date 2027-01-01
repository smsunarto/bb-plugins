// @vitest-environment jsdom
import { act, useSyncExternalStore } from "react";
import { createRoot, type Root } from "react-dom/client";
import type { PluginSettingsState } from "@get-bb/plugin-sdk/app";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

/** The plugin's settings as BB serves them: a store its subscribers re-render from, like BB's query. */
const settings = vi.hoisted(() => {
  let state: PluginSettingsState = { values: undefined, isLoading: true };
  const listeners = new Set<() => void>();
  return {
    get: () => state,
    set(next: PluginSettingsState) {
      state = next;
      for (const listener of listeners) listener();
    },
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
});
vi.mock("@get-bb/plugin-sdk/app", () => ({
  useSettings: () => useSyncExternalStore(settings.subscribe, settings.get),
}));

const LOADING: PluginSettingsState = { values: undefined, isLoading: true };
const ON: PluginSettingsState = {
  values: { animations: true, webLookups: true },
  isLoading: false,
};
const OFF: PluginSettingsState = {
  values: { animations: false, webLookups: true },
  isLoading: false,
};

type Motion = typeof import("./motion");

/** motion.ts as a fresh page loads it: the system's setting and localStorage are read at load. */
async function load(systemReduced = false): Promise<Motion> {
  vi.stubGlobal("matchMedia", (media: string) => ({
    media,
    matches: systemReduced,
    addEventListener() {},
    removeEventListener() {},
  }));
  vi.resetModules();
  return import("./motion");
}

// jsdom has no Web Animations; an entrance that plays is recorded here.
const animate = vi.fn((_frames?: Keyframe[], _options?: KeyframeAnimationOptions) => ({
  cancel() {},
  playState: "running",
}));
let container: HTMLDivElement;
let root: Root;

/** A block's root and one element that enters; a new `key` mounts it again. */
function mount(motion: Motion, key: string): HTMLElement {
  function Entering() {
    const ref = motion.useEntrance<HTMLParagraphElement>(motion.FADE);
    return <p ref={ref}>Hello</p>;
  }
  function Block() {
    return (
      <div data-testid="block" {...motion.useMotionScope()}>
        <Entering />
      </div>
    );
  }
  act(() => root.render(<Block key={key} />));
  return container.querySelector<HTMLElement>('[data-testid="block"]')!;
}

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("CSS", { supports: () => false });
  animate.mockClear();
  Object.defineProperty(Element.prototype, "animate", { configurable: true, value: animate });
  localStorage.clear();
  settings.set(LOADING);
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
  Reflect.deleteProperty(Element.prototype, "animate");
  vi.unstubAllGlobals();
});

describe("the Animations setting", () => {
  it("plays entrances while it is on, and holds still from the moment it is turned off", async () => {
    const motion = await load();
    settings.set(ON);
    const block = mount(motion, "first");
    expect(animate).toHaveBeenCalledTimes(1);
    expect(block.hasAttribute("data-genui-motion")).toBe(false);
    expect(motion.reducedMotion()).toBe(false);

    act(() => settings.set(OFF));
    expect(block.getAttribute("data-genui-motion")).toBe("off");
    expect(motion.reducedMotion()).toBe(true);
    mount(motion, "second");
    expect(animate).toHaveBeenCalledTimes(1);
  });

  it("stays off on the next page until BB answers, then follows the answer", async () => {
    settings.set(OFF);
    mount(await load(), "first");
    act(() => root.unmount());
    root = createRoot(container);

    settings.set(LOADING);
    const motion = await load();
    expect(motion.reducedMotion()).toBe(true);
    const block = mount(motion, "next page");
    expect(block.getAttribute("data-genui-motion")).toBe("off");
    expect(animate).not.toHaveBeenCalled();

    act(() => settings.set(ON));
    expect(block.hasAttribute("data-genui-motion")).toBe(false);
    expect(motion.reducedMotion()).toBe(false);
    expect((await load()).reducedMotion()).toBe(false);
  });

  it("leaves the system's reduced-motion setting in charge while it is on", async () => {
    const motion = await load(true);
    settings.set(ON);
    const block = mount(motion, "first");
    expect(motion.reducedMotion()).toBe(true);
    expect(animate).not.toHaveBeenCalled();
    // CSS follows the system through motion-reduce: variants; the mark is only for the setting.
    expect(block.hasAttribute("data-genui-motion")).toBe(false);
  });
});

describe("height changes", () => {
  it("seeds from observed size and animates only input within its interaction scope", async () => {
    vi.stubGlobal("CSS", { supports: () => true });
    const callbacks: { target: Element; deliver: (height: number) => void }[] = [];
    vi.stubGlobal(
      "ResizeObserver",
      class implements ResizeObserver {
        constructor(readonly callback: ResizeObserverCallback) {}
        observe(target: Element) {
          callbacks.push({
            target,
            deliver: (height) => {
              const size = { inlineSize: 400, blockSize: height };
              this.callback(
                [
                  {
                    target,
                    borderBoxSize: [size],
                    contentBoxSize: [size],
                    devicePixelContentBoxSize: [size],
                    contentRect: new DOMRect(0, 0, 400, height),
                  },
                ],
                this,
              );
            },
          });
        }
        unobserve() {}
        disconnect() {}
      },
    );
    settings.set(ON);
    const motion = await load();
    const { useRef } = await import("react");
    function Panel() {
      const scope = useRef<HTMLDivElement>(null);
      const { outer, inner } = motion.useSmoothHeight<HTMLDivElement, HTMLDivElement>(scope);
      return (
        <div ref={scope} {...motion.useMotionScope()}>
          <button>Tab</button>
          <div ref={outer} data-panel="">
            <div ref={inner}>Content</div>
          </div>
        </div>
      );
    }
    const read = vi
      .spyOn(Element.prototype, "getBoundingClientRect")
      .mockReturnValue(new DOMRect(0, 0, 400, 200));
    act(() => root.render(<Panel />));
    expect(read).not.toHaveBeenCalled();
    const deliver = callbacks[0]!.deliver;
    act(() => deliver(100));
    expect(animate).not.toHaveBeenCalled();
    document.body.dispatchEvent(new Event("pointerdown", { bubbles: true }));
    act(() => deliver(150));
    expect(animate).not.toHaveBeenCalled();
    container.querySelector("button")!.dispatchEvent(new Event("pointerdown", { bubbles: true }));
    act(() => deliver(200));
    expect(animate).toHaveBeenCalledTimes(1);
    expect(animate.mock.calls[0]?.[0]).toEqual([
      { height: "150px", overflowY: "clip" },
      { height: "auto", overflowY: "clip" },
    ]);
    read.mockReturnValue(new DOMRect(0, 0, 400, 175));
    container
      .querySelector("button")!
      .dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }));
    act(() => deliver(250));
    expect(animate).toHaveBeenCalledTimes(2);
    expect(animate.mock.calls[1]?.[0]?.[0]).toEqual({ height: "175px", overflowY: "clip" });
    act(() => settings.set(OFF));
    act(() => deliver(300));
    expect(animate).toHaveBeenCalledTimes(2);
    read.mockRestore();
  });
});

describe("entrances", () => {
  it("each stay inside the 250 ms UI budget", async () => {
    const motion = await load();
    expect(motion.FADE.duration).toBeLessThanOrEqual(250);
    expect(motion.RISE.duration).toBeLessThanOrEqual(250);
  });

  it("grows horizontal bars and masks from scaleX(0) to scaleX(1)", async () => {
    const motion = await load();
    expect(motion.GROW_X).toEqual({
      keyframes: [{ transform: "scaleX(0)" }, { transform: "scaleX(1)" }],
      duration: motion.CHART_DRAW_MS,
    });
  });
});

describe("springs", () => {
  it("start where the picture is drawn at the finger's velocity, and land without overshooting", async () => {
    const { springAt } = await load();
    const axis = { from: 0, to: 300, velocity: 1200 };
    const start = springAt(axis, 0.3, 0);
    expect(start.value).toBeCloseTo(0, 9);
    expect(start.velocity).toBeCloseTo(1200, 9);
    let previous = 0;
    for (let t = 0.01; t < 1; t += 0.01) {
      const { value } = springAt(axis, 0.3, t);
      expect(value).toBeGreaterThanOrEqual(previous - 1e-9);
      expect(value).toBeLessThanOrEqual(300 + 1e-9);
      previous = value;
    }
    expect(springAt(axis, 0.3, 1).value).toBeCloseTo(300, 0);
  });

  it("run frame by frame to rest, and stop where they are when asked, even from a frame", async () => {
    const { springTo } = await load();
    const frames: FrameRequestCallback[] = [];
    vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) =>
      frames.push(callback),
    );
    vi.stubGlobal("cancelAnimationFrame", () => undefined);
    const run = (now: number) => frames.shift()?.(now);
    const drawn: number[] = [];
    const done = vi.fn();
    const begin = performance.now();
    springTo([{ from: 0, to: 100, velocity: 0 }], 0.3, ([x = 0]) => drawn.push(x), done);
    for (let step = 1; step <= 120 && frames.length > 0; step++) run(begin + step * 16);
    expect(drawn.at(-1)).toBe(100);
    expect(done).toHaveBeenCalledOnce();

    let stop = () => {};
    const leaving = vi.fn();
    stop = springTo(
      [{ from: 0, to: 100, velocity: 0 }],
      0.3,
      ([x = 0]) => {
        if (x > 50) stop();
      },
      leaving,
    );
    for (let step = 1; step <= 120 && frames.length > 0; step++) run(begin + step * 16);
    expect(frames).toHaveLength(0);
    expect(leaving).not.toHaveBeenCalled();
  });
});
