// @vitest-environment jsdom
import { act, cleanup, fireEvent, renderHook, waitFor, within } from "@testing-library/react";
import { useLayoutEffect, useState } from "react";
import { afterEach, beforeEach, expect, test, vi } from "vite-plus/test";
import {
  makeChangeDetail,
  makeChangeFile,
  makeChangeRow,
  mapKeys,
} from "../../../test/builders.ts";
import { installJsdomShims } from "../../../test/jsdom.ts";
import {
  renderSourceControl,
  PageWithDetails,
  resetReviewStores,
  type SourceControlHandlers as Handlers,
} from "../../../test/review-harness.ts";
import type { CheckRow, FilePatch } from "../../core/change.ts";
import { changeKeySchema, checksTag, type ChangeKey } from "../../core/ids.ts";
import { EMPTY_REVIEW } from "../../core/items.ts";
import {
  reviewPath,
  type ChangeDetail,
  type ChangeFile,
  type ChangeRow,
} from "../../core/review.ts";
import { ReviewPanel } from "../review-entry.tsx";
import { FileTree } from "./file-tree.tsx";
import { MAX_CONCURRENT_BATCHES, PATCH_BATCH, PatchStore } from "./patches.ts";
import { useMergedChanges } from "./sources.ts";
import { scrollParent, useListWindow } from "./use-window.ts";

installJsdomShims({ resizeObserver: false });

const KEY: ChangeKey = changeKeySchema.parse("gh:smsunarto/bb-plugins:smsunarto:scott/polish");

const makeRow = (branch: string, overrides: Partial<ChangeRow> = {}): ChangeRow =>
  makeChangeRow({
    branch,
    title: `PR ${branch}`,
    number: 100,
    updatedAt: "2026-01-01T00:00:00Z",
    ...overrides,
  });

const makeDetail = (): ChangeDetail =>
  makeChangeDetail({
    row: makeRow("scott/polish"),
    head: "head-1",
    files: 0,
    additions: 0,
    deletions: 0,
    revision: { head: "head-1", base: "base-0", source: { kind: "forge", number: 100 } },
    status: { label: "Open", tone: "open", number: 100, noPullRequest: false },
  });

const makeFile = (path: string): ChangeFile => makeChangeFile(path, { blob: "a".repeat(40) });

beforeEach(resetReviewStores);

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

test("PatchStore counts multibyte text and stale cleanups leave replacement subscriptions intact", async () => {
  const store = new PatchStore(async () => ({
    ok: true,
    value: {
      files: [{ path: "a", kind: "modified", previousPath: null, patch: "雪💡", truncated: false }],
    },
  }));
  const notify = vi.fn();
  const old = store.subscribe("a", notify);
  old();
  const next = store.subscribe("a", notify);
  old();
  store.request("a");
  await waitFor(() => expect(store.get("a")?.state).toBe("ready"));
  expect(notify).toHaveBeenCalledTimes(2);
  expect(store.bytes).toBe(7);
  store.evictUnobserved(6);
  expect(store.bytes).toBe(7);
  next();
  store.evictUnobserved(6);
  expect(store.bytes).toBe(0);
});

test("PatchStore caps concurrent load batches to 2 and evicts unobserved entries over byte budget", async () => {
  let active = 0;
  let peak = 0;
  const resolvers: (() => void)[] = [];
  const store = new PatchStore(async (paths) => {
    active += 1;
    peak = Math.max(peak, active);
    await new Promise<void>((resolve) => {
      resolvers.push(resolve);
    });
    active -= 1;
    const files: FilePatch[] = paths.map((path) => ({
      path,
      kind: "modified",
      previousPath: null,
      patch: "x".repeat(100),
      truncated: false,
    }));
    return { ok: true, value: { files } };
  });

  // Enqueue 3 full batches (120 files).
  const totalFiles = PATCH_BATCH * 3;
  for (let i = 0; i < totalFiles; i++) store.request(`src/f-${i}.ts`);
  await Promise.resolve();

  // Only MAX_CONCURRENT_BATCHES (2) should be in flight at once.
  expect(peak).toBe(MAX_CONCURRENT_BATCHES);
  expect(resolvers).toHaveLength(MAX_CONCURRENT_BATCHES);

  // Release batches one by one; third batch drains only after one finishes.
  while (resolvers.length > 0) {
    resolvers.shift()!();
    await Promise.resolve();
    await Promise.resolve();
  }
  expect(peak).toBe(MAX_CONCURRENT_BATCHES);
  expect(store.bytes).toBe(totalFiles * 100);

  // Keep f-0 subscribed and evict down to 200 bytes: f-0 stays, unobserved entries evict.
  const unsubscribe = store.subscribe("src/f-0.ts", () => {});
  store.evictUnobserved(200);
  expect(store.get("src/f-0.ts")?.state).toBe("ready");
  expect(store.bytes).toBeLessThanOrEqual(200);
  unsubscribe();
});

test("scrollParent reflects overflow changes without stale WeakMap caching and useListWindow emits initial scrollTop", () => {
  const outer = document.createElement("div");
  const list = document.createElement("div");
  outer.append(list);
  document.body.append(outer);
  try {
    expect(scrollParent(list)).toBeNull();
    outer.style.overflowY = "auto";
    expect(scrollParent(list)).toBe(outer);
    outer.style.overflowY = "visible";
    expect(scrollParent(list)).toBeNull();

    // Already-scrolled container emits initial scrollTop to virtualizer.
    outer.style.overflowY = "auto";
    outer.scrollTop = 1400;
    const { result } = renderHook(() =>
      useListWindow({
        count: 100,
        sizeOf: () => 28,
        keyOf: (i) => `k-${i}`,
        list,
        initialHeight: 280,
      }),
    );
    expect(result.current.items).not.toBeNull();
    // With scrollTop=1400 and row height=28, first rendered item should be well past index 0.
    expect(result.current.items![0]!.index).toBeGreaterThan(20);
  } finally {
    outer.remove();
  }
});

test("useListWindow places mixed heights, follows new sizes, and shrinks to a shorter list", () => {
  const scroller = document.createElement("div");
  const list = document.createElement("div");
  scroller.append(list);
  document.body.append(scroller);
  scroller.style.overflowY = "auto";
  try {
    const keyOf = (index: number) => `k-${index}`;
    // Every third item is a 40px heading over 20px rows: 80px for each three.
    const mixed = (index: number): number => (index % 3 ? 20 : 40);
    const double = (index: number) => mixed(index) * 2;
    const { result, rerender } = renderHook(
      ({ count, sizeOf }) => useListWindow({ count, sizeOf, keyOf, list, initialHeight: 200 }),
      { initialProps: { count: 300, sizeOf: mixed } },
    );
    const drawn = () => result.current.items!.map(({ index }) => index);
    const placed = (index: number) => result.current.items!.find((item) => item.index === index);
    expect(result.current.total).toBe(8000);
    act(() => {
      scroller.scrollTop = 4032;
      fireEvent.scroll(scroller);
    });
    // Row 150 covers 4,032px, and the window holds 12 items above it.
    expect(drawn()[0]).toBe(138);
    expect(placed(150)).toEqual({ index: 150, key: "k-150", start: 4000, size: 40 });
    expect(placed(151)).toEqual({ index: 151, key: "k-151", start: 4040, size: 20 });

    rerender({ count: 300, sizeOf: double });
    expect(result.current.total).toBe(16_000);
    expect(drawn()).toContain(75);
    expect(placed(75)).toEqual({ index: 75, key: "k-75", start: 4000, size: 80 });

    // A filter can leave a list that ends above where the scroller still stands.
    rerender({ count: 60, sizeOf: mixed });
    expect(drawn().at(-1)).toBe(59);
    // At 50 every item mounts, and nothing is placed.
    rerender({ count: 50, sizeOf: mixed });
    expect(result.current.items).toBeNull();
    rerender({ count: 0, sizeOf: mixed });
    expect(result.current.items).toBeNull();
  } finally {
    scroller.remove();
  }
});

test("useMergedChanges preserves filtered-out live rows while evicting removed rows", () => {
  const a = makeRow("scott/a", { mine: true });
  const b = makeRow("scott/b", { mine: false });
  const { result, rerender } = renderHook(
    ({ rows, filter }: { rows: readonly ChangeRow[]; filter: "all" | "mine" }) =>
      useMergedChanges([rows], filter),
    { initialProps: { rows: [a, b] as readonly ChangeRow[], filter: "all" as "all" | "mine" } },
  );
  const initialB = result.current.order.find((r) => r.key === b.key)!;

  // Hide b via filter while b is still in rowSets: switching back reuses initialB object.
  rerender({ rows: [a, b], filter: "mine" });
  rerender({ rows: [a, b], filter: "all" });
  expect(result.current.order.find((r) => r.key === b.key)).toBe(initialB);

  // Remove b from rowSets, then re-introduce an equal copy later: evicted entry yields a new object.
  rerender({ rows: [a], filter: "all" });
  rerender({ rows: [a, { ...b }], filter: "all" });
  expect(result.current.order.find((r) => r.key === b.key)).not.toBe(initialB);
});

test("FileTree keeps equal folder names under different parents separate when flattening", () => {
  const files = ["b/src/z.ts", "a/src/c.ts", "b/src/a.ts", "a/src/d.ts"].map(makeFile);
  const onSelect = vi.fn();
  const view = renderSourceControl(FileTree, { files, current: null, onSelect }, {});
  const items = () => view.getAllByRole("treeitem");
  expect(items().map((item) => item.getAttribute("data-tree-key"))).toEqual([
    "folder:a/src",
    "file:a/src/c.ts",
    "file:a/src/d.ts",
    "folder:b/src",
    "file:b/src/a.ts",
    "file:b/src/z.ts",
  ]);
  fireEvent.click(items()[0]!);
  expect(items()).toHaveLength(4);
  fireEvent.click(items()[2]!);
  expect(onSelect).toHaveBeenCalledWith("b/src/a.ts");
});

test("the active folder can be collapsed, and following a different file reveals its parents", () => {
  const files = ["src/a.ts", "src/b.ts", "docs/a.md"].map(makeFile);
  function Harness() {
    const [current, setCurrent] = useState("src/a.ts");
    return (
      <>
        <button type="button" onClick={() => setCurrent("src/b.ts")}>
          Next
        </button>
        <FileTree files={files} current={current} onSelect={setCurrent} />
      </>
    );
  }
  const view = renderSourceControl(Harness, {}, {});
  const folder = (name: string) => view.getByRole("treeitem", { name });
  fireEvent.click(folder("docs"));
  fireEvent.click(folder("src"));
  expect(folder("src").getAttribute("aria-expanded")).toBe("false");
  fireEvent.click(view.getByRole("button", { name: "Next" }));
  expect(folder("src").getAttribute("aria-expanded")).toBe("true");
  expect(folder("docs").getAttribute("aria-expanded")).toBe("false");
  expect(view.getByRole("treeitem", { selected: true }).title).toBe("src/b.ts");
});

test("FileTree supports WAI-ARIA roving tabIndex and arrow keyboard navigation", () => {
  const files = [makeFile("src/alpha.ts"), makeFile("src/beta.ts"), makeFile("README.md")];
  function Harness() {
    const [current, setCurrent] = useState<string | null>("src/alpha.ts");
    return (
      <div style={{ overflowY: "auto", height: 100 }} data-testid="scroller">
        <button type="button" onClick={() => setCurrent("README.md")}>
          Jump current
        </button>
        <FileTree files={files} current={current} onSelect={setCurrent} />
      </div>
    );
  }
  const view = renderSourceControl(Harness, {}, {});
  const tree = view.getByRole("tree", { name: "Changed files" });
  const items = () => within(tree).getAllByRole("treeitem");

  // Only the current file starts tabbable (tabIndex=0); all others are -1.
  expect(items().map((el) => el.getAttribute("tabindex"))).toEqual(["-1", "0", "-1", "-1"]);

  // ArrowDown moves to src/beta.ts; Home moves to src folder.
  const alpha = items()[1]!;
  alpha.focus();
  fireEvent.keyDown(alpha, { key: "ArrowDown" });
  expect(document.activeElement).toBe(items()[2]);

  fireEvent.keyDown(items()[2]!, { key: "Home" });
  expect(document.activeElement).toBe(items()[0]);
  expect(items()[0]!.getAttribute("aria-expanded")).toBe("true");

  // Move current out of src/, then ArrowLeft collapses src/, ArrowRight expands it, second ArrowRight focuses first child.
  fireEvent.click(view.getByRole("button", { name: "Jump current" }));
  fireEvent.keyDown(items()[0]!, { key: "ArrowLeft" });
  expect(items()[0]!.getAttribute("aria-expanded")).toBe("false");
  fireEvent.keyDown(items()[0]!, { key: "ArrowRight" });
  expect(items()[0]!.getAttribute("aria-expanded")).toBe("true");
  fireEvent.keyDown(items()[0]!, { key: "ArrowRight" });
  expect(document.activeElement).toBe(items()[1]);
  // End moves to the last visible row (README.md).
  fireEvent.keyDown(items()[1]!, { key: "End" });
  expect(document.activeElement).toBe(items().at(-1));
});

test("FileTree without files leaves Home and End alone", () => {
  const errors: unknown[] = [];
  const onError = (event: ErrorEvent) => void errors.push(event.error);
  window.addEventListener("error", onError);
  try {
    const view = renderSourceControl(
      FileTree,
      { files: [], current: null, onSelect: () => {} },
      {},
    );
    const tree = view.getByRole("tree", { name: "Changed files" });
    for (const key of ["Home", "End"]) fireEvent.keyDown(tree, { key });
    expect(errors).toEqual([]);
  } finally {
    window.removeEventListener("error", onError);
  }
});

test("Rail CheckList collapses passed checks via Hide passed and resets excluded failures on new head", async () => {
  const detail = makeDetail();
  let checksHead = "head-1";
  const rows = (): CheckRow[] => [
    {
      name: "typecheck",
      workflow: null,
      outcome: "failed",
      url: null,
      startedAt: null,
      completedAt: null,
    },
    {
      name: "lint",
      workflow: null,
      outcome: "passed",
      url: null,
      startedAt: null,
      completedAt: null,
    },
  ];
  const slot = renderSourceControl(
    PageWithDetails,
    { subPath: reviewPath({ key: KEY }) },
    {
      changeDetail: ({ keys }) => mapKeys(keys, detail),
      checksForChange: ({ keys }) =>
        mapKeys(keys, {
          read: { value: { head: checksHead, rows: rows(), more: false }, at: Date.now() },
          problem: null,
        }),
      changeFiles: () => ({ ok: true as const, files: [], more: false }),
      changeCommits: () => ({ ok: true as const, commits: [], more: false }),
      askForChange: ({ keys }) => mapKeys(keys, { threadId: null }),
    },
  );

  // Expand passed checks, verify "lint" appears and toggle switches to "Hide passed", then collapse again.
  const toggle = await slot.findByTestId("sc-checks-toggle-passed");
  expect(toggle.getAttribute("aria-expanded")).toBe("false");
  fireEvent.click(toggle);
  expect(toggle.getAttribute("aria-expanded")).toBe("true");
  expect(toggle.textContent).toContain("Hide passed");
  expect(slot.getByText("lint")).toBeTruthy();

  fireEvent.click(toggle);
  expect(toggle.getAttribute("aria-expanded")).toBe("false");
  expect(slot.queryByText("Hide passed")).toBeNull();

  // Uncheck the failing check, then simulate a new head arriving -> excluded resets so Fix is re-enabled.
  const checkbox = slot.getByRole("checkbox", { name: "Include typecheck in Fix" });
  fireEvent.click(checkbox);
  expect(checkbox.getAttribute("aria-checked")).toBe("false");
  expect(slot.getByTestId("sc-fix-checks")).toHaveProperty("disabled", true);
  expect(slot.queryByTestId("sc-checks-other-head")).toBeNull();

  checksHead = "head-2";
  await slot.experimental_invalidateRpc([checksTag(KEY)]);
  await waitFor(() =>
    expect(
      slot.getByRole("checkbox", { name: "Include typecheck in Fix" }).getAttribute("aria-checked"),
    ).toBe("true"),
  );
  expect(slot.getByTestId("sc-fix-checks")).toHaveProperty("disabled", false);
  expect(slot.getByTestId("sc-checks-other-head").textContent).toContain("head-2");
  expect(slot.getByTestId("sc-checks-other-head").textContent).toContain("head-1");
});

test("ReviewSection shows empty state without a Review with bb run row", async () => {
  const slot = renderSourceControl(
    PageWithDetails,
    { subPath: reviewPath({ key: KEY }) },
    {
      changeDetail: ({ keys }) => mapKeys(keys, makeDetail()),
      checksForChange: ({ keys }) => mapKeys(keys, { read: null, problem: null }),
      changeFiles: () => ({ ok: true as const, files: [], more: false }),
      reviewForChange: ({ keys }) =>
        mapKeys(keys, () => ({ ...EMPTY_REVIEW, forge: { at: 1, problem: null } })),
    },
  );
  const rail = await slot.findByTestId("sc-rail-review");
  await waitFor(() => expect(rail.textContent).toContain("No comments yet."));
  expect(within(rail).queryByTestId("sc-review-run")).toBeNull();
  expect(within(rail).queryByTestId("sc-review-start")).toBeNull();
});

test("ConversationView uses unique useId for Activity heading and DescriptionCard measures overflow via ResizeObserver", async () => {
  const callbacks: ResizeObserverCallback[] = [];
  const targets = new Map<ResizeObserverCallback, Element>();
  vi.stubGlobal(
    "ResizeObserver",
    class {
      private readonly cb: ResizeObserverCallback;
      constructor(cb: ResizeObserverCallback) {
        this.cb = cb;
        callbacks.push(cb);
      }
      observe(el: Element) {
        targets.set(this.cb, el);
      }
      unobserve() {}
      disconnect() {}
    },
  );
  const detail = makeDetail();
  let setSubPath!: (next: string) => void;
  function Harness() {
    const [subPath, set] = useState(reviewPath({ key: KEY, tab: "overview" }));
    useLayoutEffect(() => {
      setSubPath = set;
    }, []);
    return <ReviewPanel subPath={subPath} />;
  }
  const rpc: Partial<Handlers> = {
    changeDetail: ({ keys }) => mapKeys(keys, detail),
    checksForChange: ({ keys }) => mapKeys(keys, { read: null, problem: null }),
    changeFiles: () => ({ ok: true as const, files: [], more: false }),
    changeCommits: () => ({ ok: true as const, commits: [], more: false }),
    changeConversation: () => ({
      ok: true as const,
      description: {
        author: { login: "scott", avatarUrl: null },
        body: "Short text but tall image or list",
        createdAt: "2026-01-01T00:00:00Z",
        url: "https://github.com/o/r/pull/100",
      },
      items: [],
      readAt: Date.now(),
      stale: null,
    }),
  };
  const slot = renderSourceControl(Harness, {}, rpc);

  // Short text (< 1200 chars) does not initially show the expand button.
  const desc = await slot.findByTestId("sc-description");
  expect(within(desc).queryByRole("button", { name: "Show full description" })).toBeNull();

  // ResizeObserver reports rendered height 420px (> 384px) -> description clips and shows expand button.
  act(() => {
    for (const cb of callbacks) {
      const target = targets.get(cb);
      if (target && desc.contains(target)) {
        cb(
          [
            {
              target,
              borderBoxSize: [{ blockSize: 420 }],
              contentRect: { width: 600, height: 420 },
            } as unknown as ResizeObserverEntry,
          ],
          {} as ResizeObserver,
        );
      }
    }
  });
  expect(within(desc).getByRole("button", { name: "Show full description" })).toBeTruthy();

  // Switch to Conversation tab: Activity section uses a generated useId, never hardcoded "sc-activity".
  act(() => setSubPath(reviewPath({ key: KEY, tab: "conversation" })));
  const conv = await slot.findByTestId("sc-conversation");
  const labelledBy = conv.getAttribute("aria-labelledby");
  expect(labelledBy).toBeTruthy();
  expect(labelledBy).not.toBe("sc-activity");
  expect(document.getElementById(labelledBy!)?.textContent).toBe("Activity");
});
