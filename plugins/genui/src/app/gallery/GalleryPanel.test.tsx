// @vitest-environment jsdom
// The gallery page must lay itself out once, a first visit included: every
// example at its measured size from the first frame (before the server lists
// anything), the examples on screen rendered in the commit their sources land
// in, and nothing it shows changing size when the listing answers.
import { act, lazy } from "react";
import { createRoot, type Root } from "react-dom/client";
import type * as PluginSdkApp from "@get-bb/plugin-sdk/app";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { GalleryPanel } from "./GalleryPanel";
import {
  GALLERY_BLOCK_PREFIX,
  GALLERY_HEIGHTS_KEY,
  shippedSize,
  UNMEASURED_HEIGHT,
  type GalleryLayout,
} from "./galleryLayout";

/** Twelve Metric examples, the order the page shows them in. */
const FILES = vi.hoisted(() => [
  "Metric.ui",
  ...Array.from({ length: 11 }, (_, index) => `Metric-v${String(index).padStart(2, "0")}.ui`),
]);
/** The bundle's measurements: at 720px entry i is 200 + i tall with a 150px UI; at 350px, 300 + i and 250. */
const LAYOUT = vi.hoisted((): GalleryLayout => ({
  widths: [350, 720],
  entries: Object.fromEntries(
    FILES.map((file, index) => [file, { hash: "x", sizes: [300 + index, 250, 200 + index, 150] }]),
  ),
}));
vi.mock("./UsagePanel", () => ({ UsagePanel: () => <p>Usage numbers</p> }));
vi.mock("./galleryLayout.generated", () => ({ GALLERY_LAYOUT: LAYOUT }));

const { rpc, listing } = vi.hoisted(() => {
  // The pending gallery_list call: a test settles it when the listing lands.
  const listing: {
    resolve: ((value: unknown) => void) | null;
    reject: ((cause: unknown) => void) | null;
  } = { resolve: null, reject: null };
  const rpc = {
    call: vi.fn((method: string, _input?: unknown) =>
      method === "gallery_list"
        ? new Promise((resolve, reject) => {
            listing.resolve = resolve;
            listing.reject = reject;
          })
        : Promise.resolve({ ok: false, error: "not here" }),
    ),
  };
  return { rpc, listing };
});

vi.mock("@get-bb/plugin-sdk/app", async (importOriginal) => ({
  ...(await importOriginal<typeof PluginSdkApp>()),
  useComposers: () => [],
  useSdk: () => ({ subscribe: () => () => {} }),
  useBbNavigate: () => ({ toPluginPanel: () => {} }),
  experimental_lazy: lazy,
  useRpc: () => rpc,
  useSettings: () => ({ values: { animations: true }, isLoading: false }),
  experimental_Icon: () => <span aria-hidden="true" />,
}));

const SOURCES = Object.fromEntries(FILES.map((file) => [file, `Metric("Requests", "18.2k")`]));
/** Where the page puts each example: 200px apart from the scroller's top. */
const ENTRY_PITCH = 200;
/** The scroller shows 0–800. */
const VIEW = new DOMRect(0, 0, 720, 800);
const COLUMN = 720;

let container: HTMLDivElement;
let root: Root;
/** Indexes of the entries whose rects were read, in order. */
let entryReads: number[] = [];
/** How far the scroller is scrolled. */
let scrolled = 0;
const resizeDeliveries = new Map<Element, (width: number, height: number) => void>();
const entryObservers = new Map<Element, ResizeObserver>();

async function land(sources: Record<string, string> = SOURCES): Promise<void> {
  await act(async () => listing.resolve?.({ names: FILES, sources }));
}
const without = (...files: string[]) =>
  Object.fromEntries(Object.entries(SOURCES).filter(([file]) => !files.includes(file)));
const entries = () => [...container.querySelectorAll<HTMLElement>("[data-gallery-entry]")];
const entry = (name: string) => entries().find((item) => item.dataset.galleryEntry === name)!;
const mounted = (item: HTMLElement) => item.querySelector('[role="group"]') !== null;
const listCalls = () => rpc.call.mock.calls.filter(([method]) => method === "gallery_list");

beforeAll(() => {
  // What an earlier visit left behind: Metric-v10 at this width, Metric-v09 only at a phone's.
  // A height the first build saved with Source open, under the key it used.
  localStorage.setItem(
    "bb.genui.gallery-heights",
    JSON.stringify([["Metric-v01.ui", [COLUMN, 999]]]),
  );
  // An earlier build's block: a Details left open, saved at its expanded height.
  localStorage.setItem("bb.genui.gallery:Metric-v02.ui", JSON.stringify({ open: true }));
  localStorage.setItem(
    "bb.genui.gallery-heights.v2",
    JSON.stringify([["Metric-v04.ui", [COLUMN, 999]]]),
  );
  localStorage.setItem(`${GALLERY_BLOCK_PREFIX}Metric-v04.ui`, JSON.stringify({ query: "draft" }));
  localStorage.setItem(
    "bb.genui.heights",
    JSON.stringify([
      ["bb.genui.gallery:Metric-v02.ui", [COLUMN, 261]],
      [`${GALLERY_BLOCK_PREFIX}Metric-v04.ui`, [COLUMN, 999]],
    ]),
  );
  localStorage.setItem(
    GALLERY_HEIGHTS_KEY,
    JSON.stringify([
      ["Metric-v10.ui", [COLUMN, 312]],
      ["Metric-v09.ui", [390, 280]],
    ]),
  );
});

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("matchMedia", () => ({
    matches: false,
    addEventListener() {},
    removeEventListener() {},
  }));
  vi.stubGlobal("CSS", { supports: () => false, escape: (value: string) => value });
  // No intersection is ever reported: only the pre-paint pass can mount an example.
  vi.stubGlobal(
    "IntersectionObserver",
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
      takeRecords() {
        return [];
      }
    },
  );
  vi.stubGlobal(
    "ResizeObserver",
    class implements ResizeObserver {
      private targets = new Set<Element>();
      constructor(readonly callback: ResizeObserverCallback) {}
      observe(target: Element) {
        this.targets.add(target);
        if (target.hasAttribute("data-gallery-entry")) entryObservers.set(target, this);
        resizeDeliveries.set(target, (width, height) => {
          const size = { inlineSize: width, blockSize: height };
          this.callback(
            [
              {
                target,
                borderBoxSize: [size],
                contentBoxSize: [size],
                devicePixelContentBoxSize: [size],
                contentRect: new DOMRect(0, 0, width, height),
              },
            ],
            this,
          );
        });
      }
      unobserve(target: Element) {
        entryObservers.delete(target);
        resizeDeliveries.delete(target);
        this.targets.delete(target);
      }
      disconnect() {
        for (const target of this.targets) entryObservers.delete(target);
        for (const target of this.targets) resizeDeliveries.delete(target);
        this.targets.clear();
      }
    },
  );
  // jsdom lays nothing out and cannot scroll: the body is COLUMN wide, entries ENTRY_PITCH apart.
  HTMLElement.prototype.scrollTo = () => {};
  vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockImplementation(function (
    this: HTMLElement,
  ) {
    return this.hasAttribute("data-gallery-body") ? COLUMN : 0;
  });
  entryReads = [];
  scrolled = 0;
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (
    this: HTMLElement,
  ) {
    if (!this.hasAttribute("data-gallery-entry")) return VIEW;
    const index = entries().indexOf(this);
    entryReads.push(index);
    return new DOMRect(0, index * ENTRY_PITCH - scrolled, COLUMN, ENTRY_PITCH);
  });
  rpc.call.mockClear();
  listing.resolve = null;
  listing.reject = null;
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  resizeDeliveries.clear();
  entryObservers.clear();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("before the listing lands", () => {
  it("lays every example out at its measured size, with no loading line", () => {
    act(() => root.render(<GalleryPanel subPath="Metric" />));
    expect(entries().map((item) => item.dataset.galleryEntry)).toEqual(
      FILES.map((file) => file.replace(/\.ui$/, "")),
    );
    expect(entry("Metric-v03").style.height).toBe(`${200 + 4}px`);
    expect(container.textContent).not.toContain("Loading");
    // Each box shimmers while its source is on the way, and only then.
    expect(entry("Metric-v03").querySelector("[data-gallery-placeholder]")).not.toBeNull();
  });
});

describe("the listing", () => {
  it("lists nothing on the Usage page, whichever group it shows", async () => {
    rpc.call.mockClear();
    act(() => root.render(<GalleryPanel subPath="usage" />));
    await vi.waitFor(() => expect(container.textContent).toContain("Usage numbers"));
    act(() => root.render(<GalleryPanel subPath="usage/Inputs" />));
    act(() => root.render(<GalleryPanel subPath="usage" />));
    expect(listCalls()).toEqual([]);
    act(() => root.render(<GalleryPanel subPath="Metric" />));
    expect(listCalls()).toEqual([["gallery_list", { scope: "Metric" }]]);
  });

  it("finds the examples on screen without reading every one above them", async () => {
    // Scrolled to the bottom: entries 8–11 fill the screen; 7 ends at its top.
    scrolled = FILES.length * ENTRY_PITCH - VIEW.height;
    act(() => root.render(<GalleryPanel subPath="Metric" />));
    entryReads = [];
    await land();
    expect(entries().map(mounted)).toEqual(FILES.map((_, index) => index >= 7));
    // A binary search: a few reads above the screen, not all seven.
    expect(entryReads.filter((index) => index < 7).length).toBeLessThanOrEqual(
      Math.ceil(Math.log2(FILES.length)),
    );
    // The same on a reload there.
    act(() =>
      container
        .querySelector<HTMLButtonElement>('button[aria-label="Reload the examples"]')!
        .click(),
    );
    entryReads = [];
    await land();
    expect(entryReads.filter((index) => index < 7).length).toBeLessThanOrEqual(
      Math.ceil(Math.log2(FILES.length)),
    );
  });

  it("holds another route's unread examples as pending until its own listing lands", async () => {
    // A listing that read Metric-v05 and failed, so nothing holds its source.
    act(() => root.render(<GalleryPanel subPath="Metric-v05" />));
    await land(without("Metric-v05.ui"));
    act(() => root.render(<GalleryPanel subPath="Metric-v01" />));
    await land({ "Metric-v01.ui": SOURCES["Metric-v01.ui"] });
    // On to the component: Metric-v05's source is on the way, not missing.
    act(() => root.render(<GalleryPanel subPath="Metric" />));
    expect(container.textContent).not.toContain("Couldn't read");
    expect(entry("Metric-v05").querySelector("[data-gallery-placeholder]")).not.toBeNull();
    await land();
    expect(mounted(entry("Metric-v05"))).toBe(true);
  });

  it("calls an example missing only once the server has listed", async () => {
    act(() => root.render(<GalleryPanel subPath="Brandnew" />));
    expect(container.textContent).not.toContain("No component or example named");
    expect(container.querySelector('[aria-label="Loading the example"]')).not.toBeNull();
    await land();
    expect(container.textContent).toContain("No component or example named Brandnew");
  });

  it("says so when it fails", async () => {
    act(() => root.render(<GalleryPanel subPath="" />));
    await act(async () => listing.reject?.(new Error("offline")));
    expect(container.textContent).toContain("Couldn't list the examples: offline");
  });
});

describe("reserved sizes", () => {
  it("holds a failed sample past the height timeout and retries just that example", async () => {
    vi.useFakeTimers();
    try {
      act(() => root.render(<GalleryPanel subPath="Metric" />));
      await land({ ...SOURCES, "Metric-v03.ui": 'Metric("Orders", Load("data/orders.json"))' });
      const example = entry("Metric-v03");
      const retry = [...example.querySelectorAll("button")].find(
        (button) => button.textContent === "Retry",
      );
      const neighbour = entry("Metric").querySelector('[role="group"]');
      const box = example.querySelector<HTMLElement>('[style*="min-height"]')!;
      expect(retry).toBeDefined();
      expect(box.style.minHeight).toBe("150px");
      act(() => resizeDeliveries.get(box.firstElementChild!)?.(COLUMN, 90));
      act(() => vi.advanceTimersByTime(5000));
      expect(box.style.minHeight).toBe("150px");
      rpc.call.mockResolvedValueOnce({ ok: true, value: "7.8k" });
      await act(async () => retry!.click());
      expect(example.textContent).toContain("7.8k");
      expect(example.textContent).not.toContain("Retry");
      expect(entry("Metric").querySelector('[role="group"]')).toBe(neighbour);
      expect(listCalls()).toHaveLength(1);
      expect(rpc.call.mock.calls.filter(([method]) => method === "gallery_data")).toHaveLength(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("remembers a settled height only until the example is touched", async () => {
    act(() => root.render(<GalleryPanel subPath="Metric" />));
    await land();
    vi.useFakeTimers();
    act(() => resizeDeliveries.get(entry("Metric"))?.(COLUMN, 236));
    // Opening Source (any press inside) makes later sizes the reader's, not the example's.
    act(() => entry("Metric-v00").dispatchEvent(new Event("pointerdown", { bubbles: true })));
    act(() => resizeDeliveries.get(entry("Metric-v00"))?.(COLUMN, 480));
    // A click alone (a screen reader's activation) counts too.
    act(() => entry("Metric-v01").dispatchEvent(new Event("click", { bubbles: true })));
    act(() => resizeDeliveries.get(entry("Metric-v01"))?.(COLUMN, 480));
    act(() => vi.runAllTimers());
    vi.useRealTimers();
    const saved = JSON.parse(localStorage.getItem(GALLERY_HEIGHTS_KEY) ?? "[]") as [
      string,
      [number, number],
    ][];
    expect(saved).toContainEqual(["Metric.ui", [COLUMN, 236]]);
    expect(saved.find(([file]) => file === "Metric-v00.ui")).toBeUndefined();
    expect(saved.find(([file]) => file === "Metric-v01.ui")).toBeUndefined();
  });

  it("interpolates the shipped size between measured widths and clamps outside them", () => {
    expect(shippedSize("Metric.ui", 535, LAYOUT)).toEqual({ entry: 250, block: 200 });
    expect(shippedSize("Metric.ui", 200, LAYOUT)).toEqual({ entry: 300, block: 250 });
    expect(shippedSize("Metric.ui", 900, LAYOUT)).toEqual({ entry: 200, block: 150 });
    expect(shippedSize("Nothing.ui", 720, LAYOUT)).toBeNull();
    expect(UNMEASURED_HEIGHT).toBe(160);
  });
});

describe("the mount queue", () => {
  it("shares each visibility margin, cancels individual entries and releases both observers", async () => {
    const observers: Watch[] = [];
    class Watch {
      readonly targets = new Set<Element>();
      readonly disconnect = vi.fn(() => this.targets.clear());
      constructor(
        readonly callback: IntersectionObserverCallback,
        readonly options: IntersectionObserverInit,
      ) {
        observers.push(this);
      }
      observe(element: Element) {
        this.targets.add(element);
      }
      unobserve(element: Element) {
        this.targets.delete(element);
      }
      deliver(...entries: [Element, boolean][]) {
        this.callback(
          entries.map(
            ([target, isIntersecting]) => ({ target, isIntersecting }) as IntersectionObserverEntry,
          ),
          this as never,
        );
      }
    }
    vi.stubGlobal("IntersectionObserver", Watch);
    act(() => root.render(<GalleryPanel subPath="Metric" />));
    const watchers = observers.filter(({ targets }) => targets.has(entry("Metric-v10")));
    expect(watchers).toHaveLength(2);
    expect(watchers.map(({ targets }) => targets.size)).toEqual([FILES.length, FILES.length]);
    await land();
    expect(entryObservers.size).toBeGreaterThan(1);
    expect(new Set(entryObservers.values()).size).toBe(1);
    const visible = watchers.find(({ options }) => options.rootMargin === "0px")!;
    const near = watchers.find(({ options }) => options.rootMargin === "1200px 0px")!;
    const a = entry("Metric-v08");
    const b = entry("Metric-v09");
    const c = entry("Metric-v10");
    vi.useFakeTimers();
    const step = () =>
      act(() => {
        vi.advanceTimersToNextFrame();
        vi.advanceTimersByTime(1);
      });
    try {
      act(() => {
        near.deliver([a, true], [b, true], [c, true]);
        visible.deliver([b, true], [c, true]);
        visible.deliver([b, false]);
        near.deliver([b, false]);
      });
      step();
      expect([mounted(a), mounted(b), mounted(c)]).toEqual([false, false, true]);
      expect(near.targets.has(c)).toBe(false);
      expect(visible.targets.has(a)).toBe(true);
      step();
      expect([mounted(a), mounted(b), mounted(c)]).toEqual([true, false, true]);
      act(() => root.render(null));
      expect(entryObservers.size).toBe(0);
      step();
      for (const watcher of watchers) expect(watcher.disconnect).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });
});
