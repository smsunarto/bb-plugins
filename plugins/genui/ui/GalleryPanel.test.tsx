// @vitest-environment jsdom
// The gallery page must lay itself out once: the examples on screen at their
// real size in the first frame after the listing lands, never a "Loading…"
// line or a fixed placeholder that the example then replaces, and the
// examples further down holding the height they last settled at.
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import type * as PluginSdkApp from "@get-bb/plugin-sdk/app";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { GalleryPanel, queueMount, UNMEASURED_HEIGHT } from "./GalleryPanel";
import { GALLERY_ORDER } from "./gallery-search";

const { rpc, listing } = vi.hoisted(() => {
  // The pending gallery_list call: a test resolves it when the listing lands.
  const listing: {
    resolve: ((value: unknown) => void) | null;
    reject: ((cause: unknown) => void) | null;
  } = { resolve: null, reject: null };
  const rpc = {
    call: vi.fn((method: string) =>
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
  useRpc: () => rpc,
  useSettings: () => ({ values: { animations: true }, isLoading: false }),
  experimental_Icon: () => <span aria-hidden="true" />,
}));

/** Twelve Metric examples, the order the index shows them in. */
const FILES = [
  "Metric.ui",
  ...Array.from({ length: 11 }, (_, index) => `Metric-v${String(index).padStart(2, "0")}.ui`),
];
const SOURCES = Object.fromEntries(FILES.map((file) => [file, `Metric("Requests", "18.2k")`]));
/** Where the page puts each example: 200px apart from the scroller's top. */
const ENTRY_PITCH = 200;
/** The scroller shows 0–800. */
const VIEW = new DOMRect(0, 0, 720, 800);
const COLUMN = 720;

let container: HTMLDivElement;
let root: Root;
const resizeDeliveries = new Map<Element, (width: number, height: number) => void>();

function deliverColumnWidth(width: number): void {
  act(() => {
    for (const [target, deliver] of resizeDeliveries)
      if (!target.hasAttribute("data-gallery-entry")) deliver(width, 900);
  });
}
async function land(): Promise<void> {
  await act(async () => listing.resolve?.({ names: FILES, sources: SOURCES }));
}
const entries = () => [...container.querySelectorAll<HTMLElement>("[data-gallery-entry]")];
const mounted = (entry: HTMLElement) => entry.querySelector('[role="group"]') !== null;

beforeAll(() => {
  // What an earlier visit at this width left behind; the store reads it on first use.
  localStorage.setItem(
    "bb.genui.gallery-heights",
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
        resizeDeliveries.delete(target);
        this.targets.delete(target);
      }
      disconnect() {
        for (const target of this.targets) resizeDeliveries.delete(target);
        this.targets.clear();
      }
    },
  );
  // jsdom lays nothing out and cannot scroll.
  HTMLElement.prototype.scrollTo = () => {};
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(
    function (this: HTMLElement) {
      if (!this.hasAttribute("data-gallery-entry")) return VIEW;
      const index = entries().indexOf(this);
      return new DOMRect(0, index * ENTRY_PITCH, COLUMN, ENTRY_PITCH);
    },
  );
  rpc.call.mockClear();
  listing.resolve = null;
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  resizeDeliveries.clear();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("the gallery index", () => {
  it("reads every example's source in the one listing call", async () => {
    act(() => root.render(<GalleryPanel subPath="Metric" />));
    await land();
    expect(rpc.call.mock.calls.map(([method]) => method)).not.toContain("gallery_get");
    expect(rpc.call.mock.calls.filter(([method]) => method === "gallery_list")).toHaveLength(1);
    expect(container.textContent).not.toContain("Loading…");
  });

  it("renders the examples on screen in the commit the listing lands in, with no observer report", async () => {
    act(() => root.render(<GalleryPanel subPath="Metric" />));
    deliverColumnWidth(COLUMN);
    await land();
    const shown = entries().map(mounted);
    // 0–800 on screen, plus half a screen below: entries starting at or above 1200px.
    expect(shown).toEqual(
      FILES.map((_, index) => index * ENTRY_PITCH <= VIEW.bottom + VIEW.height / 2),
    );
  });

  it("holds an example not yet mounted at the height it settled at in a column this wide", async () => {
    act(() => root.render(<GalleryPanel subPath="Metric" />));
    deliverColumnWidth(COLUMN);
    await land();
    const byName = new Map(entries().map((entry) => [entry.dataset.galleryEntry, entry]));
    expect(byName.get("Metric-v10")?.style.height).toBe("312px");
    // Measured only at a phone's width: the fallback height.
    expect(byName.get("Metric-v09")?.style.height).toBe(`${UNMEASURED_HEIGHT}px`);
    // A mounted example holds no height of its own.
    expect(byName.get("Metric")?.style.height).toBe("");
  });

  it("remembers a mounted example's settled height for the next visit", async () => {
    act(() => root.render(<GalleryPanel subPath="Metric" />));
    deliverColumnWidth(COLUMN);
    await land();
    vi.useFakeTimers();
    act(() => resizeDeliveries.get(entries()[0])?.(COLUMN, 236));
    act(() => vi.runAllTimers());
    vi.useRealTimers();
    expect(JSON.parse(localStorage.getItem("bb.genui.gallery-heights") ?? "[]")).toContainEqual([
      "Metric.ui",
      [COLUMN, 236],
    ]);
  });
});

describe("the example count", () => {
  it("keeps a three-digit place while the examples are listed, then shows tabular digits", async () => {
    act(() => root.render(<GalleryPanel subPath="" />));
    const placeholder = container.querySelector("[data-gallery-count]");
    expect(placeholder?.getAttribute("aria-hidden")).toBe("true");
    expect(placeholder?.className).toContain("w-[3ch]");
    await land();
    const count = container.querySelector("[data-gallery-count]");
    expect(count?.textContent).toBe(String(FILES.length));
    expect(count?.className).toContain("tabular-nums");
  });

  it("drops the count, rather than holding its place for good, when the examples couldn't be listed", async () => {
    act(() => root.render(<GalleryPanel subPath="" />));
    await act(async () => listing.reject?.(new Error("offline")));
    expect(container.querySelector("[data-gallery-count]")).toBeNull();
    expect(container.textContent).toContain(
      `${GALLERY_ORDER.length} components, each drawn as it is in a reply.`,
    );
  });

  it("counts a component with no example as 0 once the examples are listed", async () => {
    act(() => root.render(<GalleryPanel subPath="Card" />));
    expect(container.querySelector("[data-gallery-count]")?.getAttribute("aria-hidden")).toBe(
      "true",
    );
    await land();
    expect(container.querySelector("[data-gallery-count]")?.textContent).toBe("0");
  });
});

describe("the mount queue", () => {
  it("mounts one waiting example per task, after a frame, in the order they came near", () => {
    vi.useFakeTimers();
    const mounted: string[] = [];
    queueMount(() => mounted.push("a"));
    const leaveB = queueMount(() => mounted.push("b"));
    queueMount(() => mounted.push("c"));
    expect(mounted).toEqual([]);
    vi.advanceTimersToNextFrame();
    vi.advanceTimersByTime(1);
    expect(mounted).toEqual(["a"]);
    // One that scrolled out of range before its turn never mounts.
    leaveB();
    vi.advanceTimersToNextFrame();
    vi.advanceTimersByTime(1);
    expect(mounted).toEqual(["a", "c"]);
    vi.useRealTimers();
  });
});
