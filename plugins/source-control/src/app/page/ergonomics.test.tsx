// @vitest-environment jsdom
import {
  act,
  cleanup,
  fireEvent,
  render,
  renderHook,
  waitFor,
  within,
} from "@testing-library/react";
import { useLayoutEffect, useState } from "react";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { renderSlot, type PluginRpcTestHandlers } from "@get-bb/plugin-sdk/testing/app";
import type { CheckRow, FilePatch } from "../../core/change.ts";
import { changeKeySchema, checksTag, reviewTag, type ChangeKey } from "../../core/ids.ts";
import { EMPTY_REVIEW, type ChangeReview } from "../../core/items.ts";
import {
  reviewPath,
  type ChangeDetail,
  type ChangeFile,
  type ChangeRow,
} from "../../core/review.ts";
import { sourceControlContract } from "../../contract/rpc.ts";
import { resetPendingWrites } from "../review-data.ts";
import { ReviewPanel } from "../review-entry.tsx";
import { resetComposerDrafts } from "./composer-drafts.ts";
import { FileTree } from "./file-tree.tsx";
import { MAX_CONCURRENT_BATCHES, PATCH_BATCH, PatchStore, resetPatchStores } from "./patches.ts";
import { resetNavStores, useMergedChanges } from "./sources.ts";
import { scrollParent, useListWindow } from "./use-window.ts";

const sheet = CSSStyleSheet.prototype as unknown as { replaceSync?: (text: string) => void };
sheet.replaceSync ??= () => {};
Element.prototype.scrollTo ??= function (
  this: Element,
  options?: ScrollToOptions | number,
  y?: number,
) {
  if (typeof options === "number") {
    this.scrollTop = y ?? 0;
  } else if (options && typeof options.top === "number") {
    this.scrollTop = options.top;
  }
};

const KEY: ChangeKey = changeKeySchema.parse("gh:smsunarto/bb-plugins:smsunarto:scott/polish");

function makeRow(branch: string, overrides: Partial<ChangeRow> = {}): ChangeRow {
  return {
    key: changeKeySchema.parse(`gh:smsunarto/bb-plugins:smsunarto:${branch}`),
    repo: "smsunarto/bb-plugins",
    title: `PR ${branch}`,
    branch,
    baseRef: "main",
    number: 100,
    url: null,
    author: "smsunarto",
    state: "open",
    mine: true,
    asked: false,
    stack: null,
    hostId: null,
    line: "",
    chips: [],
    sort: 6,
    updatedAt: "2026-01-01T00:00:00Z",
    ...overrides,
  };
}

function makeFile(path: string): ChangeFile {
  return {
    path,
    kind: "modified",
    previousPath: null,
    additions: 2,
    deletions: 1,
    binary: false,
    blob: "a".repeat(40),
  };
}

beforeEach(() => {
  localStorage.clear();
  resetNavStores();
  resetPendingWrites();
  resetPatchStores();
  resetComposerDrafts();
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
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
  const view = render(<Harness />);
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

test("Rail CheckList collapses passed checks via Hide passed and resets excluded failures on new head", async () => {
  type Handlers = PluginRpcTestHandlers<typeof sourceControlContract>;
  const detail: ChangeDetail = {
    state: "change",
    row: makeRow("scott/polish"),
    head: "head-1",
    files: 0,
    additions: 0,
    deletions: 0,
    revision: { head: "head-1", base: "base-0", source: { kind: "forge", number: 100 } },
    stack: null,
    canMarkReady: false,
    ship: [],
    status: { label: "Open", tone: "open", number: 100, noPullRequest: false },
    problem: null,
    at: Date.now(),
  };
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
  const rpc: Partial<Handlers> = {
    changeDetail: ({ keys }) => Object.fromEntries(keys.map((k) => [k, detail])),
    checksForChange: ({ keys }) =>
      Object.fromEntries(
        keys.map((k) => [
          k,
          {
            read: { value: { head: checksHead, rows: rows(), more: false }, at: Date.now() },
            problem: null,
          },
        ]),
      ),
    changeFiles: () => ({ ok: true as const, files: [], more: false }),
    changeCommits: () => ({ ok: true as const, commits: [], more: false }),
    askForChange: ({ keys }) => Object.fromEntries(keys.map((k) => [k, { threadId: null }])),
  };
  const slot = renderSlot(
    { component: ReviewPanel },
    { subPath: reviewPath({ key: KEY }) },
    {
      experimental_rpcContract: sourceControlContract,
      pluginId: "source-control",
      rpc: rpc as Handlers,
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

  checksHead = "head-2";
  await slot.experimental_invalidateRpc([checksTag(KEY)]);
  await waitFor(() =>
    expect(
      slot.getByRole("checkbox", { name: "Include typecheck in Fix" }).getAttribute("aria-checked"),
    ).toBe("true"),
  );
  expect(slot.getByTestId("sc-fix-checks")).toHaveProperty("disabled", false);
});

test("ReviewSection renders failed startReview warning inline without hiding existing run status and clears on newer run", async () => {
  type Handlers = PluginRpcTestHandlers<typeof sourceControlContract>;
  const detail: ChangeDetail = {
    state: "change",
    row: makeRow("scott/polish"),
    head: "head-1",
    files: 0,
    additions: 0,
    deletions: 0,
    revision: { head: "head-1", base: "base-0", source: { kind: "forge", number: 100 } },
    stack: null,
    canMarkReady: false,
    ship: [],
    status: { label: "Open", tone: "open", number: 100, noPullRequest: false },
    problem: null,
    at: Date.now(),
  };
  let review: ChangeReview = {
    ...EMPTY_REVIEW,
    viewer: { login: "scott", avatarUrl: null },
    runs: [
      {
        threadId: "thr-old",
        head: "head-1",
        state: "reported",
        startedAt: 1_700_000_000_000,
        summary: null,
        findings: 2,
      },
    ],
  };
  const rpc: Partial<Handlers> = {
    changeDetail: ({ keys }) => Object.fromEntries(keys.map((k) => [k, detail])),
    checksForChange: ({ keys }) =>
      Object.fromEntries(keys.map((k) => [k, { read: null, problem: null }])),
    changeFiles: () => ({ ok: true as const, files: [], more: false }),
    changeCommits: () => ({ ok: true as const, commits: [], more: false }),
    reviewForChange: ({ keys }) => Object.fromEntries(keys.map((k) => [k, review])),
    startReview: () => ({ ok: false as const, message: "Agent quota exceeded" }),
  };
  const slot = renderSlot(
    { component: ReviewPanel },
    { subPath: reviewPath({ key: KEY }) },
    {
      experimental_rpcContract: sourceControlContract,
      pluginId: "source-control",
      rpc: rpc as Handlers,
    },
  );

  const runRow = await slot.findByTestId("sc-review-run");
  expect(runRow.textContent).toContain("2 findings");
  expect(within(runRow).getByRole("button", { name: "Open" })).toBeTruthy();

  await act(async () => {
    fireEvent.click(within(runRow).getByTestId("sc-review-start"));
    await Promise.resolve();
  });

  // Existing run status + Open link stay intact alongside the inline warning.
  expect(runRow.textContent).toContain("2 findings");
  expect(within(runRow).getByRole("button", { name: "Open" })).toBeTruthy();
  expect(within(runRow).getByTestId("sc-review-start-warning").textContent).toBe(
    "Agent quota exceeded",
  );

  // When a newer run arrives, the stale warning clears automatically.
  review = {
    ...review,
    runs: [
      {
        threadId: "thr-new",
        head: "head-1",
        state: "running",
        startedAt: 1_700_000_001_000,
        summary: null,
        findings: 0,
      },
    ],
  };
  await slot.experimental_invalidateRpc([reviewTag(KEY)]);
  await waitFor(() => expect(within(runRow).queryByTestId("sc-review-start-warning")).toBeNull());
  expect(runRow.textContent).toContain("Reviewing…");
});

test("ConversationView uses unique useId for Activity heading and DescriptionCard measures overflow via ResizeObserver", async () => {
  type Handlers = PluginRpcTestHandlers<typeof sourceControlContract>;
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
  const detail: ChangeDetail = {
    state: "change",
    row: makeRow("scott/polish"),
    head: "head-1",
    files: 0,
    additions: 0,
    deletions: 0,
    revision: { head: "head-1", base: "base-0", source: { kind: "forge", number: 100 } },
    stack: null,
    canMarkReady: false,
    ship: [],
    status: { label: "Open", tone: "open", number: 100, noPullRequest: false },
    problem: null,
    at: Date.now(),
  };
  let setSubPath!: (next: string) => void;
  function Harness() {
    const [subPath, set] = useState(reviewPath({ key: KEY, tab: "overview" }));
    useLayoutEffect(() => {
      setSubPath = set;
    }, []);
    return <ReviewPanel subPath={subPath} />;
  }
  const rpc: Partial<Handlers> = {
    changeDetail: ({ keys }) => Object.fromEntries(keys.map((k) => [k, detail])),
    checksForChange: ({ keys }) =>
      Object.fromEntries(keys.map((k) => [k, { read: null, problem: null }])),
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
  const slot = renderSlot(
    { component: Harness },
    {},
    {
      experimental_rpcContract: sourceControlContract,
      pluginId: "source-control",
      rpc: rpc as Handlers,
    },
  );

  // Short text (< 800 chars) does not initially show the expand button.
  const desc = await slot.findByTestId("sc-description");
  expect(within(desc).queryByRole("button", { name: "Show full description" })).toBeNull();

  // ResizeObserver reports rendered height 320px (> 256px) -> description clips and shows expand button.
  act(() => {
    for (const cb of callbacks) {
      const target = targets.get(cb);
      if (target && desc.contains(target)) {
        cb(
          [
            {
              target,
              borderBoxSize: [{ blockSize: 320 }],
              contentRect: { width: 600, height: 320 },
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
