// @vitest-environment jsdom
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { act, cleanup, render as rtlRender, waitFor } from "@testing-library/react";
import ts from "typescript";
import { afterEach, expect, test, vi } from "vitest";
import { loadPluginApp, renderSlot } from "@get-bb/plugin-sdk/testing/app";
import { noteExpiresAt, type NoteItem, type QueueItem } from "../contract/queue.ts";
import { captainContract } from "../contract/rpc.ts";
import {
  BANNER_REVEAL_DURATION_MS,
  BANNER_REVEAL_EASING,
  BannerLoadingPlaceholder,
} from "./banner-loading.tsx";

const app = await loadPluginApp(() => import("./app.tsx"));
const banner = app.composerCustomizations.find((each) => each.id === "needs-you")!.banners![0]!;
const crewModels = app.settingsSections.find((each) => each.id === "crew-models")!;
const captainIcons = app.settingsSections.find((each) => each.id === "captain-icons")!;

const CAPTAIN = "thr_captain";
const NOW = Date.now();

const EMPTY_TASKS = {
  tasks: [],
  total: 0,
  truncated: false,
  crewError: null,
  unavailable: [],
  owners: "ready" as const,
};

const decision: QueueItem = {
  kind: "ask",
  key: "ask:a1",
  id: "a1",
  askKind: "decision",
  text: "Pick the cache backend",
  detail: "Builds re-download deps. Redis is shared.",
  options: ["Redis", "SQLite"],
  task: "PLUG-8",
  since: NOW - 5 * 60_000,
  answer: null,
  snoozedUntil: null,
  skipOrder: null,
};

const sampleNote: NoteItem = {
  kind: "note",
  key: "note:n1",
  id: "n1",
  noteKind: "answer",
  text: "Only note in queue",
  detail: "Notes loaded last.",
  task: null,
  since: NOW - 2 * 60_000,
  messageSeq: null,
  captainProjectId: "proj_cap",
  seenAt: null,
  expiresAt: noteExpiresAt("answer", NOW - 2 * 60_000, null),
  snoozedUntil: null,
  skipOrder: null,
};

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function mountBanner(threadId: string, rpc: Record<string, unknown>) {
  return renderSlot(banner as never, {} as never, {
    experimental_rpcContract: captainContract,
    pluginId: "captain",
    composer: { scope: { kind: "thread", threadId } },
    experimental_panel: { openTab: () => true },
    rpc: rpc as never,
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
  return () => {
    globalThis.ResizeObserver = original;
  };
}

function mockReducedMotion(reduced: boolean) {
  const original = window.matchMedia;
  window.matchMedia = vi.fn((query: string) => ({
    matches: query === "(prefers-reduced-motion: reduce)" ? reduced : false,
    media: query,
    onchange: null,
    addListener: () => {},
    removeListener: () => {},
    addEventListener: () => {},
    removeEventListener: () => {},
    dispatchEvent: () => false,
  })) as unknown as typeof window.matchMedia;
  return () => {
    window.matchMedia = original;
  };
}

function mockElementHeights(resolveHeight: (el: Element) => number) {
  const spy = vi
    .spyOn(HTMLElement.prototype, "getBoundingClientRect")
    .mockImplementation(function (this: HTMLElement) {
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
    });
  return () => spy.mockRestore();
}

function mockElementAnimate() {
  const calls: { keyframes: Keyframe[]; options: KeyframeAnimationOptions }[] = [];
  const original = HTMLElement.prototype.animate;
  HTMLElement.prototype.animate = function (
    keyframes: Keyframe[] | PropertyIndexedKeyframes | null,
    options?: number | KeyframeAnimationOptions,
  ) {
    calls.push({
      keyframes: (keyframes ?? []) as Keyframe[],
      options: (options ?? {}) as KeyframeAnimationOptions,
    });
    return { cancel: vi.fn() } as unknown as Animation;
  };
  return {
    calls,
    restore: () => {
      HTMLElement.prototype.animate = original;
    },
  };
}

afterEach(() => {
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

test("cold visit reserves a non-zero loading row and smoothly transitions into the ask height", async () => {
  const asks = deferred<{ items: QueueItem[] }>();
  const restoreMedia = mockReducedMotion(false);
  const restoreRect = mockElementHeights((el) => {
    if (el.getAttribute("data-testid") === "captain-banner-loading") {
      return effectiveReservedHeight(el as HTMLElement);
    }
    if (el.getAttribute("data-testid") === "captain-needs-you") return 130;
    return 0;
  });
  const restoreObserver = installResizeObserver((el) =>
    el.getAttribute("data-testid") === "captain-banner-loading"
      ? effectiveReservedHeight(el as HTMLElement)
      : 130,
  );
  const anim = mockElementAnimate();
  try {
    const slot = mountBanner(CAPTAIN, {
      captains: () => ({ ids: [CAPTAIN] }),
      asks: () => asks.promise,
      crew: () => ({ items: [] }),
      notes: () => ({ items: [] }),
      activeTasks: () => EMPTY_TASKS,
    });
    const placeholder = await slot.findByTestId("captain-banner-loading");
    expect(effectiveReservedHeight(placeholder)).toBeGreaterThanOrEqual(32);
    expect(placeholder.getBoundingClientRect().height).toBeGreaterThanOrEqual(32);
    expect(placeholder.className).toContain("min-h-8");
    expect(placeholder.className).toContain("pointer-coarse:min-h-11");

    await act(async () => asks.resolve({ items: [decision] }));
    await slot.findByTestId("captain-needs-you");

    expect(anim.calls).toHaveLength(1);
    expect(anim.calls[0]?.keyframes).toEqual([{ height: "32px" }, { height: "130px" }]);
    expect(anim.calls[0]?.options.duration).toBe(BANNER_REVEAL_DURATION_MS);
    expect(Number(anim.calls[0]?.options.duration)).toBeLessThanOrEqual(200);
    expect(anim.calls[0]?.options.easing).toBe(BANNER_REVEAL_EASING);
  } finally {
    anim.restore();
    restoreObserver();
    restoreRect();
    restoreMedia();
  }
});

test("cold visit skips the height transition under prefers-reduced-motion: reduce", async () => {
  const asks = deferred<{ items: QueueItem[] }>();
  const restoreMedia = mockReducedMotion(true);
  const restoreRect = mockElementHeights((el) => {
    if (el.getAttribute("data-testid") === "captain-banner-loading") return 32;
    if (el.getAttribute("data-testid") === "captain-needs-you") return 130;
    return 0;
  });
  const restoreObserver = installResizeObserver((el) =>
    el.getAttribute("data-testid") === "captain-banner-loading" ? 32 : 130,
  );
  const anim = mockElementAnimate();
  try {
    const slot = mountBanner(CAPTAIN, {
      captains: () => ({ ids: [CAPTAIN] }),
      asks: () => asks.promise,
      crew: () => ({ items: [] }),
      notes: () => ({ items: [] }),
      activeTasks: () => EMPTY_TASKS,
    });
    await slot.findByTestId("captain-banner-loading");
    await act(async () => asks.resolve({ items: [decision] }));
    await slot.findByTestId("captain-needs-you");
    expect(anim.calls).toHaveLength(0);
  } finally {
    anim.restore();
    restoreObserver();
    restoreRect();
    restoreMedia();
  }
});

test("warm visit with a tall 423px card restores its measured height verbatim without clamping or animating", async () => {
  const restoreMedia = mockReducedMotion(false);
  const restoreObserver = installResizeObserver(() => 423);
  const restoreRect = mockElementHeights((el) =>
    el.getAttribute("data-testid") === "captain-banner-loading" ||
    el.getAttribute("data-testid") === "captain-needs-you"
      ? 423
      : 0,
  );
  const anim = mockElementAnimate();
  try {
    const first = mountBanner(CAPTAIN, {
      captains: () => ({ ids: [CAPTAIN] }),
      asks: () => ({ items: [decision] }),
      crew: () => ({ items: [] }),
      notes: () => ({ items: [] }),
      activeTasks: () => EMPTY_TASKS,
    });
    await first.findByTestId("captain-needs-you");
    await waitFor(() => {
      const saved = window.localStorage.getItem(`captain:banner-layout:${CAPTAIN}`);
      expect(saved).not.toBeNull();
      expect(JSON.parse(saved!)).toMatchObject({ askCount: 1, height: 423 });
    });
    cleanup();

    const captains = deferred<{ ids: string[] }>();
    const asks = deferred<{ items: QueueItem[] }>();
    const reload = mountBanner(CAPTAIN, {
      captains: () => captains.promise,
      asks: () => asks.promise,
      crew: () => ({ items: [] }),
      notes: () => ({ items: [] }),
      activeTasks: () => EMPTY_TASKS,
    });
    const whileCaptains = reload.getByTestId("captain-banner-loading");
    expect(whileCaptains.style.minHeight).toBe("423px");

    await act(async () => captains.resolve({ ids: [CAPTAIN] }));
    const whileAsks = reload.getByTestId("captain-banner-loading");
    expect(whileAsks.style.minHeight).toBe("423px");

    await act(async () => asks.resolve({ items: [decision] }));
    await reload.findByTestId("captain-needs-you");
    expect(anim.calls).toHaveLength(0);
  } finally {
    anim.restore();
    restoreRect();
    restoreObserver();
    restoreMedia();
  }
});

test("warm reload holds saved placeholder until activeTasks finishes instead of flashing tasks-loading", async () => {
  window.localStorage.setItem(
    `captain:banner-layout:${CAPTAIN}`,
    JSON.stringify({ askCount: 1, height: 156, hasHeader: true }),
  );
  const asks = deferred<{ items: QueueItem[] }>();
  const crew = deferred<{ items: unknown[] }>();
  const notes = deferred<{ items: NoteItem[] }>();
  const activeTasks = deferred<typeof EMPTY_TASKS>();
  const called = new Set<string>();
  const restoreMedia = mockReducedMotion(false);
  const restoreRect = mockElementHeights((el) => {
    if (el.getAttribute("data-testid") === "captain-banner-loading") {
      return effectiveReservedHeight(el as HTMLElement);
    }
    return 44;
  });
  const restoreObserver = installResizeObserver((el) =>
    el.getAttribute("data-testid") === "captain-banner-loading"
      ? effectiveReservedHeight(el as HTMLElement)
      : 44,
  );
  const anim = mockElementAnimate();
  try {
    const slot = mountBanner(CAPTAIN, {
      captains: () => ({ ids: [CAPTAIN] }),
      asks: () => {
        called.add("asks");
        return asks.promise;
      },
      crew: () => {
        called.add("crew");
        return crew.promise;
      },
      notes: () => {
        called.add("notes");
        return notes.promise;
      },
      activeTasks: () => {
        called.add("activeTasks");
        return activeTasks.promise;
      },
    });
    await waitFor(() => {
      expect(called.has("asks")).toBe(true);
      expect(called.has("crew")).toBe(true);
      expect(called.has("notes")).toBe(true);
      expect(called.has("activeTasks")).toBe(true);
    });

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
    expect(anim.calls).toHaveLength(0);

    await act(async () => {
      activeTasks.resolve(EMPTY_TASKS);
    });
    await slot.findByText("All clear");
    expect(slot.queryByTestId("captain-banner-loading")).toBeNull();
    expect(anim.calls).toHaveLength(1);
    expect(anim.calls[0]?.keyframes).toEqual([{ height: "156px" }, { height: "44px" }]);
  } finally {
    anim.restore();
    restoreObserver();
    restoreRect();
    restoreMedia();
  }
});

test("leaving a loading Captain and switching to an already-loaded Captain does not animate from the stale height", async () => {
  const captainA = "thr_captain_a";
  const captainB = "thr_captain_b";
  window.localStorage.setItem(
    `captain:banner-layout:${captainA}`,
    JSON.stringify({ askCount: 1, height: 156, hasHeader: true }),
  );
  const asksA = deferred<{ items: QueueItem[] }>();
  const restoreMedia = mockReducedMotion(false);
  const restoreRect = mockElementHeights((el) => {
    if (el.getAttribute("data-testid") === "captain-banner-loading") {
      return effectiveReservedHeight(el as HTMLElement);
    }
    if (el.getAttribute("data-testid") === "captain-needs-you") return 114;
    return 0;
  });
  const restoreObserver = installResizeObserver((el) =>
    el.getAttribute("data-testid") === "captain-banner-loading"
      ? effectiveReservedHeight(el as HTMLElement)
      : 114,
  );
  const anim = mockElementAnimate();
  try {
    const slot = mountBanner(captainB, {
      captains: () => ({ ids: [captainA, captainB] }),
      asks: ({ captainId }: { captainId: string }) =>
        captainId === captainA ? asksA.promise : { items: [decision] },
      crew: () => ({ items: [] }),
      notes: () => ({ items: [] }),
      activeTasks: () => EMPTY_TASKS,
    });
    // Prime captainB in the query cache first.
    await slot.findByTestId("captain-needs-you");
    anim.calls.length = 0;

    // Switch to captainA while its asks stay pending; its 156px placeholder mounts and records height.
    await slot.setComposerScope({ kind: "thread", threadId: captainA });
    const loadingA = await slot.findByTestId("captain-banner-loading");
    expect(loadingA.style.minHeight).toBe("156px");

    // Leave captainA before it loads and return to already-loaded captainB.
    await slot.setComposerScope({ kind: "thread", threadId: captainB });
    await slot.findByTestId("captain-needs-you");
    expect(anim.calls).toEqual([]);
  } finally {
    anim.restore();
    restoreObserver();
    restoreRect();
    restoreMedia();
  }
});

test("waits for notes to load before showing All clear or persisting an empty layout", async () => {
  window.localStorage.setItem(
    `captain:banner-layout:${CAPTAIN}`,
    JSON.stringify({ askCount: 1, height: 156, hasHeader: true }),
  );
  const asks = deferred<{ items: QueueItem[] }>();
  const crew = deferred<{ items: unknown[] }>();
  const activeTasks = deferred<typeof EMPTY_TASKS>();
  const notes = deferred<{ items: NoteItem[] }>();
  const called = new Set<string>();
  const restoreObserver = installResizeObserver(() => 44);
  try {
    const slot = mountBanner(CAPTAIN, {
      captains: () => ({ ids: [CAPTAIN] }),
      asks: () => {
        called.add("asks");
        return asks.promise;
      },
      crew: () => {
        called.add("crew");
        return crew.promise;
      },
      notes: () => {
        called.add("notes");
        return notes.promise;
      },
      activeTasks: () => {
        called.add("activeTasks");
        return activeTasks.promise;
      },
    });

    await waitFor(() => {
      expect(called.has("asks")).toBe(true);
      expect(called.has("crew")).toBe(true);
      expect(called.has("notes")).toBe(true);
      expect(called.has("activeTasks")).toBe(true);
    });

    // Resolve asks, crew, and activeTasks empty and wait for React/Query to settle while notes stays pending.
    await act(async () => {
      asks.resolve({ items: [] });
      crew.resolve({ items: [] });
      activeTasks.resolve(EMPTY_TASKS);
      await new Promise((resolve) => setTimeout(resolve, 20));
    });

    expect(slot.getByTestId("captain-banner-loading").style.minHeight).toBe("156px");
    expect(slot.queryByText("All clear")).toBeNull();
    expect(
      JSON.parse(window.localStorage.getItem(`captain:banner-layout:${CAPTAIN}`)!),
    ).toMatchObject({ askCount: 1, height: 156 });

    await act(async () => notes.resolve({ items: [sampleNote] }));
    await slot.findByText("Only note in queue");
    expect(slot.queryByTestId("captain-banner-loading")).toBeNull();
    expect(slot.queryByText("All clear")).toBeNull();
  } finally {
    restoreObserver();
  }
});

test("shows no busy placeholder when the captains RPC fails, and clears cache when archived", async () => {
  window.localStorage.setItem(
    `captain:banner-layout:${CAPTAIN}`,
    JSON.stringify({ askCount: 1, height: 148, hasHeader: true }),
  );
  const captains = deferred<{ ids: string[] }>();
  const failed = mountBanner(CAPTAIN, {
    captains: () => captains.promise,
  });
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
  expect(window.localStorage.getItem(`captain:banner-layout:${CAPTAIN}`)).not.toBeNull();
  cleanup();

  const archived = mountBanner(CAPTAIN, {
    captains: () => ({ ids: [] }),
  });
  await waitFor(() => {
    expect(archived.queryByTestId("captain-banner-loading")).toBeNull();
    expect(window.localStorage.getItem(`captain:banner-layout:${CAPTAIN}`)).toBeNull();
  });
});

test("idle placeholder restores its saved measured height (e.g. 44px on touch)", async () => {
  const restoreObserver = installResizeObserver(() => 44);
  try {
    const first = mountBanner(CAPTAIN, {
      captains: () => ({ ids: [CAPTAIN] }),
      asks: () => ({ items: [] }),
      crew: () => ({ items: [] }),
      notes: () => ({ items: [] }),
      activeTasks: () => EMPTY_TASKS,
    });
    await first.findByText("All clear");
    await waitFor(() => {
      const saved = window.localStorage.getItem(`captain:banner-layout:${CAPTAIN}`);
      expect(saved).not.toBeNull();
      expect(JSON.parse(saved!)).toMatchObject({ askCount: 0, height: 44 });
    });
    cleanup();

    const asks = deferred<{ items: QueueItem[] }>();
    const reload = mountBanner(CAPTAIN, {
      captains: () => ({ ids: [CAPTAIN] }),
      asks: () => asks.promise,
      crew: () => ({ items: [] }),
      notes: () => ({ items: [] }),
      activeTasks: () => EMPTY_TASKS,
    });
    const placeholder = await reload.findByTestId("captain-banner-loading");
    expect(placeholder.getAttribute("data-reserved-asks")).toBe("0");
    expect(placeholder.style.minHeight).toBe("44px");
    // Touch stand-in wrapper keeps 44px height even before a saved measurement exists.
    expect(placeholder.innerHTML).toContain("pointer-coarse:min-h-11");
  } finally {
    restoreObserver();
  }
});

test("makes zero localStorage reads on a non-Captain thread even when storage has other keys", async () => {
  window.localStorage.setItem("bb:theme", "dark");
  window.localStorage.setItem("other-plugin:pref", "1");
  window.localStorage.setItem(
    `captain:banner-layout:${CAPTAIN}`,
    JSON.stringify({ askCount: 0, height: 44, hasHeader: false }),
  );
  window.localStorage.setItem(
    `captain:banner-in-progress:${CAPTAIN}`,
    JSON.stringify({ open: true, lastCount: 2 }),
  );
  const getItem = vi.spyOn(Storage.prototype, "getItem");

  // 1. Non-Captain thread with non-empty localStorage: zero getItem calls while captains loads and after.
  const captains = deferred<{ ids: string[] }>();
  const ordinary = mountBanner("thr_ordinary", {
    captains: () => captains.promise,
  });
  expect(getItem).not.toHaveBeenCalled();

  await act(async () => captains.resolve({ ids: [CAPTAIN] }));
  await waitFor(() =>
    expect(ordinary.container.querySelector("[data-captain-overview-anchor]")).toBeNull(),
  );
  expect(getItem).not.toHaveBeenCalled();
  cleanup();

  // 2. Cached ask placeholder on a Captain reads its own layout and skips banner-in-progress while pending.
  window.localStorage.setItem(
    `captain:banner-layout:${CAPTAIN}`,
    JSON.stringify({ askCount: 1, height: 130, hasHeader: true }),
  );
  getItem.mockClear();
  const captainsPending = deferred<{ ids: string[] }>();
  const cachedAsk = mountBanner(CAPTAIN, { captains: () => captainsPending.promise });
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
