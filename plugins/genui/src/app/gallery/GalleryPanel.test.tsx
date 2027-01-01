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
  queueMount,
  reservedEntryHeight,
  shippedSize,
  UNMEASURED_HEIGHT,
  type GalleryLayout,
} from "./galleryLayout";
import { storedHeight } from "../block/reservedHeight";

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

  it("stops shimmering once the sources land, mounted or not", async () => {
    act(() => root.render(<GalleryPanel subPath="Metric" />));
    await land();
    expect(container.querySelector("[data-gallery-placeholder]")).toBeNull();
  });

  it("shows a variant's own header from its address", () => {
    act(() => root.render(<GalleryPanel subPath="Metric-v01" />));
    // The index's sentence and group chips are not drawn first.
    expect(container.textContent).not.toContain("components,");
    expect(entries().map((item) => item.dataset.galleryEntry)).toEqual(["Metric-v01"]);
  });

  it("counts the examples in tabular digits that the listing leaves unchanged", async () => {
    act(() => root.render(<GalleryPanel subPath="" />));
    const before = container.querySelector("[data-gallery-count]")?.outerHTML;
    expect(before).toContain(`>${FILES.length}<`);
    expect(before).toContain("tabular-nums");
    await land();
    expect(container.querySelector("[data-gallery-count]")?.outerHTML).toBe(before);
  });
});

describe("the listing", () => {
  it("asks once for the sources the route shows, and never per example", async () => {
    for (const [subPath, scope] of [
      ["", ""],
      ["Metric", "Metric"],
      ["Metric-v01", "Metric-v01"],
    ]) {
      rpc.call.mockClear();
      act(() => root.render(<GalleryPanel key={subPath} subPath={subPath} />));
      await land();
      expect(listCalls().map(([, input]) => input)).toEqual([{ scope }]);
    }
    expect(rpc.call.mock.calls.map(([method]) => method)).not.toContain("gallery_get");
  });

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

  it("renders the examples on screen in the commit it lands in, reading none past them", async () => {
    act(() => root.render(<GalleryPanel subPath="Metric" />));
    entryReads = [];
    await land();
    // 0–800 on screen, plus half a screen below: entries starting at or above 1200px; the pass stops at the first below.
    expect(entries().map(mounted)).toEqual(
      FILES.map((_, index) => index * ENTRY_PITCH <= VIEW.bottom + VIEW.height / 2),
    );
    expect(Math.max(...entryReads)).toBe(7);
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

  it("shows an example it couldn't read as unread after a reload, not its old source", async () => {
    act(() => root.render(<GalleryPanel subPath="Metric" />));
    await land();
    expect(entry("Metric-v02").textContent).not.toContain("Couldn't read");
    act(() =>
      container
        .querySelector<HTMLButtonElement>('button[aria-label="Reload the examples"]')!
        .click(),
    );
    // Listed, but its read failed.
    await land(without("Metric-v02.ui"));
    expect(entry("Metric-v02").textContent).toContain("Couldn't read Metric-v02.ui");
    expect(mounted(entry("Metric-v02"))).toBe(false);
    expect(entry("Metric-v03").textContent).not.toContain("Couldn't read");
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

  it("keeps the examples drawn while a reload lists them again", async () => {
    act(() => root.render(<GalleryPanel subPath="Metric" />));
    await land();
    const reload = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Reload the examples"]',
    )!;
    act(() => reload.click());
    expect(listCalls()).toHaveLength(2);
    expect(container.textContent).not.toContain("Couldn't read");
    expect(mounted(entry("Metric"))).toBe(true);
    await land();
    expect(mounted(entry("Metric"))).toBe(true);
  });

  it("shimmers again while a reload runs after a failure", async () => {
    act(() => root.render(<GalleryPanel subPath="Metric" />));
    await act(async () => listing.reject?.(new Error("offline")));
    expect(container.textContent).toContain("Couldn't list the examples: offline");
    act(() =>
      container
        .querySelector<HTMLButtonElement>('button[aria-label="Reload the examples"]')!
        .click(),
    );
    expect(container.textContent).not.toContain("Couldn't list the examples");
    expect(entries()).toHaveLength(FILES.length);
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

  it("shows a failure only on the route it failed for", async () => {
    act(() => root.render(<GalleryPanel subPath="Metric-v01" />));
    await act(async () => listing.reject?.(new Error("probe error")));
    expect(container.textContent).toContain("Couldn't list the examples: probe error");
    // On to the component while its own listing is on the way: its examples are pending, not failed.
    act(() => root.render(<GalleryPanel subPath="Metric" />));
    expect(container.textContent).not.toContain("probe error");
    expect(entries()).toHaveLength(FILES.length);
    await land();
    expect(mounted(entry("Metric"))).toBe(true);
  });
});

describe("reserved sizes", () => {
  it("holds a height measured in this browser at this width over the shipped one", async () => {
    act(() => root.render(<GalleryPanel subPath="Metric" />));
    await land();
    expect(entry("Metric-v10").style.height).toBe("312px");
    // Measured here only at a phone's width: the shipped size at this one.
    expect(entry("Metric-v09").style.height).toBe(`${200 + 10}px`);
    // A mounted example holds no height of its own.
    expect(entry("Metric").style.height).toBe("");
  });

  it("holds the rendered UI at its shipped size while what it loads arrives", async () => {
    act(() => root.render(<GalleryPanel subPath="Metric" />));
    await land();
    expect(storedHeight(`${GALLERY_BLOCK_PREFIX}Metric.ui`, COLUMN)).toBe(150);
  });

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

  it("drops heights saved under the retired keys", async () => {
    expect(reservedEntryHeight("Metric-v01.ui", COLUMN)).not.toBe(999);
    expect(localStorage.getItem("bb.genui.gallery-heights")).toBeNull();
    expect(localStorage.getItem("bb.genui.gallery-heights.v2")).toBeNull();
    const block = `${GALLERY_BLOCK_PREFIX}Metric-v04.ui`;
    expect(storedHeight(block, COLUMN)).not.toBe(999);
    expect(localStorage.getItem(block)).toBe(JSON.stringify({ query: "draft" }));
    // The earlier build's block: its state and its expanded height are gone; the shipped size holds instead.
    expect(localStorage.getItem("bb.genui.gallery:Metric-v02.ui")).toBeNull();
    expect(storedHeight("bb.genui.gallery:Metric-v02.ui")).toBeNull();
    act(() => root.render(<GalleryPanel subPath="Metric" />));
    await land();
    expect(storedHeight(`${GALLERY_BLOCK_PREFIX}Metric-v02.ui`, COLUMN)).toBe(150);
  });

  it("holds the diagram separately from the rest of its card", () => {
    const measured = {
      widths: [300, 500],
      entries: { diagram: { hash: "diagram", sizes: [360, 280, 440, 360], drawing: [130, 210] } },
    };
    expect(shippedSize("diagram", 400, measured)).toEqual({ entry: 400, block: 320, drawing: 170 });
    expect(shippedSize("diagram", 200, measured)?.drawing).toBe(130);
    expect(shippedSize("diagram", 600, measured)?.drawing).toBe(210);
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

  it("mounts one waiting example per task, after a frame, in the order they came near", () => {
    vi.useFakeTimers();
    const done: string[] = [];
    queueMount(() => done.push("a"));
    const leaveB = queueMount(() => done.push("b"));
    queueMount(() => done.push("c"));
    expect(done).toEqual([]);
    vi.advanceTimersToNextFrame();
    vi.advanceTimersByTime(1);
    expect(done).toEqual(["a"]);
    // One that scrolled out of range before its turn never mounts.
    leaveB();
    vi.advanceTimersToNextFrame();
    vi.advanceTimersByTime(1);
    expect(done).toEqual(["a", "c"]);
    vi.useRealTimers();
  });

  it("mounts examples on screen before those only coming near", () => {
    vi.useFakeTimers();
    const done: string[] = [];
    queueMount(() => done.push("near"));
    queueMount(() => done.push("seen"), true);
    for (let turn = 0; turn < 2; turn += 1) {
      vi.advanceTimersToNextFrame();
      vi.advanceTimersByTime(1);
    }
    expect(done).toEqual(["seen", "near"]);
    vi.useRealTimers();
  });
});
