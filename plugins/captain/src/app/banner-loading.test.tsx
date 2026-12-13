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
  cleanupBannerTest,
  deferred,
  loadCaptainSlots,
  makeAsk,
  makeNote,
  renderCaptainBanner,
} from "../../test/app-fixtures.ts";

const { banner, crewModels, captainIcons } = await loadCaptainSlots();
const NOW = Date.now();
const noop = () => {};
HTMLElement.prototype.animate ??= (() => ({ cancel: noop })) as never;

const rect = (height: number) =>
  ({
    x: 0,
    y: 0,
    top: 0,
    left: 0,
    right: 728,
    bottom: height,
    width: 728,
    height,
    toJSON: () => ({}),
  }) as DOMRect;

const layoutKey = (captain = CAPTAIN) => `captain:banner-layout:${captain}`;
const seedLayout = (
  askCount: number,
  height: number,
  hasHeader = askCount > 0,
  captain = CAPTAIN,
) =>
  window.localStorage.setItem(layoutKey(captain), JSON.stringify({ askCount, height, hasHeader }));
const readLayout = (captain = CAPTAIN) => {
  const raw = window.localStorage.getItem(layoutKey(captain));
  return raw === null ? null : (JSON.parse(raw) as Record<string, unknown>);
};
const expectSavedLayout = (expected: Record<string, unknown>, captain = CAPTAIN) =>
  waitFor(() => expect(readLayout(captain)).toMatchObject(expected));

const decision: QueueItem = makeAsk({ since: NOW - 5 * 60_000 });
const sampleNote: NoteItem = makeNote({
  text: "Only note in queue",
  detail: "Notes loaded last.",
  since: NOW - 2 * 60_000,
});

const mount = (threadId: string, rpc: Record<string, (...args: never[]) => unknown> = {}) =>
  renderCaptainBanner(banner, { threadId, pluginId: "captain", rpc }).slot;
const switchTo = (slot: ReturnType<typeof mount>, threadId: string) =>
  slot.setComposerScope({ kind: "thread", threadId, projectId: "proj_home", environmentId: null });
const loadingMinHeight = (slot: ReturnType<typeof mount>) =>
  slot.getByTestId("captain-banner-loading").style.minHeight;
const isLoading = (el: Element) => el.getAttribute("data-testid") === "captain-banner-loading";

function effectiveReservedHeight(el: HTMLElement): number {
  const h = Number.parseFloat(el.style.height);
  if (!Number.isNaN(h)) return h;
  const min = Number.parseFloat(el.style.minHeight);
  return Number.isNaN(min) ? 0 : min;
}

function installResizeObserver(heightFor: (target: Element) => number) {
  vi.stubGlobal(
    "ResizeObserver",
    class {
      readonly #cb: ResizeObserverCallback;
      constructor(cb: ResizeObserverCallback) {
        this.#cb = cb;
      }
      observe(target: Element) {
        const h = heightFor(target);
        const entry = {
          target,
          borderBoxSize: [{ blockSize: h, inlineSize: 728 }],
          contentRect: { height: h, width: 728 },
        };
        this.#cb([entry as unknown as ResizeObserverEntry], this as unknown as ResizeObserver);
      }
      unobserve() {}
      disconnect() {}
    },
  );
}

function mockLayout(
  cardHeight: number,
  options: { reduced?: boolean; loadingHeight?: number; anyNonLoading?: boolean } = {},
) {
  vi.stubGlobal(
    "matchMedia",
    vi.fn((media: string) => ({
      matches: media === "(prefers-reduced-motion: reduce)" && (options.reduced ?? false),
      media,
      addEventListener: noop,
      removeEventListener: noop,
    })),
  );
  const loadingOf = (el: Element) =>
    options.loadingHeight ?? effectiveReservedHeight(el as HTMLElement);
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(
    function (this: HTMLElement) {
      if (isLoading(this)) return rect(loadingOf(this));
      return rect(
        options.anyNonLoading || this.getAttribute("data-testid") === "captain-needs-you"
          ? cardHeight
          : 0,
      );
    },
  );
  installResizeObserver((el) => (isLoading(el) ? loadingOf(el) : cardHeight));

  const calls: { keyframes: Keyframe[]; options: KeyframeAnimationOptions }[] = [];
  vi.spyOn(HTMLElement.prototype, "animate").mockImplementation((keyframes, opts) => {
    calls.push({
      keyframes: (keyframes ?? []) as Keyframe[],
      options: (opts ?? {}) as KeyframeAnimationOptions,
    });
    return { cancel: vi.fn() } as unknown as Animation;
  });
  return calls;
}

afterEach(() => {
  vi.unstubAllGlobals();
  cleanupBannerTest();
  vi.restoreAllMocks();
});

async function mountDeferredAll() {
  const d = {
    asks: deferred<{ items: QueueItem[] }>(),
    crew: deferred<{ items: unknown[] }>(),
    notes: deferred<{ items: NoteItem[] }>(),
    activeTasks: deferred<typeof EMPTY_TASKS>(),
  };
  const called = new Set<string>();
  const rpc = Object.fromEntries(
    Object.entries(d).map(([name, item]) => [name, () => (called.add(name), item.promise)]),
  );
  const slot = mount(CAPTAIN, rpc);
  await waitFor(() => expect([...called].sort()).toEqual(["activeTasks", "asks", "crew", "notes"]));
  const resolveEmpty = async (...keys: (keyof typeof d)[]) => {
    await act(async () => {
      for (const k of keys) {
        if (k === "activeTasks") d.activeTasks.resolve(EMPTY_TASKS);
        else d[k].resolve({ items: [] });
      }
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
  };
  return { slot, ...d, resolveEmpty };
}

async function coldReveal(
  options?: Parameters<typeof mockLayout>[1],
  inspectPlaceholder?: (placeholder: HTMLElement) => void,
) {
  const asks = deferred<{ items: QueueItem[] }>();
  const animCalls = mockLayout(130, options);
  const slot = mount(CAPTAIN, { asks: () => asks.promise });
  inspectPlaceholder?.(await slot.findByTestId("captain-banner-loading"));
  await act(async () => asks.resolve({ items: [decision] }));
  await slot.findByTestId("captain-needs-you");
  return animCalls;
}

test("cold visit reserves a non-zero loading row and smoothly transitions into the ask height", async () => {
  const animCalls = await coldReveal(undefined, (placeholder) => {
    expect(effectiveReservedHeight(placeholder)).toBeGreaterThanOrEqual(32);
    expect(placeholder.getBoundingClientRect().height).toBeGreaterThanOrEqual(32);
    expect(placeholder.className).toContain("min-h-8");
    expect(placeholder.className).toContain("pointer-coarse:min-h-11");
  });
  expect(animCalls).toHaveLength(1);
  expect(animCalls[0]?.keyframes).toEqual([{ height: "32px" }, { height: "130px" }]);
  expect(animCalls[0]?.options.duration).toBe(BANNER_REVEAL_DURATION_MS);
  expect(Number(animCalls[0]?.options.duration)).toBeLessThanOrEqual(200);
  expect(animCalls[0]?.options.easing).toBe(BANNER_REVEAL_EASING);
});

test("cold visit skips the height transition under prefers-reduced-motion: reduce", async () => {
  expect(await coldReveal({ reduced: true, loadingHeight: 32 })).toHaveLength(0);
});

test("warm visit with a tall 423px card restores its measured height verbatim without clamping or animating", async () => {
  const animCalls = mockLayout(423, { loadingHeight: 423 });
  await mount(CAPTAIN, { asks: () => ({ items: [decision] }) }).findByTestId("captain-needs-you");
  await expectSavedLayout({ askCount: 1, height: 423 });
  cleanup();

  const captains = deferred<{ ids: string[] }>();
  const asks = deferred<{ items: QueueItem[] }>();
  const reload = mount(CAPTAIN, { captains: () => captains.promise, asks: () => asks.promise });
  expect(loadingMinHeight(reload)).toBe("423px");
  await act(async () => captains.resolve({ ids: [CAPTAIN] }));
  expect(loadingMinHeight(reload)).toBe("423px");
  await act(async () => asks.resolve({ items: [decision] }));
  await reload.findByTestId("captain-needs-you");
  expect(animCalls).toHaveLength(0);
});

test("warm reload holds saved placeholder until activeTasks finishes instead of flashing tasks-loading", async () => {
  seedLayout(1, 156);
  const animCalls = mockLayout(44, { anyNonLoading: true });
  const { slot, activeTasks, resolveEmpty } = await mountDeferredAll();
  await resolveEmpty("asks", "crew", "notes");

  // Placeholder holds at 156px while activeTasks is still in flight; no shorter tasks-loading flash.
  expect(loadingMinHeight(slot)).toBe("156px");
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
  const [captainA, captainB] = ["thr_captain_a", "thr_captain_b"];
  seedLayout(1, 156, true, captainA);
  const asksA = deferred<{ items: QueueItem[] }>();
  const animCalls = mockLayout(114);
  const slot = mount(captainB, {
    captains: () => ({ ids: [captainA, captainB] }),
    asks: ({ captainId }: { captainId: string }) =>
      captainId === captainA ? asksA.promise : { items: [decision] },
  });
  // Prime captainB in the query cache first.
  await slot.findByTestId("captain-needs-you");
  animCalls.length = 0;

  // Switch to captainA while its asks stay pending; its 156px placeholder mounts and records height.
  await switchTo(slot, captainA);
  expect((await slot.findByTestId("captain-banner-loading")).style.minHeight).toBe("156px");

  // Leave captainA before it loads and return to already-loaded captainB.
  await switchTo(slot, captainB);
  await slot.findByTestId("captain-needs-you");
  expect(animCalls).toEqual([]);
});

test("waits for notes to load before showing All clear or persisting an empty layout", async () => {
  seedLayout(1, 156);
  installResizeObserver(() => 44);
  const { slot, notes, resolveEmpty } = await mountDeferredAll();

  // Resolve asks, crew, and activeTasks empty and wait for React/Query to settle while notes stays pending.
  await resolveEmpty("asks", "crew", "activeTasks");

  expect(loadingMinHeight(slot)).toBe("156px");
  expect(slot.queryByText("All clear")).toBeNull();
  expect(readLayout()).toMatchObject({ askCount: 1, height: 156 });

  await act(async () => notes.resolve({ items: [sampleNote] }));
  await slot.findByText("Only note in queue");
  expect(slot.queryByTestId("captain-banner-loading")).toBeNull();
  expect(slot.queryByText("All clear")).toBeNull();
});

test("shows no busy placeholder when the captains RPC fails, and clears cache when archived", async () => {
  seedLayout(1, 148);
  const captains = deferred<{ ids: string[] }>();
  const failed = mount(CAPTAIN, { captains: () => captains.promise });
  expect(loadingMinHeight(failed)).toBe("148px");

  await act(async () => {
    captains.reject(new Error("server unavailable"));
    await Promise.resolve();
  });
  await waitFor(() => {
    expect(failed.queryByTestId("captain-banner-loading")).toBeNull();
    expect(failed.container.querySelector('[aria-busy="true"]')).toBeNull();
  });
  // Transient RPC error does not delete the saved layout; an affirmative archive does.
  expect(readLayout()).not.toBeNull();
  cleanup();

  const archived = mount(CAPTAIN, { captains: () => ({ ids: [] }) });
  await waitFor(() => {
    expect(archived.queryByTestId("captain-banner-loading")).toBeNull();
    expect(readLayout()).toBeNull();
  });
});

test("idle placeholder restores its saved measured height (e.g. 44px on touch)", async () => {
  installResizeObserver(() => 44);
  await mount(CAPTAIN).findByText("All clear");
  await expectSavedLayout({ askCount: 0, height: 44 });
  cleanup();

  const asks = deferred<{ items: QueueItem[] }>();
  const placeholder = await mount(CAPTAIN, { asks: () => asks.promise }).findByTestId(
    "captain-banner-loading",
  );
  expect(placeholder.getAttribute("data-reserved-asks")).toBe("0");
  expect(placeholder.style.minHeight).toBe("44px");
  // Touch stand-in wrapper keeps 44px height even before a saved measurement exists.
  expect(placeholder.innerHTML).toContain("pointer-coarse:min-h-11");
});

test("makes zero localStorage reads on a non-Captain thread even when storage has other keys", async () => {
  window.localStorage.setItem("bb:theme", "dark");
  window.localStorage.setItem("other-plugin:pref", "1");
  seedLayout(0, 44);
  window.localStorage.setItem(
    `captain:banner-in-progress:${CAPTAIN}`,
    JSON.stringify({ open: true, lastCount: 2 }),
  );
  const getItem = vi.spyOn(Storage.prototype, "getItem");

  // 1. Non-Captain thread with non-empty localStorage: zero getItem calls while captains loads and after.
  const captains = deferred<{ ids: string[] }>();
  const ordinary = mount("thr_ordinary", { captains: () => captains.promise });
  expect(getItem).not.toHaveBeenCalled();

  await act(async () => captains.resolve({ ids: [CAPTAIN] }));
  await waitFor(() =>
    expect(ordinary.container.querySelector("[data-captain-overview-anchor]")).toBeNull(),
  );
  expect(getItem).not.toHaveBeenCalled();
  cleanup();

  // 2. Cached ask placeholder on a Captain reads its own layout and skips banner-in-progress while pending.
  seedLayout(1, 130);
  getItem.mockClear();
  const cachedAsk = mount(CAPTAIN, { captains: () => deferred<{ ids: string[] }>().promise });
  expect(loadingMinHeight(cachedAsk)).toBe("130px");
  expect(getItem.mock.calls.filter(([key]) => String(key).includes("banner-in-progress"))).toEqual(
    [],
  );
});

test("rendered Captain loaders opt out of pulse animation under prefers-reduced-motion", () => {
  const checkPulses = (container: HTMLElement) => {
    const pulses = Array.from(container.querySelectorAll(".animate-pulse"));
    expect(pulses.length).toBeGreaterThan(0);
    for (const el of pulses) expect(el.className).toContain("motion-reduce:animate-none");
    cleanup();
  };

  for (const [id, layout, lastCount] of [
    ["ask-load", { askCount: 1, height: 130, hasHeader: true }, 0],
    ["idle-load", { askCount: 0, height: 120, hasHeader: false }, 3],
  ] as const) {
    checkPulses(
      rtlRender(
        <BannerLoadingPlaceholder
          id={id}
          threadId={CAPTAIN}
          layout={layout}
          inProgress={{ open: true, lastCount }}
          className="flex flex-col"
        />,
      ).container,
    );
  }
  const never = new Promise<never>(() => undefined);
  for (const [slotDef, method] of [
    [crewModels, "ladders"],
    [captainIcons, "captainIcons"],
  ] as const) {
    checkPulses(
      renderSlot(slotDef as never, {} as never, {
        experimental_rpcContract: captainContract,
        pluginId: "captain",
        rpc: { [method]: () => never } as never,
      }).container,
    );
  }
});

test("every JSX animate-pulse or Skeleton element in captain app code honours prefers-reduced-motion", () => {
  const appDir = join(import.meta.dirname);
  const violations: string[] = [];
  for (const file of readdirSync(appDir).filter(
    (n) => n.endsWith(".tsx") && !n.includes(".test."),
  )) {
    const sf = ts.createSourceFile(
      file,
      readFileSync(join(appDir, file), "utf8"),
      ts.ScriptTarget.Latest,
      true,
      ts.ScriptKind.TSX,
    );
    const visit = (node: ts.Node) => {
      if (ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) {
        const tag = node.tagName.getText(sf);
        const attr = node.attributes.properties.find(
          (p): p is ts.JsxAttribute => ts.isJsxAttribute(p) && p.name.getText(sf) === "className",
        );
        const cls = attr?.initializer ? attr.initializer.getText(sf) : "";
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
