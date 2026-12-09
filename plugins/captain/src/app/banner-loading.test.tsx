// @vitest-environment jsdom
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { act, cleanup, render as rtlRender, waitFor } from "@testing-library/react";
import ts from "typescript";
import { afterEach, expect, test, vi } from "vitest";
import { renderSlot } from "@get-bb/plugin-sdk/testing/app";
import type { NoteItem, QueueItem } from "../contract/queue.ts";
import { captainContract } from "../contract/rpc.ts";
import {
  BANNER_REVEAL_DURATION_MS,
  BANNER_REVEAL_EASING,
  BannerLoadingPlaceholder,
} from "./banner-loading.tsx";
import {
  CAPTAIN,
  EMPTY_TASKS,
  deferred,
  loadCaptainSlots,
  makeAsk,
  makeNote,
} from "../../test/app-fixtures.ts";

const { banner, crewModels, captainIcons } = await loadCaptainSlots();
const NOW = Date.now();
const layoutKey = (captain = CAPTAIN) => `captain:banner-layout:${captain}`;
const seedLayout = (
  layout: { askCount: number; height: number; hasHeader: boolean },
  captain = CAPTAIN,
) => window.localStorage.setItem(layoutKey(captain), JSON.stringify(layout));

const decision: QueueItem = makeAsk({ since: NOW - 5 * 60_000 });
const sampleNote: NoteItem = makeNote({
  text: "Only note in queue",
  detail: "Notes loaded last.",
  since: NOW - 2 * 60_000,
});

const restores: (() => void)[] = [];

function mountBanner(threadId: string, rpc: Record<string, unknown>, bare = false) {
  return renderSlot(banner as never, {} as never, {
    experimental_rpcContract: captainContract,
    pluginId: "captain",
    composer: { scope: { kind: "thread", threadId } },
    experimental_panel: { openTab: () => true },
    rpc: (bare
      ? rpc
      : {
          captains: () => ({ ids: [CAPTAIN] }),
          asks: () => ({ items: [] }),
          crew: () => ({ items: [] }),
          notes: () => ({ items: [] }),
          activeTasks: () => EMPTY_TASKS,
          ...rpc,
        }) as never,
  });
}

function installResizeObserver(heightFor: (target: Element) => number) {
  const original = globalThis.ResizeObserver;
  globalThis.ResizeObserver = class {
    readonly #cb: ResizeObserverCallback;
    constructor(cb: ResizeObserverCallback) {
      this.#cb = cb;
    }
    observe(target: Element) {
      const h = heightFor(target);
      this.#cb(
        [
          {
            target,
            borderBoxSize: [{ blockSize: h, inlineSize: 728 }],
            contentRect: { height: h, width: 728 },
          } as unknown as ResizeObserverEntry,
        ],
        this as unknown as ResizeObserver,
      );
    }
    unobserve() {}
    disconnect() {}
  } as unknown as typeof ResizeObserver;
  restores.push(() => {
    globalThis.ResizeObserver = original;
  });
}

function mockLayout(options: {
  reduced?: boolean;
  rectHeight?: (el: Element) => number;
  observerHeight: (el: Element) => number;
}) {
  const originalMedia = window.matchMedia;
  window.matchMedia = vi.fn((query: string) => ({
    matches: query === "(prefers-reduced-motion: reduce)" ? (options.reduced ?? false) : false,
    media: query,
    onchange: null,
    addListener: () => {},
    removeListener: () => {},
    addEventListener: () => {},
    removeEventListener: () => {},
    dispatchEvent: () => false,
  })) as unknown as typeof window.matchMedia;
  restores.push(() => {
    window.matchMedia = originalMedia;
  });

  if (options.rectHeight) {
    const resolveHeight = options.rectHeight;
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(
      function (this: HTMLElement) {
        const height = resolveHeight(this);
        return {
          x: 0,
          y: 0,
          top: 0,
          left: 0,
          right: 728,
          bottom: height,
          width: 728,
          height,
          toJSON: () => ({}),
        } as DOMRect;
      },
    );
  }

  installResizeObserver(options.observerHeight);

  const calls: { keyframes: Keyframe[]; options: KeyframeAnimationOptions }[] = [];
  const originalAnimate = HTMLElement.prototype.animate;
  HTMLElement.prototype.animate = function (
    keyframes: Keyframe[] | PropertyIndexedKeyframes | null,
    opts?: number | KeyframeAnimationOptions,
  ) {
    calls.push({
      keyframes: (keyframes ?? []) as Keyframe[],
      options: (opts ?? {}) as KeyframeAnimationOptions,
    });
    return { cancel: vi.fn() } as unknown as Animation;
  };
  restores.push(() => {
    HTMLElement.prototype.animate = originalAnimate;
  });
  return calls;
}

afterEach(() => {
  while (restores.length > 0) restores.pop()?.();
  cleanup();
  vi.restoreAllMocks();
  window.localStorage.clear();
  window.sessionStorage.clear();
});

function effectiveReservedHeight(el: HTMLElement): number {
  const explicitHeight = Number.parseFloat(el.style.height);
  if (!Number.isNaN(explicitHeight)) return explicitHeight;
  const minHeight = Number.parseFloat(el.style.minHeight);
  return Number.isNaN(minHeight) ? 0 : minHeight;
}

const isLoading = (el: Element) => el.getAttribute("data-testid") === "captain-banner-loading";

function mountDeferredAll() {
  const asks = deferred<{ items: QueueItem[] }>();
  const crew = deferred<{ items: unknown[] }>();
  const notes = deferred<{ items: NoteItem[] }>();
  const activeTasks = deferred<typeof EMPTY_TASKS>();
  const called = new Set<string>();
  const track =
    <T,>(name: string, p: Promise<T>) =>
    () => {
      called.add(name);
      return p;
    };
  const slot = mountBanner(CAPTAIN, {
    asks: track("asks", asks.promise),
    crew: track("crew", crew.promise),
    notes: track("notes", notes.promise),
    activeTasks: track("activeTasks", activeTasks.promise),
  });
  const waitAllCalled = () =>
    waitFor(() => {
      for (const name of ["asks", "crew", "notes", "activeTasks"]) {
        expect(called.has(name)).toBe(true);
      }
    });
  return { slot, asks, crew, notes, activeTasks, waitAllCalled };
}

test("cold visit reserves a non-zero loading row and smoothly transitions into the ask height", async () => {
  const asks = deferred<{ items: QueueItem[] }>();
  const animCalls = mockLayout({
    rectHeight: (el) =>
      isLoading(el)
        ? effectiveReservedHeight(el as HTMLElement)
        : el.getAttribute("data-testid") === "captain-needs-you"
          ? 130
          : 0,
    observerHeight: (el) => (isLoading(el) ? effectiveReservedHeight(el as HTMLElement) : 130),
  });
  const slot = mountBanner(CAPTAIN, { asks: () => asks.promise });
  const placeholder = await slot.findByTestId("captain-banner-loading");
  expect(effectiveReservedHeight(placeholder)).toBeGreaterThanOrEqual(32);
  expect(placeholder.getBoundingClientRect().height).toBeGreaterThanOrEqual(32);
  expect(placeholder.className).toContain("min-h-8");
  expect(placeholder.className).toContain("pointer-coarse:min-h-11");

  await act(async () => asks.resolve({ items: [decision] }));
  await slot.findByTestId("captain-needs-you");

  expect(animCalls).toHaveLength(1);
  expect(animCalls[0]?.keyframes).toEqual([{ height: "32px" }, { height: "130px" }]);
  expect(animCalls[0]?.options.duration).toBe(BANNER_REVEAL_DURATION_MS);
  expect(Number(animCalls[0]?.options.duration)).toBeLessThanOrEqual(200);
  expect(animCalls[0]?.options.easing).toBe(BANNER_REVEAL_EASING);
});

test("cold visit skips the height transition under prefers-reduced-motion: reduce", async () => {
  const asks = deferred<{ items: QueueItem[] }>();
  const animCalls = mockLayout({
    reduced: true,
    rectHeight: (el) =>
      isLoading(el) ? 32 : el.getAttribute("data-testid") === "captain-needs-you" ? 130 : 0,
    observerHeight: (el) => (isLoading(el) ? 32 : 130),
  });
  const slot = mountBanner(CAPTAIN, { asks: () => asks.promise });
  await slot.findByTestId("captain-banner-loading");
  await act(async () => asks.resolve({ items: [decision] }));
  await slot.findByTestId("captain-needs-you");
  expect(animCalls).toHaveLength(0);
});

test("warm visit with a tall 423px card restores its measured height verbatim without clamping or animating", async () => {
  const animCalls = mockLayout({
    rectHeight: (el) =>
      isLoading(el) || el.getAttribute("data-testid") === "captain-needs-you" ? 423 : 0,
    observerHeight: () => 423,
  });
  const first = mountBanner(CAPTAIN, { asks: () => ({ items: [decision] }) });
  await first.findByTestId("captain-needs-you");
  await waitFor(() => {
    const saved = window.localStorage.getItem(layoutKey());
    expect(saved).not.toBeNull();
    expect(JSON.parse(saved!)).toMatchObject({ askCount: 1, height: 423 });
  });
  cleanup();

  const captains = deferred<{ ids: string[] }>();
  const asks = deferred<{ items: QueueItem[] }>();
  const reload = mountBanner(CAPTAIN, {
    captains: () => captains.promise,
    asks: () => asks.promise,
  });
  expect(reload.getByTestId("captain-banner-loading").style.minHeight).toBe("423px");

  await act(async () => captains.resolve({ ids: [CAPTAIN] }));
  expect(reload.getByTestId("captain-banner-loading").style.minHeight).toBe("423px");

  await act(async () => asks.resolve({ items: [decision] }));
  await reload.findByTestId("captain-needs-you");
  expect(animCalls).toHaveLength(0);
});

test("warm reload holds saved placeholder until activeTasks finishes instead of flashing tasks-loading", async () => {
  seedLayout({ askCount: 1, height: 156, hasHeader: true });
  const animCalls = mockLayout({
    rectHeight: (el) => (isLoading(el) ? effectiveReservedHeight(el as HTMLElement) : 44),
    observerHeight: (el) => (isLoading(el) ? effectiveReservedHeight(el as HTMLElement) : 44),
  });
  const { slot, asks, crew, notes, activeTasks, waitAllCalled } = mountDeferredAll();
  await waitAllCalled();

  await act(async () => {
    asks.resolve({ items: [] });
    crew.resolve({ items: [] });
    notes.resolve({ items: [] });
    await new Promise((resolve) => setTimeout(resolve, 20));
  });

  // Placeholder holds at 156px while activeTasks is still in flight; no shorter tasks-loading flash.
  expect(slot.getByTestId("captain-banner-loading").style.minHeight).toBe("156px");
  expect(slot.queryByTestId("captain-tasks-loading")).toBeNull();
  expect(slot.queryByText("All clear")).toBeNull();
  expect(animCalls).toHaveLength(0);

  await act(async () => activeTasks.resolve(EMPTY_TASKS));
  await slot.findByText("All clear");
  expect(slot.queryByTestId("captain-banner-loading")).toBeNull();
  expect(animCalls).toHaveLength(1);
  expect(animCalls[0]?.keyframes).toEqual([{ height: "156px" }, { height: "44px" }]);
});

test("leaving a loading Captain and switching to an already-loaded Captain does not animate from the stale height", async () => {
  const captainA = "thr_captain_a";
  const captainB = "thr_captain_b";
  seedLayout({ askCount: 1, height: 156, hasHeader: true }, captainA);
  const asksA = deferred<{ items: QueueItem[] }>();
  const animCalls = mockLayout({
    rectHeight: (el) =>
      isLoading(el)
        ? effectiveReservedHeight(el as HTMLElement)
        : el.getAttribute("data-testid") === "captain-needs-you"
          ? 114
          : 0,
    observerHeight: (el) => (isLoading(el) ? effectiveReservedHeight(el as HTMLElement) : 114),
  });
  const slot = mountBanner(captainB, {
    captains: () => ({ ids: [captainA, captainB] }),
    asks: ({ captainId }: { captainId: string }) =>
      captainId === captainA ? asksA.promise : { items: [decision] },
  });
  // Prime captainB in the query cache first.
  await slot.findByTestId("captain-needs-you");
  animCalls.length = 0;

  // Switch to captainA while its asks stay pending; its 156px placeholder mounts and records height.
  await slot.setComposerScope({ kind: "thread", threadId: captainA });
  expect((await slot.findByTestId("captain-banner-loading")).style.minHeight).toBe("156px");

  // Leave captainA before it loads and return to already-loaded captainB.
  await slot.setComposerScope({ kind: "thread", threadId: captainB });
  await slot.findByTestId("captain-needs-you");
  expect(animCalls).toEqual([]);
});

test("waits for notes to load before showing All clear or persisting an empty layout", async () => {
  seedLayout({ askCount: 1, height: 156, hasHeader: true });
  installResizeObserver(() => 44);
  const { slot, asks, crew, notes, activeTasks, waitAllCalled } = mountDeferredAll();
  await waitAllCalled();

  // Resolve asks, crew, and activeTasks empty and wait for React/Query to settle while notes stays pending.
  await act(async () => {
    asks.resolve({ items: [] });
    crew.resolve({ items: [] });
    activeTasks.resolve(EMPTY_TASKS);
    await new Promise((resolve) => setTimeout(resolve, 20));
  });

  expect(slot.getByTestId("captain-banner-loading").style.minHeight).toBe("156px");
  expect(slot.queryByText("All clear")).toBeNull();
  expect(JSON.parse(window.localStorage.getItem(layoutKey())!)).toMatchObject({
    askCount: 1,
    height: 156,
  });

  await act(async () => notes.resolve({ items: [sampleNote] }));
  await slot.findByText("Only note in queue");
  expect(slot.queryByTestId("captain-banner-loading")).toBeNull();
  expect(slot.queryByText("All clear")).toBeNull();
});

test("shows no busy placeholder when the captains RPC fails, and clears cache when archived", async () => {
  seedLayout({ askCount: 1, height: 148, hasHeader: true });
  const captains = deferred<{ ids: string[] }>();
  const failed = mountBanner(CAPTAIN, { captains: () => captains.promise }, true);
  expect(failed.getByTestId("captain-banner-loading").style.minHeight).toBe("148px");

  await act(async () => {
    captains.reject(new Error("server unavailable"));
    await Promise.resolve();
  });
  await waitFor(() => {
    expect(failed.queryByTestId("captain-banner-loading")).toBeNull();
    expect(failed.container.querySelector('[aria-busy="true"]')).toBeNull();
  });
  // Transient RPC error does not delete the saved layout; an affirmative archive does.
  expect(window.localStorage.getItem(layoutKey())).not.toBeNull();
  cleanup();

  const archived = mountBanner(CAPTAIN, { captains: () => ({ ids: [] }) }, true);
  await waitFor(() => {
    expect(archived.queryByTestId("captain-banner-loading")).toBeNull();
    expect(window.localStorage.getItem(layoutKey())).toBeNull();
  });
});

test("idle placeholder restores its saved measured height (e.g. 44px on touch)", async () => {
  installResizeObserver(() => 44);
  const first = mountBanner(CAPTAIN, {});
  await first.findByText("All clear");
  await waitFor(() => {
    const saved = window.localStorage.getItem(layoutKey());
    expect(saved).not.toBeNull();
    expect(JSON.parse(saved!)).toMatchObject({ askCount: 0, height: 44 });
  });
  cleanup();

  const asks = deferred<{ items: QueueItem[] }>();
  const reload = mountBanner(CAPTAIN, { asks: () => asks.promise });
  const placeholder = await reload.findByTestId("captain-banner-loading");
  expect(placeholder.getAttribute("data-reserved-asks")).toBe("0");
  expect(placeholder.style.minHeight).toBe("44px");
  // Touch stand-in wrapper keeps 44px height even before a saved measurement exists.
  expect(placeholder.innerHTML).toContain("pointer-coarse:min-h-11");
});

test("makes zero localStorage reads on a non-Captain thread even when storage has other keys", async () => {
  window.localStorage.setItem("bb:theme", "dark");
  window.localStorage.setItem("other-plugin:pref", "1");
  seedLayout({ askCount: 0, height: 44, hasHeader: false });
  window.localStorage.setItem(
    `captain:banner-in-progress:${CAPTAIN}`,
    JSON.stringify({ open: true, lastCount: 2 }),
  );
  const getItem = vi.spyOn(Storage.prototype, "getItem");

  // 1. Non-Captain thread with non-empty localStorage: zero getItem calls while captains loads and after.
  const captains = deferred<{ ids: string[] }>();
  const ordinary = mountBanner("thr_ordinary", { captains: () => captains.promise }, true);
  expect(getItem).not.toHaveBeenCalled();

  await act(async () => captains.resolve({ ids: [CAPTAIN] }));
  await waitFor(() =>
    expect(ordinary.container.querySelector("[data-captain-overview-anchor]")).toBeNull(),
  );
  expect(getItem).not.toHaveBeenCalled();
  cleanup();

  // 2. Cached ask placeholder on a Captain reads its own layout and skips banner-in-progress while pending.
  seedLayout({ askCount: 1, height: 130, hasHeader: true });
  getItem.mockClear();
  const captainsPending = deferred<{ ids: string[] }>();
  const cachedAsk = mountBanner(CAPTAIN, { captains: () => captainsPending.promise }, true);
  expect(cachedAsk.getByTestId("captain-banner-loading").style.minHeight).toBe("130px");
  expect(getItem.mock.calls.filter(([key]) => String(key).includes("banner-in-progress"))).toEqual(
    [],
  );
});

test("rendered Captain loaders opt out of pulse animation under prefers-reduced-motion", async () => {
  const checkPulses = (container: HTMLElement) => {
    const pulses = Array.from(container.querySelectorAll(".animate-pulse"));
    expect(pulses.length).toBeGreaterThan(0);
    for (const el of pulses) {
      expect(el.className).toContain("motion-reduce:animate-none");
    }
  };

  const askPlaceholder = rtlRender(
    <BannerLoadingPlaceholder
      id="ask-load"
      threadId={CAPTAIN}
      layout={{ askCount: 1, height: 130, hasHeader: true }}
      inProgress={{ open: true, lastCount: 0 }}
      className="flex flex-col"
    />,
  );
  checkPulses(askPlaceholder.container);
  cleanup();

  const idlePlaceholder = rtlRender(
    <BannerLoadingPlaceholder
      id="idle-load"
      threadId={CAPTAIN}
      layout={{ askCount: 0, height: 120, hasHeader: false }}
      inProgress={{ open: true, lastCount: 3 }}
      className="flex flex-col"
    />,
  );
  checkPulses(idlePlaceholder.container);
  cleanup();

  const never = new Promise<never>(() => undefined);
  const laddersSlot = renderSlot(crewModels as never, {} as never, {
    experimental_rpcContract: captainContract,
    pluginId: "captain",
    rpc: { ladders: () => never } as never,
  });
  checkPulses(laddersSlot.container);
  cleanup();

  const iconsSlot = renderSlot(captainIcons as never, {} as never, {
    experimental_rpcContract: captainContract,
    pluginId: "captain",
    rpc: { captainIcons: () => never } as never,
  });
  checkPulses(iconsSlot.container);
});

function classNameTextOf(node: ts.JsxOpeningLikeElement, sourceFile: ts.SourceFile): string {
  for (const prop of node.attributes.properties) {
    if (!ts.isJsxAttribute(prop) || prop.name.getText(sourceFile) !== "className") continue;
    return prop.initializer ? prop.initializer.getText(sourceFile) : "";
  }
  return "";
}

test("every JSX animate-pulse or Skeleton element in captain app code honours prefers-reduced-motion", () => {
  const appDir = join(import.meta.dirname);
  const files = readdirSync(appDir).filter(
    (name) => name.endsWith(".tsx") && !name.includes(".test."),
  );
  const violations: string[] = [];
  for (const file of files) {
    const content = readFileSync(join(appDir, file), "utf8");
    const sf = ts.createSourceFile(file, content, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
    const visit = (node: ts.Node) => {
      if (ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) {
        const tag = node.tagName.getText(sf);
        const cls = classNameTextOf(node, sf);
        if (
          (tag === "Skeleton" || cls.includes("animate-pulse")) &&
          !cls.includes("motion-reduce:animate-none")
        ) {
          const { line } = sf.getLineAndCharacterOfPosition(node.getStart(sf));
          violations.push(`${file}:${line + 1} (<${tag}> missing motion-reduce:animate-none)`);
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(sf);
  }
  expect(violations).toEqual([]);
});
