// @vitest-environment jsdom
import {
  act,
  cleanup,
  fireEvent,
  render as rtlRender,
  waitFor,
  within,
} from "@testing-library/react";
import { afterEach, describe, expect, test, vi } from "vite-plus/test";
import type { QueueItem } from "../core/queue.ts";
import { asksTag, type CaptainTaskItem } from "../contract/rpc.ts";
import { takePullRequestReviews, type PullRequestReviewRequest } from "@bb-plugins/review-request";
import { toShipPreview, type ShipReviewResult, type ShipSummary } from "../core/ship.ts";
import { BANNER_PRIMARY } from "./banner-tokens.ts";
import { surface } from "@bb-plugins/ui/surface";
import { useNow } from "./item-controls.tsx";
import { normalizeAnswer } from "../core/ask-answer.ts";
import { localDateTimeValue } from "../core/snooze.ts";
import { ANSWER_CASES } from "../../test/answer-cases.ts";
import * as A from "../../test/app-fixtures.ts";

const { CAPTAIN, EMPTY_TASKS, ui: U } = A;

const sdkHooks = vi.hoisted(() => {
  type PanelTabs = import("@get-bb/plugin-sdk/app").ExperimentalPanelTabs | null;
  let panelTabsOverride: PanelTabs = null;
  const listeners = new Set<() => void>();
  let rpcQueryHook: ((method: string, result: unknown) => void) | null = null;
  return {
    getPanelTabs: () => panelTabsOverride,
    setPanelTabs: (next: PanelTabs) => ((panelTabsOverride = next), listeners.forEach((l) => l())),
    subscribePanelTabs: (l: () => void) => (listeners.add(l), () => void listeners.delete(l)),
    onRpcQuery: (fn: typeof rpcQueryHook) => void (rpcQueryHook = fn),
    recordRpcQuery: (method: string, result: unknown) => rpcQueryHook?.(method, result),
  };
});

// Wrap the SDK's UrlLink, keeping its behavior, so a test can tell it from a plain anchor.
vi.mock("@get-bb/plugin-sdk/app", async (importOriginal) => {
  const sdk = await importOriginal<typeof import("@get-bb/plugin-sdk/app")>();
  const { createElement, useSyncExternalStore } = await import("react");
  return {
    ...sdk,
    UrlLink: ((p) =>
      createElement(sdk.UrlLink, {
        ...p,
        "data-sdk-url-link": "",
      } as typeof p)) as typeof sdk.UrlLink,
    experimental_usePanelTabs: (() => {
      const fallback = sdk.experimental_usePanelTabs();
      return useSyncExternalStore(sdkHooks.subscribePanelTabs, sdkHooks.getPanelTabs) ?? fallback;
    }) as typeof sdk.experimental_usePanelTabs,
    experimental_useRpcQuery: ((options: { method: string }) => {
      const result = sdk.experimental_useRpcQuery(options as never);
      sdkHooks.recordRpcQuery(options.method, result);
      return result;
    }) as typeof sdk.experimental_useRpcQuery,
  };
});

const { banner } = await A.loadCaptainSlots();

/** Open a Remind me later menu from the keyboard and pick one of its presets. */
function snoozeWith(trigger: HTMLElement, preset: string): void {
  act(() => trigger.focus());
  U.key(trigger, "Enter");
  const item = within(document.body)
    .getAllByRole("menuitem")
    .find((e) => e.textContent?.startsWith(preset));
  if (!item) throw new Error(`no ${preset} in the snooze menu`);
  fireEvent.click(item);
}

const layoutCleanups: (() => void)[] = [];
afterEach(() => {
  sdkHooks.onRpcQuery(null);
  sdkHooks.setPanelTabs(null);
  while (layoutCleanups.length > 0) layoutCleanups.pop()!();
  A.cleanupBannerTest();
});

const NOW = Date.now();
const decision: QueueItem = A.makeAsk({
  options: ["Redis", "SQLite", "No cache"],
  since: NOW - 40 * 60_000,
});
const access: QueueItem = {
  ...decision,
  key: "ask:a2",
  id: "a2",
  askKind: "access",
  text: "Grant the crew a deploy key",
  options: ["Grant read-only", "Grant read-write"],
};

const planAsk: QueueItem = {
  ...decision,
  key: "ask:a9",
  id: "a9",
  askKind: "plan",
  text: "Approve the plan for plan asks",
  detail: "## Plan\n\n1. Add the kind.\n2. Render the banner.\n3. Write the docs.",
  options: ["Approve", "Request changes", "Hold"],
  task: "BBP-268",
};

type ActiveTasksListing = typeof EMPTY_TASKS;
type Slot = ReturnType<typeof render>["slot"];
type InputsOf = ReturnType<typeof render>["inputsOf"];

function mockScrollTop(el: HTMLElement) {
  let value = 0;
  Object.defineProperty(el, "scrollTop", {
    configurable: true,
    get: () => value,
    set(v: number) {
      value = v;
    },
  });
  return { get: () => value, set: (v: number) => void (value = v) };
}

const inv = (s: Slot, tag = asksTag(CAPTAIN)) => s.behavior.experimental_invalidateRpc([tag]);
const taskRow = (
  key: string,
  title: string,
  crew: CaptainTaskItem["crew"],
  extra?: Partial<CaptainTaskItem>,
) => A.makeTaskItem({ key, title, crew, updatedAt: NOW, ...extra });
const expectResolve = (inputsOf: InputsOf, ...expected: unknown[]) =>
  U.rpcInputs(inputsOf, "resolveAsk", expected);
const expectDefer = (inputsOf: InputsOf, ...entries: Record<string, unknown>[]) =>
  U.rpcInputs(
    inputsOf,
    "defer",
    entries.map((e) => Object.assign({ captainId: CAPTAIN }, e)),
  );

const itemRow = (s: Slot, key = decision.key) =>
  s.container.querySelector<HTMLElement>(`li[data-captain-item="${key}"]`)!;
const rowKeys = (s: Slot) =>
  [...s.container.querySelectorAll<HTMLElement>("li[data-captain-item]")].map(
    (row) => row.dataset["captainItem"],
  );
/** Opens an item's row, unless it is open already, as a lone item that needs a look is. */
async function openItem(s: Slot, key = decision.key) {
  const row = await waitFor(() => {
    expect(itemRow(s, key)).not.toBeNull();
    return itemRow(s, key);
  });
  if (!row.hasAttribute("data-open"))
    fireEvent.click(row.querySelector("button[aria-expanded=false]")!);
  expect(itemRow(s, key).hasAttribute("data-open")).toBe(true);
  return itemRow(s, key);
}

const otherBox = (s: Slot) =>
  s.getByRole("textbox", { name: "Your answer" }) as HTMLTextAreaElement;
const openOther = async (s: Slot) => (await U.clickFound(s, "Other…"), otherBox(s));
const submitOther = (box: HTMLTextAreaElement, value: string) => (
  U.change(box, value),
  fireEvent.submit(box.form!)
);
const activeListing = (o: Partial<ActiveTasksListing> = {}): ActiveTasksListing => ({
  ...EMPTY_TASKS,
  ...o,
});

function watchLiveHead() {
  let latest: string | undefined;
  sdkHooks.onRpcQuery(
    (m, r) =>
      void (m === "shipReview" && (latest = (r as { data?: ShipReviewResult }).data?.liveHead)),
  );
  return () => latest;
}

async function withSourceControl(
  run: (taken: PullRequestReviewRequest[]) => Promise<void>,
  cleanupAfter = true,
) {
  const taken: PullRequestReviewRequest[] = [];
  const controller = new AbortController();
  takePullRequestReviews((req) => (taken.push(req), true), controller.signal);
  try {
    await run(taken);
  } finally {
    controller.abort();
    if (cleanupAfter) cleanup();
  }
}

const delayedAnswer = () => A.deferred<{ state: "answered"; warnings: string[] }>();
const PR_285_URL = "https://github.com/smsunarto/bb-plugins/pull/285";
const pr285 = (headSha: string, o: Partial<NonNullable<ShipSummary["pr"]>> = {}) => ({
  number: 285,
  title: "Live-head gated PR ask",
  url: PR_285_URL,
  state: "open" as const,
  baseBranch: "main",
  headSha,
  ...o,
});

function directShipSummary(o: Partial<ShipSummary> = {}) {
  const head = o.head ?? "a".repeat(40);
  return A.makeShipSummary({
    path: "direct",
    head,
    mergeBase: "0".repeat(40),
    crewBranch: "scott/direct",
    pr: null,
    commits: [{ sha: head, subject: "feat: direct ship change" }],
    files: [A.fileChange("src/index.ts", 5, 1)],
    totalAdditions: 5,
    totalDeletions: 1,
    checksCapturedAt: Date.UTC(2026, 10, 28, 14, 30),
    ...o,
  });
}

type RenderOpts = Pick<
  NonNullable<Parameters<typeof A.renderCaptainBanner>[1]>,
  "captains" | "tasks" | "sdk" | "panelTabs"
> & {
  crew?: QueueItem[];
  crewFails?: boolean;
  tasksFails?: boolean | (() => boolean);
  tasksListing?: () => ActiveTasksListing | Promise<ActiveTasksListing>;
  resolve?: (i: {
    askId: string;
    answer: string;
  }) => Promise<{ state: "answered"; warnings: string[] }>;
  shipReview?: (i: {
    captainId: string;
    askId: string;
  }) => ShipReviewResult | Promise<ShipReviewResult>;
};

function render(threadId: string, asks: QueueItem[] | (() => QueueItem[]), o: RenderOpts = {}) {
  const { crew, crewFails, tasksFails, tasksListing, resolve, shipReview, ...base } = o;
  return A.renderCaptainBanner(banner, {
    threadId,
    asks,
    ...base,
    rpc: {
      crew: () => {
        if (crewFails) throw new Error("bb did not answer");
        return { items: crew ?? [] };
      },
      ...((tasksListing || tasksFails) && {
        activeTasks: () => {
          if (tasksListing) return tasksListing();
          if (typeof tasksFails === "function" ? tasksFails() : tasksFails)
            throw new Error("Tasks did not answer");
          const list = typeof o.tasks === "function" ? o.tasks() : (o.tasks ?? []);
          return activeListing({ tasks: list, total: list.length });
        },
      }),
      ...(resolve && { resolveAsk: resolve }),
      ...(shipReview && { shipReview }),
    },
  });
}

const renderTasks = (tasks: RenderOpts["tasks"], extra?: RenderOpts) =>
  render(CAPTAIN, [], { tasks, ...extra });
/** The Running list, which is the tab on show while nothing needs the user. */
async function renderList(tasks: RenderOpts["tasks"], extra?: RenderOpts) {
  const view = renderTasks(tasks, extra);
  const tab = await view.slot.findByRole("tab", { name: /^Running/u });
  expect(U.attr(tab, "aria-selected")).toBe("true");
  return { ...view, tab, list: view.slot.getByRole("list") };
}
const renderShipAsk = (
  summary: Parameters<typeof A.makeShipAsk>[0],
  shipReview?: RenderOpts["shipReview"],
) =>
  A.renderShipBanner(banner, {
    summary,
    ask: { task: "PLUG-8", since: decision.since },
    shipReview,
  });
/** Ship is always the banner's white primary button. */
const expectShipPrimary = (button: HTMLElement) => {
  // The answer row insets its own focus ring, so only the fill tokens stay as they are.
  const fill = BANNER_PRIMARY.split(" ").filter((token) => !token.startsWith("focus-visible:"));
  U.tokens(button, [...fill, surface.bannerHover].join(" "));
  // No theme role, which would restyle the fill.
  expect(U.attr(button, "data-bb-control")).toBeNull();
};
const expectShipCautioned = (s: Slot) => (
  U.noBtns(s, /^Ship ?Recommended$/u),
  expectShipPrimary(U.btn(s, "Ship"))
);

async function renderCard(items: Parameters<typeof render>[1] = [decision], options?: RenderOpts) {
  const view = render(CAPTAIN, items, options);
  return { ...view, card: await U.findId(view.slot, "captain-needs-you") };
}

test("on a thread that is not a Captain, the banner asks only whose crew it is and draws nothing", async () => {
  const { slot, calls } = render("thr_other", [decision]);
  const reads = ["captains", "crewOf"];
  await waitFor(() => expect(calls.map((c) => c.method)).toEqual(reads));
  await U.settle();
  for (const id of ["captain-needs-you", "captain-stopped"]) expect(U.queryId(slot, id)).toBeNull();
  expect(calls.map((c) => c.method)).toEqual(reads);
});

test("View diff on a PR opens Source Control only when live head matches; failed and moved open pinned compare", async () => {
  const [reviewedHead, movedHead, mergeBase] = ["a".repeat(40), "b".repeat(40), "0".repeat(40)];
  const pinnedCompareUrl = `https://github.com/smsunarto/bb-plugins/compare/${mergeBase}...${reviewedHead}`;
  const baseSummary = A.makeShipSummary({
    head: reviewedHead,
    mergeBase,
    crewBranch: "scott/bbp-155",
    pr: pr285(reviewedHead),
  });
  const renderShip = (summary: ShipSummary, shipReview: RenderOpts["shipReview"]) =>
    A.renderShipBanner(banner, { summary, ask: { since: decision.since }, shipReview });
  const reviewOf = (summary: ShipSummary, liveHead: ShipReviewResult["liveHead"]) => ({
    summary,
    unavailableReason: null,
    liveHead,
  });
  const expectSc = (taken: PullRequestReviewRequest[]) =>
    expect(taken).toEqual([{ url: PR_285_URL, threadId: CAPTAIN, navigating: false }]);

  // 1. Lookup pending -> not offered, then opens Source Control once live head matches.
  await withSourceControl(async (taken) => {
    const liveHead = watchLiveHead();
    const pendingReview = A.deferred<ShipReviewResult>();
    const { slot, of } = renderShip(baseSummary, () => pendingReview.promise);
    await openItem(slot);
    await waitFor(() => expect(of("shipReview").length).toBe(1));
    U.noBtns(slot, "View diff");

    // 4. Head matched -> opens Source Control for the live PR.
    pendingReview.resolve(reviewOf(baseSummary, "matched"));
    await waitFor(() => expect(liveHead()).toBe("matched"));
    U.clickBtn(slot, "View diff");
    expectSc(taken);
    expect(slot.inspection.navigateCalls).toEqual([]);
    sdkHooks.onRpcQuery(null);
  });

  const moved = { currentHead: movedHead, source: "pr" as const };
  const movedSummary = { ...baseSummary, headMoved: moved };
  expect(toShipPreview(movedSummary).mergeBase).toBe(mergeBase);
  for (const [shipReview, ready] of [
    // 2a. Lookup failed on server (liveHead: "unknown") -> opens pinned compare, never Source Control.
    [
      () => reviewOf(baseSummary, "unknown"),
      async (slot: Slot, lh: () => string | undefined) => (
        await waitFor(() => expect(lh()).toBe("unknown")),
        await U.findId(slot, "ship-head-unknown")
      ),
    ],
    // 2b. Lookup failed with RPC error -> opens pinned compare, never Source Control.
    [
      () => Promise.reject(new Error("gh pr view failed")),
      (slot: Slot) => U.findId(slot, "ship-error-reason"),
    ],
    // 3. Head moved -> opens pinned compare, never Source Control or live PR.
    [
      () => reviewOf(movedSummary, "moved"),
      async (slot: Slot) =>
        U.hasText(await U.findId(slot, "ship-head-moved"), "PR moved to bbbbbbb after this review"),
    ],
  ] as const) {
    await withSourceControl(async (taken) => {
      const liveHead = watchLiveHead();
      const { slot } = renderShip(baseSummary, shipReview);
      await openItem(slot);
      await ready(slot, liveHead);
      U.clickBtn(slot, "View diff");
      expect(taken).toEqual([]);
      U.openUrls(slot, pinnedCompareUrl);
      sdkHooks.onRpcQuery(null);
    });
  }

  // 5. Warm Retry after a matched head -> keeps where it opens until the new answer says otherwise.
  await withSourceControl(async (taken) => {
    let reads = 0;
    const slowRefresh = A.deferred<ShipReviewResult>();
    const staleChecks = { ...baseSummary, checksStale: true };
    const { slot } = renderShip(baseSummary, () =>
      ++reads === 1 ? reviewOf(staleChecks, "matched") : slowRefresh.promise,
    );
    await openItem(slot);
    const retry = await U.findBtn(slot, "Retry checks");
    U.clickBtn(slot, "View diff");
    expectSc(taken);
    expect(slot.inspection.navigateCalls).toEqual([]);

    fireEvent.click(retry);
    await waitFor(() => expect(reads).toBe(2));
    U.clickBtn(slot, "View diff");
    expect(taken).toHaveLength(2);

    slowRefresh.resolve(reviewOf({ ...staleChecks, headMoved: moved }, "moved"));
    await U.findId(slot, "ship-head-moved");
    U.clickBtn(slot, "View diff");
    expect(taken).toHaveLength(2);
    U.openUrls(slot, pinnedCompareUrl);
  });

  // Single-commit moved PR without mergeBase opens that reviewed commit on the PR, never the live PR.
  const single = A.makeShipSummary({
    head: reviewedHead,
    mergeBase: null,
    pr: pr285(movedHead, { title: "Single commit moved PR" }),
    headMoved: moved,
    commits: [{ sha: reviewedHead, subject: "feat: only commit" }],
  });
  const singleSlot = renderShip(single, () => reviewOf(single, "moved")).slot;
  await U.findId(singleSlot, "ship-head-moved");
  U.clickBtn(singleSlot, "View diff");
  U.openUrls(singleSlot, `${PR_285_URL}/commits/${reviewedHead}`);
  cleanup();

  // Multi-commit moved PR without mergeBase hides View diff rather than opening the live PR.
  const noBase = { ...movedSummary, mergeBase: null };
  const noBaseSlot = renderShip(noBase, () => reviewOf(noBase, "moved")).slot;
  await U.findId(noBaseSlot, "ship-head-moved");
  U.noBtns(noBaseSlot, "View diff");
});

/**
 * Lays an item's text out as a browser would, in lines of 16px: collapsed its box shows `lines`
 * of the content's and clips the rest; open it shows them all, so open it never looks clipped.
 * The ResizeObserver reports after each layout, as the browser's does.
 */
function layOut(layout: { lines: number; content: number }) {
  const box = (el: Element) =>
    el.hasAttribute("data-captain-text")
      ? el.parentElement?.querySelector("[data-captain-more][aria-expanded=true]")
        ? layout.content
        : Math.min(layout.lines, layout.content)
      : null;
  // jsdom lays nothing out; these stand in for its zero heights on `Element` until `restore`.
  const props: Record<string, (this: HTMLElement) => number> = {
    clientHeight() {
      return (box(this) ?? 0) * 16;
    },
    scrollHeight() {
      return box(this) === null ? 0 : layout.content * 16;
    },
  };
  for (const [k, get] of Object.entries(props))
    Object.defineProperty(HTMLElement.prototype, k, { configurable: true, get });
  const ro = A.mockResizeObserver({
    onObserve: (target, cb, obs) => cb([{ target } as ResizeObserverEntry], obs),
  });
  const restore = () => {
    vi.unstubAllGlobals();
    const proto = HTMLElement.prototype as unknown as Record<string, unknown>;
    for (const k of Object.keys(props)) delete proto[k];
  };
  layoutCleanups.push(restore);
  return {
    /** Lay out again at a new width or with new content, and report it. */
    relayout: (next: { lines: number; content: number }) => (
      Object.assign(layout, next),
      ro.notify()
    ),
    /** Report as the browser does, between layout and paint: outside React, with no render after. */
    measure: (next: { lines: number; content: number }) => (
      Object.assign(layout, next),
      ro.notify(undefined, false)
    ),
    /** Lay out anew without reporting, as content that leaves the box its size. */
    resize: (next: { lines: number; content: number }) => void Object.assign(layout, next),
    restore,
  };
}

test.each([
  ["question", decision],
  ["plan", planAsk],
])(
  "a link in the clipped part of a %s that takes focus opens the text, and Show less goes back to its start",
  async (_kind, item) => {
    layOut({ lines: 2, content: 4 });
    const { slot, card } = await renderCard([item]);
    const box = card.querySelector<HTMLElement>("[data-captain-text]")!;
    const link = Object.assign(document.createElement("a"), {
      href: "#thread",
      textContent: "crew",
    });
    const clicks = vi.fn((event: Event) => event.preventDefault());
    link.addEventListener("click", clicks);
    box.append(link);
    const scroll = mockScrollTop(box);
    act(() => link.focus());
    // The browser scrolls the clipped box to bring the focused link into view.
    scroll.set(32);
    fireEvent.scroll(box);
    const less = U.btn(slot, "Show less");
    expect(U.expanded(less)).toBe("true");
    U.focused(link);
    act(() => link.click());
    expect(clicks).toHaveBeenCalledOnce();
    fireEvent.click(less);
    expect(scroll.get()).toBe(0);
  },
);

test("Remind me later snoozes by preset or Pick a time…, and always the item its menu opened on", async () => {
  const preset = await renderCard();
  const before = Date.now();
  snoozeWith(U.btn(preset.slot, "Remind me later"), "Tomorrow 9 AM");
  await expectDefer(preset.inputsOf, { key: "ask:a1", action: "later", until: expect.any(Number) });
  const tomorrow = new Date(before);
  tomorrow.setDate(tomorrow.getDate() + 1);
  tomorrow.setHours(9, 0, 0, 0);
  expect((preset.inputsOf("defer")[0] as { until: number }).until).toBe(tomorrow.getTime());
  cleanup();

  const pick = await renderCard();
  snoozeWith(U.btn(pick.slot, "Remind me later"), "Pick a time…");
  const dialog = await U.findId(document.body, "captain-snooze-pick");
  const next = new Date();
  next.setDate(next.getDate() + 2);
  next.setHours(14, 30, 0, 0);
  U.setField(dialog, "Until", localDateTimeValue(next.getTime()));
  U.clickBtn(dialog, "Snooze");
  await expectDefer(pick.inputsOf, { key: "ask:a1", action: "later", until: next.getTime() });
  cleanup();

  let asks: QueueItem[] = [decision];
  const { slot, inputsOf } = render(CAPTAIN, () => asks);
  await openItem(slot);
  const trigger = U.btn(slot, "Remind me later");
  act(() => trigger.focus());
  U.key(trigger, "Enter");
  await within(document.body).findAllByRole("menuitem");
  // An access ask outranks the decision, so its row comes in above while the menu is open.
  asks = [decision, access];
  await inv(slot);
  await waitFor(() => expect(rowKeys(slot)).toEqual([access.key, decision.key]));
  fireEvent.click(
    within(document.body)
      .getAllByRole("menuitem")
      .find((e) => e.textContent?.startsWith("In 1 hour"))!,
  );
  await waitFor(() =>
    expect(inputsOf("defer").map((i) => (i as { key: string }).key)).toEqual(["ask:a1"]),
  );
});

test("a Captain problem has Retry on its row and once opened: an errored turn, and an undelivered answer by ask id", async () => {
  const retried: unknown[] = [];
  const { slot } = render(CAPTAIN, [decision], {
    crew: [A.makeHealth({})],
    sdk: { threads: { retry: async (args: unknown) => (retried.push(args), {}) } },
  });
  const retry = await U.findBtn(slot, "Retry: Captain thread errored");
  expect(retry.textContent).toBe("Retry");
  expect(rowKeys(slot)[0]).toBe(`health:${CAPTAIN}:7000`);
  fireEvent.click(retry);
  await waitFor(() => expect(retried).toEqual([{ threadId: CAPTAIN }]));
  cleanup();

  const ans = render(CAPTAIN, [
    A.makeHealth({
      key: "health:answer:a1",
      title: "Answer not delivered",
      detail: "Pick the cache backend · aaaa… · 6 sends failed",
      task: "PLUG-8",
      action: { kind: "retry-answer", askId: "a1" },
    }),
  ]);
  const opened = await U.findBtn(ans.slot, "Retry");
  // Retry is the only action, not a recommendation among options.
  U.noText(opened, "Recommended");
  fireEvent.click(opened);
  await expectResolve(ans.inputsOf, { askId: "a1" });
});

test.each([
  ["passed", "3 checks passed"],
  ["pending", "1/3 checks pending"],
  ["failed", "1 check failed (Test)"],
] as const)(
  "ship ask says what CI found (%s) and keeps Ship primary, unrecommended, on failure",
  async (status, expectedText) => {
    const summary = directShipSummary({
      reviewRounds: status === "passed" ? 2 : null,
      checks: A.makeShipChecks({
        status,
        passed: status === "passed" ? 3 : 2,
        pending: status === "pending" ? 1 : 0,
        failed: status === "failed" ? 1 : 0,
        total: 3,
        items: [
          { name: "Lint", state: "passed", url: null },
          { name: "Build", state: "passed", url: null },
          { name: "Test", state: status, url: null },
        ],
      }),
      checksCapturedAt: NOW - 30_000,
    });
    const { slot } = renderShipAsk(summary);
    await openItem(slot);
    const [badge, askCard] = [
      await U.findId(slot, "ship-checks-badge"),
      U.byId(slot, "captain-ship-ask"),
    ];
    expect(badge.getAttribute("data-check-status")).toBe(status);
    U.hasText(badge, expectedText);
    expect(slot.getByText("Direct to main").title).toBe(
      "Ships directly into main at aaaaaaa, no pull request",
    );
    expect(slot.queryByRole("link", { name: /GitHub/u })).toBeNull();
    if (status === "passed") {
      U.hasText(askCard, "Review passed · 2 rounds");
      expectShipPrimary(U.btn(slot, /^Ship ?Recommended$/u));
    } else if (status === "failed") {
      U.hasText(askCard, "Review passed");
      U.noText(askCard, "rounds");
      expectShipCautioned(slot);
    }
  },
);

test("Ship is primary when its review is unavailable, and beside a leading link", async () => {
  const missing = A.renderShipBanner(banner, { summary: null }).slot;
  await openItem(missing, "ask:a1");
  await U.findId(missing, "ship-error-reason");
  expectShipCautioned(missing);
  cleanup();

  const link = { url: "https://example.com/preview", label: "Open preview", bbBrowser: false };
  const { slot } = A.renderShipBanner(banner, { ask: { link } });
  await openItem(slot);
  const ship = await U.findBtn(slot, /^Ship ?Recommended$/u);
  expectShipPrimary(ship);
  // The link comes first, outside the answers' own row.
  U.follows(U.btn(slot, /Open preview/u), ship.parentElement!);
  expect(U.buttonNames(ship.parentElement!)).toEqual([
    "ShipRecommended",
    "Request changes",
    "Remind me later",
    "Dismiss BBP-282",
  ]);
});

test.each([
  [
    "ship ask labels stale snapshot checks, and offers Review when head moved",
    directShipSummary({
      head: "1".repeat(40),
      checks: A.makeShipChecks({ passed: 2 }),
      checksStale: true,
      headMoved: { currentHead: "9".repeat(40), source: "branch" },
    }),
    "2 checks passed (stale",
    "Branch moved to 9999999 after this review",
    "Ships directly into main at 1111111, no pull request",
  ],
  [
    "r3 L2: stale 'none' checks on a repo with no CI shows stale label and Retry alongside a primary Ship",
    directShipSummary({
      head: "4".repeat(40),
      mergeBase: "3".repeat(40),
      checks: A.makeShipChecks({ status: "none", total: 0, items: [] }),
      checksStale: true,
    }),
    "No CI checks (stale",
    null,
    "Ships directly into main at 4444444, no pull request",
  ],
] as const)("%s", async (_name, summary, badgeText, moved, where) => {
  const { slot } = renderShipAsk(summary);
  await openItem(slot);
  U.hasText(await U.findId(slot, "ship-checks-badge"), badgeText);
  expect(U.queryId(slot, "ship-head-moved")?.textContent ?? null).toBe(moved);
  expect(slot.getByText("Direct to main").title).toBe(where);
  expect(U.btn(slot, "Retry checks")).toBeDefined();
  if (moved === null) expectShipCautioned(slot);
  else {
    // A new commit leaves this Ship nothing to ship.
    U.noBtns(slot, "Ship");
    U.tokens(U.btn(slot, "Review"), "bg-(--foreground)");
  }
});

test("M7/L2/M3: shipReview error marks preview checks stale with visible reason, hides free-text note, and View diff opens direct-ship compare", async () => {
  const head = "2".repeat(40);
  const summary = directShipSummary({
    head,
    mergeBase: "1".repeat(40),
    note: "Ships PR #999 into main.",
    checks: A.makeShipChecks({ passed: 6 }),
  });
  const pending = A.deferred<ShipReviewResult>();
  const { slot } = renderShipAsk(summary, () => pending.promise);
  await openItem(slot);

  pending.reject(new Error("gh auth expired"));
  U.hasText(await U.findId(slot, "ship-error-reason"), "gh auth expired");
  const checksBadge = U.byId(slot, "ship-checks-badge");
  U.hasText(checksBadge, "stale");
  expect(slot.getAllByRole("button", { name: "Retry checks" })).toHaveLength(1);
  expectShipCautioned(slot);
  U.noText(U.byId(slot, "captain-needs-you"), "PR #999");

  // Direct-ship View diff compares the captured mergeBase against the reviewed head, never the moving target branch.
  expect(toShipPreview(summary).mergeBase).toBe("1".repeat(40));
  U.clickBtn(slot, "View diff");
  U.openUrls(slot, `https://github.com/smsunarto/bb-plugins/compare/${"1".repeat(40)}...${head}`);
  cleanup();

  // Direct ship without a captured mergeBase hides View diff rather than comparing the moving target branch.
  const unpinnedSlot = renderShipAsk(directShipSummary({ head, mergeBase: null })).slot;
  await openItem(unpinnedSlot);
  await U.findId(unpinnedSlot, "ship-work-summary");
  U.noBtns(unpinnedSlot, "View diff");
});

test("Other… and Later follow the options; Other… replaces them, keeps a rejected draft, and sends long/4,000-char answers", async () => {
  const { slot } = render(CAPTAIN, [decision]);
  const trigger = await U.findBtn(slot, "Other…");
  U.follows(U.btn(slot, "No cache"), trigger);
  expect(trigger.nextElementSibling).toBe(U.btn(slot, "Remind me later"));
  expect(trigger.querySelector("[data-icon=Edit][aria-hidden=true]")).not.toBeNull();
  fireEvent.click(trigger);
  const input = otherBox(slot);
  U.focused(input);
  U.noBtns(slot, "Remind me later", "SQLite", "Other…");
  U.key(input, "Escape");
  const returned = U.btn(slot, "Other…");
  U.focused(returned);
  fireEvent.click(returned);
  U.clickBtn(slot, "Cancel");
  U.focused(U.btn(slot, "Other…"));
  cleanup();

  const response = delayedAnswer();
  const rej = render(CAPTAIN, [decision], { resolve: () => response.promise });
  const rejBox = await openOther(rej.slot);
  submitOther(rejBox, "Keep it local");
  await waitFor(() => U.hasText(itemRow(rej.slot), "Sending…"));
  expect(rej.slot.queryByRole("textbox")).toBeNull();
  await act(async () => response.reject(new Error("Try again")));
  await rej.slot.findByText("Try again");
  // The row opens again as it was, with the cursor in the refused answer.
  const kept = otherBox(rej.slot);
  expect([kept.value, kept.readOnly]).toEqual(["Keep it local", false]);
  U.focused(kept);
  cleanup();

  const multi = render(CAPTAIN, [decision]);
  const box = await openOther(multi.slot);
  expect([box.tagName, box.hasAttribute("maxlength")]).toEqual(["TEXTAREA", false]);
  const answer = Array.from({ length: 50 }, (_, l) => `Line ${l}: ${"why ".repeat(14)}`)
    .join("\n")
    .slice(0, 3_000);
  U.change(box, answer);
  expect(box.value).toBe(answer);
  expect(multi.slot.getByText(`${answer.length.toLocaleString("en-US")} / 4,000`)).toBeDefined();
  U.key(box, "Enter", { shiftKey: true });
  expect(multi.of("resolveAsk")).toHaveLength(0);
  U.key(box, "Enter");
  await waitFor(() =>
    expect(multi.of("resolveAsk").at(-1)?.input).toEqual({ askId: "a1", answer }),
  );
  cleanup();

  const restore = A.mockMatchMedia((q) => q.includes("coarse"));
  try {
    const touch = render(CAPTAIN, [decision]);
    const tBox = await openOther(touch.slot);
    const maxAnswer = "b".repeat(4_000);
    U.change(tBox, maxAnswer);
    expect(touch.slot.getByText("4,000 / 4,000")).toBeDefined();
    expect(tBox.hasAttribute("aria-invalid")).toBe(false);
    expect(U.key(tBox, "Enter")).toBe(true);
    expect(touch.of("resolveAsk")).toHaveLength(0);
    U.clickBtn(touch.slot, "Send");
    await waitFor(() =>
      expect(touch.of("resolveAsk").at(-1)?.input).toEqual({ askId: "a1", answer: maxAnswer }),
    );
  } finally {
    restore();
  }
});

describe("Other… applies the answer rule", () => {
  test.each(ANSWER_CASES)("$name", async (each) => {
    const { slot, of } = render(CAPTAIN, [decision]);
    const box = await openOther(slot);
    U.change(box, each.raw);
    const send = U.btn(slot, "Send");
    if ("stored" in each) {
      expect(box.hasAttribute("aria-invalid")).toBe(false);
      fireEvent.click(send);
      await waitFor(() => expect(of("resolveAsk")).toHaveLength(1));
      expect(
        normalizeAnswer(
          (of("resolveAsk")[0]?.input as { answer: string } | undefined)?.answer ?? "",
        ),
      ).toBe(each.stored);
      return;
    }
    expect(send.disabled).toBe(true);
    if (each.cut !== null) {
      expect(box.getAttribute("aria-invalid")).toBe("true");
      expect(slot.getByText(new RegExp(`Too long to send: ${each.cut}$`, "u"))).toBeDefined();
    }
    U.key(box, "Enter");
    fireEvent.submit(box.form!);
    U.key(box, "1");
    expect(of("resolveAsk")).toHaveLength(0);
    expect(box.value).toBe(each.raw.replace(/\r\n?/gu, "\n"));
  });
});

test("clearing the final ask while activeTasks is still loading leaves only an empty frame that overview-default hides", async () => {
  const { watchNewTabClicks } = await import("./overview-default.ts");
  const dispose = watchNewTabClicks(document, new AbortController().signal);
  const tasksPromise = A.deferred<ActiveTasksListing>();
  let currentAsks: QueueItem[] = [decision];
  const { slot } = A.renderCaptainBanner(banner, {
    asks: () => currentAsks,
    rpc: { activeTasks: () => tasksPromise.promise },
  });

  // Ask renders while activeTasks is still pending, mounting Queue and setting root.
  await U.findId(slot, "captain-needs-you");
  // Deferring the final ask clears items while activeTasks has not resolved yet.
  currentAsks = [];
  snoozeWith(U.btn(slot, "Remind me later"), "In 1 hour");
  await waitFor(() => expect(U.queryId(slot, "captain-needs-you")).toBeNull());

  // Wrap rendered children in BB's host <section aria-label="captain"> to verify
  // the overview-default CSS rule hides the card while only the hidden anchor and
  // empty focus-keeping <div data-bb-plugin="captain"> remain.
  const hostSection = document.createElement("section");
  hostSection.setAttribute("aria-label", "captain");
  hostSection.append(...Array.from(slot.container.childNodes));
  document.body.append(hostSection);

  const emptyFrame = hostSection.querySelector('[data-bb-plugin="captain"]');
  expect(emptyFrame?.childNodes).toHaveLength(0);
  expect(
    hostSection.querySelector(
      ':scope > [data-captain-overview-anchor] + [data-bb-plugin="captain"]:empty:last-child',
    ),
  ).toBe(emptyFrame);

  slot.container.append(...Array.from(hostSection.childNodes));
  hostSection.remove();
  await act(async () => tasksPromise.resolve(EMPTY_TASKS));
  await slot.findByText("All clear");
  dispose();
});

test("useNow gates its 30s interval on document.visibilityState and active flag", () => {
  vi.useFakeTimers();
  vi.setSystemTime(1_000_000);
  const vis = vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
  const Clock = ({ active }: { active: boolean }) => (
    <span data-testid="now">{useNow([], active)}</span>
  );
  try {
    const view = rtlRender(<Clock active={true} />);
    const shown = () => Number(view.getByTestId("now").textContent);
    const step = (ms: number, next?: DocumentVisibilityState) =>
      act(() => {
        if (next) {
          vis.mockReturnValue(next);
          document.dispatchEvent(new Event("visibilitychange"));
        }
        if (ms) vi.advanceTimersByTime(ms);
      });
    expect(shown()).toBe(1_000_000);
    // Visible + active: ticks every 30s.
    step(30_000);
    expect(shown()).toBe(1_030_000);
    // Hidden: stops ticking while hidden.
    step(120_000, "hidden");
    expect(shown()).toBe(1_030_000);
    // Becoming visible again refreshes immediately and resumes 30s interval.
    step(0, "visible");
    expect(shown()).toBe(1_150_000);
    step(30_000);
    expect(shown()).toBe(1_180_000);
    // Inactive surface: stops ticking even when document is visible.
    view.rerender(<Clock active={false} />);
    step(120_000);
    expect(shown()).toBe(1_180_000);
    view.unmount();
  } finally {
    vis.mockRestore();
    vi.useRealTimers();
  }
});

const activeTasksFixture: CaptainTaskItem[] = (
  [
    ["BBP-155", "Direct-ship script follow-ups", { status: "in_review", ready: true, crew: null }],
    [
      "BBP-158",
      "Ship asks show reviewable work",
      { status: "in_review", crew: A.makeCrew("working", "Review", "thr_review_158") },
    ],
    [
      "BBP-162",
      "Captain banner mobile layout",
      { crew: A.makeCrew("working", "Implement", "thr_impl_162") },
    ],
    ["BBP-170", "Backlog item stays out of banner", { status: "todo", crew: null }],
  ] as [string, string, Partial<CaptainTaskItem>][]
).map(([k, title, extra], i) =>
  A.makeTaskItem({ key: k, title, updatedAt: NOW - (i + 1) * 10_000, ...extra }),
);

const PR_CHANGE_HREF =
  "/plugins/source-control/source-control/c/gh%253Asmsunarto%252Fbb-plugins%253Asmsunarto%253Ascott%252Fbbp-203/overview";
const DIRECT_COMPARE_HREF =
  "https://github.com/smsunarto/bb-plugins/compare/main...0123456789abcdef0123456789abcdef01234567";
const PR_LINK = {
  kind: "change",
  key: "gh:smsunarto/bb-plugins:smsunarto:scott/bbp-203",
  href: PR_CHANGE_HREF,
  label: "PR #42",
} as const;
const DIRECT_LINK = {
  kind: "external",
  href: DIRECT_COMPARE_HREF,
  label: "main...0123456",
} as const;
const PR_42 = U.pr(42);

const waitingOnShip = (key: string, o: Partial<CaptainTaskItem> = {}): CaptainTaskItem =>
  A.makeTaskItem({
    key,
    title: `${key} waits on ship`,
    status: "in_review",
    ready: true,
    crew: null,
    updatedAt: NOW - 5_000,
    ...o,
  });

test("rows with no PR, a direct ship, or not yet waiting on ship show no PR link and open their thread or compare", async () => {
  const { slot } = await renderList([
    waitingOnShip("BBP-341", { sourceControl: DIRECT_LINK }),
    waitingOnShip("BBP-342"),
    waitingOnShip("BBP-312", {
      crew: A.makeCrew("working", "Implement", "thr_impl_312"),
      sourceControl: PR_LINK,
      pullRequests: [PR_42],
    }),
    waitingOnShip("BBP-314", {
      crew: A.makeCrew("needs-input", "Implement", "thr_impl_314"),
      sourceControl: PR_LINK,
    }),
    waitingOnShip("BBP-315", {
      crew: A.makeCrew("errored", "Implement", "thr_impl_315"),
      sourceControl: DIRECT_LINK,
    }),
    waitingOnShip("BBP-344", {
      ready: false,
      status: "in_progress",
      sourceControl: PR_LINK,
      pullRequests: [PR_42],
    }),
  ]);
  expect(U.queryId(slot, "captain-task-pr-link")).toBeNull();
  expect(slot.queryByRole("link", { name: /on GitHub/u })).toBeNull();

  // With no crew and no change there is nothing to open: text, with its state in the tooltip.
  const links = slot.getAllByRole("link");
  expect(links.map((link) => /BBP-\d+/u.exec(link.textContent!)![0])).toEqual([
    "BBP-341",
    "BBP-312",
    "BBP-314",
    "BBP-315",
  ]);
  const plain = slot.getByText("BBP-342 waits on ship").closest("li")!;
  expect(plain.querySelector("a, button")).toBeNull();
  expect(plain.querySelector("[title*='Waiting on ship']")).not.toBeNull();
  for (const row of slot.getAllByRole("listitem")) expect(row.outerHTML).not.toMatch(/linear/iu);
  links.forEach((link) => fireEvent.click(link));
  expect(slot.inspection.navigateCalls).toEqual([
    { method: "openUrl", url: DIRECT_COMPARE_HREF },
    ...["thr_impl_312", "thr_impl_314", "thr_impl_315"].map((id) => ({
      method: "toThread",
      threadId: id,
      options: { split: true },
    })),
  ]);
});

test("loading, failed, and incomplete activeTasks states never falsely report All clear", async () => {
  const fromListing = (tasksListing: NonNullable<RenderOpts["tasksListing"]>) =>
    render(CAPTAIN, [], { tasksListing }).slot;
  const pendingTasks = A.deferred<ActiveTasksListing>();
  const read = vi.fn(() => pendingTasks.promise);
  const loadingSlot = fromListing(read);
  await waitFor(() => expect(read).toHaveBeenCalled());
  await U.settle();
  // An empty frame, which takes no room.
  const frame = () => loadingSlot.container.querySelector("[data-captain-empty]");
  expect(frame()!.childNodes).toHaveLength(0);
  expect(frame()!.classList.contains("empty:hidden")).toBe(true);
  pendingTasks.resolve(activeListing());
  await loadingSlot.findByText("All clear");
  cleanup();

  // Failed initial read (including unknown_method from a stale server) shows error with Retry and recovers.
  let shouldFail: "error" | "unknown_method" | false = "unknown_method";
  const failedSlot = fromListing(() => {
    if (shouldFail === "unknown_method")
      throw Object.assign(new Error('rpc method "activeTasks" is not registered'), {
        code: "unknown_method",
      });
    if (shouldFail === "error") throw new Error("Tasks did not answer");
    return activeListing();
  });
  await failedSlot.findByText("Couldn’t load tasks");
  expect(failedSlot.queryByText("All clear")).toBeNull();
  for (const [nextFail, expected] of [
    ["error", "Couldn’t load tasks"],
    [false, "All clear"],
  ] as const) {
    shouldFail = nextFail;
    await U.clickFound(failedSlot, "Retry");
    await failedSlot.findByText(expected);
  }
  cleanup();

  // Incomplete states with no active tasks never claim All clear.
  for (const [listing, expected] of [
    [activeListing({ unavailable: ["WebApp"] }), "Couldn’t load WebApp"],
    [activeListing({ crewError: "crew snapshot timed out" }), "Couldn’t load crew"],
  ] as const) {
    const view = fromListing(() => listing);
    await view.findByText(expected);
    expect(view.queryByText("All clear")).toBeNull();
    cleanup();
  }

  // Active tasks with crewError still list the tasks, and say the crew was not read.
  const partialSlot = fromListing(() =>
    activeListing({
      tasks: [{ ...activeTasksFixture[2]!, crew: null }],
      total: 1,
      crewError: "bb threads offline",
    }),
  );
  const partial = await U.findId(partialSlot, "captain-needs-you");
  U.hasText(partial, "BBP-162", "Couldn’t load crew");
  expect(partialSlot.getByText("Couldn’t load crew").title).toContain("bb threads offline");
});

test("a blocked crew item outranks asks, opens its thread, and offers Remind me later without Other…", async () => {
  const blocked = A.makeBlocked({
    key: "blocked:int_mobile",
    threadId: "thr_crew_m",
    title: "secrets request: API_KEY",
    interactionKind: "secret",
    task: "BBP-162",
    since: NOW - 10_000,
  });
  const { slot, inputsOf } = await renderCard([decision], { crew: [blocked] });
  expect(rowKeys(slot)).toEqual([blocked.key, decision.key]);
  // Its row opens the thread without opening the item.
  U.clickBtn(slot, "Open thread: Implement needs you: secrets request: API_KEY");
  U.toThread(slot, "thr_crew_m");
  expect(itemRow(slot, blocked.key).hasAttribute("data-open")).toBe(false);
  await openItem(slot, blocked.key);
  expect(U.btn(slot, "Open thread")).toBeDefined();
  U.noBtns(slot, "Other…");
  snoozeWith(U.btn(slot, "Remind me later"), "In 1 hour");
  await expectDefer(inputsOf, {
    key: "blocked:int_mobile",
    action: "later",
    until: expect.any(Number),
  });
});

describe("Other… drafts", () => {
  test("Alt/Shift-click prefills Other… on decisions, and nothing on a ship ask", async () => {
    const { slot, inputsOf } = await renderCard();
    const sqlite = U.btn(slot, /SQLite/u);
    expect(U.attr(sqlite, "title")).toContain("Alt- or Shift-click");
    fireEvent.click(sqlite, { altKey: true });
    const box = otherBox(slot);
    expect([box.value, box.selectionStart]).toEqual(["SQLite ", "SQLite ".length]);
    U.focused(box);
    U.key(box, "Escape");
    fireEvent.click(U.btn(slot, /Redis/u), { shiftKey: true });
    expect(otherBox(slot).value).toBe("Redis ");
    U.key(otherBox(slot), "Escape");
    expect(inputsOf("resolveAsk")).toEqual([]);
    cleanup();

    const ship = await renderCard([
      { ...decision, askKind: "ship" as const, options: ["Ship", "Hold", "Later"] },
    ]);
    await openItem(ship.slot);
    for (const name of [/^Ship/u, "Request changes", "Later"])
      expect(U.btn(ship.slot, name).title).not.toContain("Shift-click");
    fireEvent.click(U.btn(ship.slot, "Request changes"), { shiftKey: true });
    expect((ship.slot.getByRole("textbox") as HTMLTextAreaElement).value).toBe("");
    expect(ship.inputsOf("resolveAsk")).toEqual([]);
  });
});

test("a Running row shows its crew's clock alone, the whole title and state in its tooltip, and its PRs", async () => {
  const long =
    "Convex P0: foundations, auth bridge, and the schema migration that every later Convex task waits on";
  const { list } = await renderList([
    taskRow(
      "BBP-301",
      "Port the build",
      A.makeCrew("working", "Implement", "thr_w", { since: Date.now() - 125_000 }),
    ),
    taskRow(
      "BBP-302",
      "Fix the flake",
      A.makeCrew("idle", "Review", "thr_r", { since: NOW, reportedAt: NOW }),
    ),
    taskRow(
      "GAMESTUDIO-37",
      long,
      A.makeCrew("idle", "Implement", "thr_ship", { since: NOW, reportedAt: NOW }),
      { status: "in_review", ready: true, pullRequests: [U.pr(377), U.pr(378)] },
    ),
    taskRow(
      "GAMESTUDIO-13",
      "Agents can obtain a provider key without the user pasting it",
      A.makeCrew("idle", "Implement", "thr_cap", {
        since: NOW - 6 * 86_400_000,
        reportedAt: NOW - 6 * 86_400_000,
      }),
    ),
  ]);
  expect(list.querySelector("[data-captain-elapsed]")?.textContent).toMatch(/^2m 0\ds$/u);
  // Compact age alone: "5m", never "5m ago".
  const clockOf = (key: RegExp) => U.link(list, key).closest("li")!.querySelector("time");
  expect(clockOf(/BBP-302 ?Needs Captain/u)!.textContent).toMatch(/^(now|\d+[smhd])$/u);
  // Whether it fits on one line is measured in Chromium: oneline-layout.test.tsx.
  const title = within(list).getByText(long);
  expect([title.title, title.classList.contains("truncate")]).toEqual([long, true]);
  // One that only waits to ship keeps no time.
  expect(clockOf(/GAMESTUDIO-37 ?Ready/u)).toBeNull();
  expect(U.link(list, /GAMESTUDIO-37/u).title).toBe(
    `GAMESTUDIO-37 ${long}\nWaiting on ship\nOpens the Implement thread`,
  );
  expect(clockOf(/GAMESTUDIO-13/u)!.textContent).toMatch(/^\d+d$/u);
  expect(U.link(list, /GAMESTUDIO-13/u).title).toMatch(
    /\nImplement waiting on Captain\nReported; waiting on the Captain's next step\nOpens the Implement thread$/u,
  );
  for (const control of within(list).getAllByRole("button")) {
    expect(control.textContent).not.toContain("·");
  }
  expect(U.btn(list, "+1 more PR: #378").textContent).toBe("+1");
  const prLink = U.byId(list, "captain-task-pr-link");
  expect([U.attr(prLink, "aria-label"), prLink.title]).toEqual([
    "PR #377 on GitHub",
    "Open PR #377 on GitHub",
  ]);
  U.hasText(prLink, "PR #377");
});

describe("a plan ask", () => {
  const planBox = (s: Slot) =>
    s.getByRole("textbox", { name: "What should change in the plan" }) as HTMLTextAreaElement;

  async function openPlanFeedback(options?: RenderOpts) {
    const view = render(CAPTAIN, [planAsk], options);
    await U.clickFound(view.slot, "Request changes");
    return { ...view, box: planBox(view.slot) };
  }

  test("Request changes validates empty input, keeps its draft while the plan opens, cancels on Escape, and submits via Ctrl/⌘-Enter", async () => {
    layOut({ lines: 2, content: 6 });
    const { slot, inputsOf, box } = await openPlanFeedback();
    U.focused(box);
    // Empty feedback is refused; typing clears the alert.
    U.change(box, "   \n ");
    expect(U.btn(slot, "Send changes").disabled).toBe(true);
    U.key(box, "Enter", { ctrlKey: true });
    expect(slot.getByRole("alert").textContent).toBe("Say what should change before sending.");
    expect(U.attr(box, "aria-invalid")).toBe("true");
    U.focused(box);
    // Showing the whole plan keeps the draft; Escape cancels and returns focus to Request changes.
    U.change(box, "Step 3 first.");
    expect(slot.queryByRole("alert")).toBeNull();
    U.clickBtn(slot, "Show more");
    expect(U.expanded(U.btn(slot, "Show less"))).toBe("true");
    expect(box.value).toBe("Step 3 first.");
    U.key(box, "Escape");
    expect(slot.queryByRole("textbox")).toBeNull();
    U.focused(U.btn(slot, "Request changes"));
    expect(inputsOf("resolveAsk")).toEqual([]);
    expect(inputsOf("defer")).toEqual([]);

    // Reopen: plain Enter inserts newline, Ctrl-Enter submits trimmed feedback.
    U.clickBtn(slot, "Request changes");
    const reopened = planBox(slot);
    U.change(reopened, "  Split the store change\ninto its own commit.  ");
    U.key(reopened, "Enter");
    expect(inputsOf("resolveAsk")).toEqual([]);
    U.key(reopened, "Enter", { ctrlKey: true });
    await expectResolve(inputsOf, {
      askId: "a9",
      answer: "Request changes",
      feedback: "Split the store change\ninto its own commit.",
    });
    await waitFor(() => U.hasText(itemRow(slot, planAsk.key), "Sent"));
    expect(slot.queryByRole("textbox")).toBeNull();
    cleanup();

    // ⌘-Enter from the Send button row submits too.
    const meta = await openPlanFeedback();
    U.change(meta.box, "Drop step 3.");
    U.key(U.btn(meta.slot, "Send changes"), "Enter", { metaKey: true });
    await expectResolve(meta.inputsOf, {
      askId: "a9",
      answer: "Request changes",
      feedback: "Drop step 3.",
    });
  });
});

test.each(["Approve", "Reject"])(
  "maintenance banner binds %s to the displayed recovery scope",
  async (label) => {
    const scope = {
      id: crypto.randomUUID(),
      incident: "INC-123",
      action: "resume-cutover",
      head: "a".repeat(40),
      expiresAt: Date.now() + 60000,
    };
    const answerMaintenance = vi.fn(() => ({ ok: true }));
    const { slot } = A.renderCaptainBanner(banner, {
      rpc: {
        captains: () => ({ ids: [CAPTAIN], maintenance: true }),
        maintenanceStatus: () => ({
          enabled: true,
          actor: "operator",
          at: 1,
          reason: "Cutover paused",
          blocked: "Task mutations",
          stage: "frozen",
          operator: "Use blocker",
          pending: { reports: 0, answers: 0, recoveries: 0, missedSchedules: 0 },
          decisions: [{ ...scope, state: "open" }],
        }),
        answerMaintenance,
      },
    });
    const button = await within(slot.container).findByRole("button", { name: label });
    expect(button.className).toContain("truncate");
    for (const text of [
      "operator",
      "Cutover paused",
      "frozen",
      "Task mutations",
      scope.head,
      scope.incident,
      new Date(scope.expiresAt).toISOString(),
    ])
      expect(slot.container.textContent).toContain(text);
    fireEvent.click(button);
    await waitFor(() =>
      expect(answerMaintenance.mock.calls[0]?.at(0)).toEqual({
        ...scope,
        answer: label === "Approve" ? "approved" : "rejected",
      }),
    );
  },
);
