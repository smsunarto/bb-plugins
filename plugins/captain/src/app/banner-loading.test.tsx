// @vitest-environment jsdom
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { act, cleanup, render as rtlRender, waitFor } from "@testing-library/react";
import ts from "typescript";
import { afterEach, expect, test, vi } from "vitest";
import type { NoteItem, QueueItem } from "../contract/queue.ts";
import {
  BANNER_REVEAL_DURATION_MS,
  BANNER_REVEAL_EASING,
  BannerLoadingPlaceholder,
} from "./banner-loading.tsx";
import * as A from "../../test/app-fixtures.ts";

const { CAPTAIN, EMPTY_TASKS, deferred, ui: U } = A;
const { banner, crewModels, captainIcons } = await A.loadCaptainSlots();
const NOW = Date.now();
HTMLElement.prototype.animate ??= (() => ({ cancel: () => {} })) as never;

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

const decision: QueueItem = A.makeAsk({ since: NOW - 5 * 60_000 });
const sampleNote: NoteItem = A.makeNote({
  text: "Only note in queue",
  detail: "Notes loaded last.",
  since: NOW - 2 * 60_000,
});

const mount = (threadId: string, rpc: Record<string, (...args: never[]) => unknown> = {}) =>
  A.renderCaptainBanner(banner, { threadId, pluginId: "captain", rpc }).slot;
const switchTo = (slot: ReturnType<typeof mount>, threadId: string) =>
  slot.setComposerScope({ kind: "thread", threadId, projectId: "proj_home", environmentId: null });
const loadingMinHeight = (slot: ReturnType<typeof mount>) =>
  U.byId(slot, "captain-banner-loading").style.minHeight;
const isLoading = (el: Element) => U.attr(el, "data-testid") === "captain-banner-loading";
const effectiveReservedHeight = (el: HTMLElement) =>
  Number.parseFloat(el.style.height) || Number.parseFloat(el.style.minHeight) || 0;

function installResizeObserver(heightFor: (target: Element) => number) {
  A.mockResizeObserver({
    onObserve: (target, cb, obs) => {
      const h = heightFor(target);
      cb(
        [
          {
            target,
            borderBoxSize: [{ blockSize: h, inlineSize: 728 }],
            contentRect: { height: h, width: 728 },
          } as unknown as ResizeObserverEntry,
        ],
        obs,
      );
    },
  });
}

function mockLayout(
  cardHeight: number,
  o: { reduced?: boolean; loadingHeight?: number; anyNonLoading?: boolean } = {},
) {
  A.mockMatchMedia((media) => media === "(prefers-reduced-motion: reduce)" && (o.reduced ?? false));
  const loadingOf = (el: Element) => o.loadingHeight ?? effectiveReservedHeight(el as HTMLElement);
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(
    function (this: HTMLElement) {
      if (isLoading(this)) return rect(loadingOf(this));
      return rect(
        o.anyNonLoading || U.attr(this, "data-testid") === "captain-needs-you" ? cardHeight : 0,
      );
    },
  );
  installResizeObserver((el) => (isLoading(el) ? loadingOf(el) : cardHeight));
  const calls: { keyframes: Keyframe[]; options: KeyframeAnimationOptions }[] = [];
  vi.spyOn(HTMLElement.prototype, "animate").mockImplementation((kf, opts) => {
    calls.push({
      keyframes: (kf ?? []) as Keyframe[],
      options: (opts ?? {}) as KeyframeAnimationOptions,
    });
    return { cancel: vi.fn() } as unknown as Animation;
  });
  return calls;
}

afterEach(() => (vi.unstubAllGlobals(), A.cleanupBannerTest(), vi.restoreAllMocks()));

async function mountDeferredAll() {
  const d = {
    asks: deferred<{ items: QueueItem[] }>(),
    crew: deferred<{ items: unknown[] }>(),
    notes: deferred<{ items: NoteItem[] }>(),
    activeTasks: deferred<typeof EMPTY_TASKS>(),
  };
  const called = new Set<string>();
  const slot = mount(
    CAPTAIN,
    Object.fromEntries(Object.entries(d).map(([n, i]) => [n, () => (called.add(n), i.promise)])),
  );
  await waitFor(() => expect([...called].sort()).toEqual(["activeTasks", "asks", "crew", "notes"]));
  const resolveEmpty = async (...keys: (keyof typeof d)[]) =>
    act(async () => {
      for (const k of keys) {
        if (k === "activeTasks") d.activeTasks.resolve(EMPTY_TASKS);
        else d[k].resolve({ items: [] });
      }
      await U.settle(20);
    });
  return { slot, ...d, resolveEmpty };
}

test.each([
  [
    "cold visit reserves a non-zero loading row and smoothly transitions into the ask height",
    false,
  ],
  ["cold visit skips the height transition under prefers-reduced-motion: reduce", true],
] as const)("%s", async (_name, reduced) => {
  const asks = deferred<{ items: QueueItem[] }>();
  const animCalls = mockLayout(130, reduced ? { reduced: true, loadingHeight: 32 } : undefined);
  const slot = mount(CAPTAIN, { asks: () => asks.promise });
  const placeholder = await U.findId(slot, "captain-banner-loading");
  if (!reduced) {
    expect(effectiveReservedHeight(placeholder)).toBeGreaterThanOrEqual(32);
    expect(placeholder.getBoundingClientRect().height).toBeGreaterThanOrEqual(32);
    expect(placeholder.className).toContain("min-h-8");
    expect(placeholder.className).toContain("pointer-coarse:min-h-11");
  }
  await act(async () => asks.resolve({ items: [decision] }));
  await U.findId(slot, "captain-needs-you");
  if (reduced) {
    expect(animCalls).toHaveLength(0);
    return;
  }
  expect(animCalls).toHaveLength(1);
  expect(animCalls[0]?.keyframes).toEqual([{ height: "32px" }, { height: "130px" }]);
  expect(animCalls[0]?.options.duration).toBe(BANNER_REVEAL_DURATION_MS);
  expect(Number(animCalls[0]?.options.duration)).toBeLessThanOrEqual(200);
  expect(animCalls[0]?.options.easing).toBe(BANNER_REVEAL_EASING);
});

test("warm visit restores tall 423px card and idle 44px placeholder without animating", async () => {
  const animCalls = mockLayout(423, { loadingHeight: 423 });
  await U.findId(mount(CAPTAIN, { asks: () => ({ items: [decision] }) }), "captain-needs-you");
  await expectSavedLayout({ askCount: 1, height: 423 });
  cleanup();

  const [captains, asks] = [deferred<{ ids: string[] }>(), deferred<{ items: QueueItem[] }>()];
  const reload = mount(CAPTAIN, { captains: () => captains.promise, asks: () => asks.promise });
  expect(loadingMinHeight(reload)).toBe("423px");
  await act(async () => captains.resolve({ ids: [CAPTAIN] }));
  expect(loadingMinHeight(reload)).toBe("423px");
  await act(async () => asks.resolve({ items: [decision] }));
  await U.findId(reload, "captain-needs-you");
  expect(animCalls).toHaveLength(0);
  cleanup();

  // Idle placeholder restores its saved measured height (e.g. 44px on touch).
  installResizeObserver(() => 44);
  await mount(CAPTAIN).findByText("All clear");
  await expectSavedLayout({ askCount: 0, height: 44 });
  cleanup();
  const placeholder = await U.findId(
    mount(CAPTAIN, { asks: () => deferred<{ items: QueueItem[] }>().promise }),
    "captain-banner-loading",
  );
  expect([U.attr(placeholder, "data-reserved-asks"), placeholder.style.minHeight]).toEqual([
    "0",
    "44px",
  ]);
  // Touch stand-in wrapper keeps 44px height even before a saved measurement exists.
  expect(placeholder.innerHTML).toContain("pointer-coarse:min-h-11");
});

test("warm reload holds saved placeholder until activeTasks finishes instead of flashing tasks-loading", async () => {
  seedLayout(1, 156);
  const animCalls = mockLayout(44, { anyNonLoading: true });
  const { slot, activeTasks, resolveEmpty } = await mountDeferredAll();
  await resolveEmpty("asks", "crew", "notes");

  // Placeholder holds at 156px while activeTasks is still in flight; no shorter tasks-loading flash.
  expect(loadingMinHeight(slot)).toBe("156px");
  expect(U.queryId(slot, "captain-tasks-loading")).toBeNull();
  expect(slot.queryByText("All clear")).toBeNull();
  expect(animCalls).toHaveLength(0);

  await act(async () => activeTasks.resolve(EMPTY_TASKS));
  await slot.findByText("All clear");
  expect(U.queryId(slot, "captain-banner-loading")).toBeNull();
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
  await U.findId(slot, "captain-needs-you");
  animCalls.length = 0;

  // Switch to captainA while its asks stay pending; its 156px placeholder mounts and records height.
  await switchTo(slot, captainA);
  expect((await U.findId(slot, "captain-banner-loading")).style.minHeight).toBe("156px");

  // Leave captainA before it loads and return to already-loaded captainB.
  await switchTo(slot, captainB);
  await U.findId(slot, "captain-needs-you");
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
  expect(U.queryId(slot, "captain-banner-loading")).toBeNull();
  expect(slot.queryByText("All clear")).toBeNull();
});

test("shows no busy placeholder when the captains RPC fails, and clears cache when archived", async () => {
  seedLayout(1, 148);
  const captains = deferred<{ ids: string[] }>();
  const failed = mount(CAPTAIN, { captains: () => captains.promise });
  expect(loadingMinHeight(failed)).toBe("148px");

  await act(
    async () => (captains.reject(new Error("server unavailable")), await Promise.resolve()),
  );
  await waitFor(() => {
    expect(U.queryId(failed, "captain-banner-loading")).toBeNull();
    expect(failed.container.querySelector('[aria-busy="true"]')).toBeNull();
  });
  // Transient RPC error does not delete the saved layout; an affirmative archive does.
  expect(readLayout()).not.toBeNull();
  cleanup();

  const archived = mount(CAPTAIN, { captains: () => ({ ids: [] }) });
  await waitFor(
    () => (
      expect(U.queryId(archived, "captain-banner-loading")).toBeNull(),
      expect(readLayout()).toBeNull()
    ),
  );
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
  expect(
    loadingMinHeight(mount(CAPTAIN, { captains: () => deferred<{ ids: string[] }>().promise })),
  ).toBe("130px");
  expect(getItem.mock.calls.filter(([k]) => String(k).includes("banner-in-progress"))).toEqual([]);
});

test("rendered Captain loaders and every JSX animate-pulse/Skeleton honour prefers-reduced-motion", () => {
  const checkPulses = (container: HTMLElement) => {
    const pulses = [...container.querySelectorAll(".animate-pulse")];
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
      A.renderCaptainSlot(slotDef, {}, { pluginId: "captain", rpc: { [method]: () => never } })
        .container,
    );
  }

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
        const cls =
          node.attributes.properties
            .find(
              (p): p is ts.JsxAttribute =>
                ts.isJsxAttribute(p) && p.name.getText(sf) === "className",
            )
            ?.initializer?.getText(sf) ?? "";
        if (
          (tag === "Skeleton" || cls.includes("animate-pulse")) &&
          !cls.includes("motion-reduce:animate-none")
        )
          violations.push(
            `${file}:${sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1} (<${tag}> missing motion-reduce:animate-none)`,
          );
      }
      ts.forEachChild(node, visit);
    };
    visit(sf);
  }
  expect(violations).toEqual([]);
});

test("stepping keeps a CSS deck with a scrollable body and pinned footer, without layout animation", async () => {
  const calls = mockLayout(120);
  const { slot } = A.renderCaptainBanner(banner, {
    asks: [
      A.makeAsk(),
      A.makeAsk({
        id: "a2",
        text: "Next",
        detail: "Long detail ".repeat(30),
        options: ["First", "Second", "Third", "Fourth"],
      }),
    ],
  });
  const card = await U.findId(slot, "captain-needs-you");
  const measure = vi.spyOn(card, "getBoundingClientRect").mockClear();
  const body = card.querySelector<HTMLElement>("[data-captain-body]")!;
  const footer = card.querySelector("[data-captain-footer]")!;
  const next = U.btn(slot, "Next item");
  body.scrollTo = vi.fn();
  const scrollFooter = vi.fn();
  Object.assign(footer, { scrollTo: scrollFooter });
  const checkDeck = () => {
    expect(card.style.height).toBe("");
    expect(card.getAttribute("data-captain-fixed")).toBe("true");
    expect(body.className).toContain("overflow-y-auto");
    expect(body.className).toContain("[@media(max-height:640px)]:min-h-[min(5.5rem,50%)]");
    expect(footer.className).toContain("shrink-0");
    expect(footer.className).toContain("[@media(max-height:640px)]:shrink");
    expect(footer.className).toContain("[@media(max-height:640px)]:min-h-0");
    expect(footer.className).toContain("overflow-y-auto");
    expect(footer.className).toContain("[scrollbar-width:none]");
    expect(body.nextElementSibling).toBe(footer);
    expect(U.btn(slot, "Next item")).toBe(next);
    expect(footer.contains(U.btn(slot, "Dismiss"))).toBe(true);
    const meta = body.querySelector("span[title]")!;
    expect(meta.className).toContain("max-sm:col-span-2");
    expect(meta.className).toContain("leading-snug");
  };
  calls.length = 0;
  checkDeck();
  U.clickBtn(slot, "Next item");
  checkDeck();
  expect(footer.contains(U.btn(slot, "Third"))).toBe(true);
  U.clickBtn(slot, "Previous item");
  checkDeck();
  expect(body.scrollTo).toHaveBeenCalledTimes(2);
  expect(scrollFooter).toHaveBeenCalledTimes(2);
  expect(measure).not.toHaveBeenCalled();
  expect(calls.some((c) => c.keyframes.some((frame) => "height" in frame))).toBe(false);
});
