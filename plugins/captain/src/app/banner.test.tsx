// @vitest-environment jsdom
import {
  act,
  cleanup,
  fireEvent,
  render as rtlRender,
  waitFor,
  within,
} from "@testing-library/react";
import { afterEach, describe, expect, test, vi } from "vitest";
import type { QueueItem } from "../contract/queue.ts";
import { activeTasksTag, asksTag, type CaptainTaskItem } from "../contract/rpc.ts";
import { takePullRequestReviews, type PullRequestReviewRequest } from "@bb-plugins/review-request";
import { toShipPreview, type ShipReviewResult, type ShipSummary } from "../contract/ship.ts";
import { BANNER_PRIMARY, FOCUS_OUTLINE, TAP, TEXT_ACTION_PRESS } from "./banner-tokens.ts";
import { surface } from "@bb-plugins/ui/surface";
import { useNow } from "./item-controls.tsx";
import { planReserve } from "./item-text.tsx";
import { resetDraftCache } from "./other-drafts.ts";
import { normalizeAnswer } from "../contract/ask-answer.ts";
import { localDateTimeValue } from "../contract/snooze.ts";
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

/** Whether `element` is rendered by the SDK's UrlLink, not a plain anchor. */
const isSdkUrlLink = (el: HTMLElement) =>
  el.tagName === "A" && el.hasAttribute("data-sdk-url-link");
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
const expectBrowserLink = (el: HTMLElement, url: string) => {
  expect(isSdkUrlLink(el)).toBe(true);
  expect([U.attr(el, "href"), U.attr(el, "target")]).toEqual([url, "_blank"]);
  expect(U.attr(el, "rel")).toContain("noopener");
};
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

const OVERVIEW_OPEN_CALL = {
  method: "openTab",
  options: { tab: { id: "overview", context: { kind: "thread" }, availability: "fixed" } },
};
const delayedAnswer = () => A.deferred<{ state: "answered"; warnings: string[] }>();
const ANSWERED = { state: "answered" as const, warnings: [] as string[] };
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

/** Opens the access request beside the decision and sends it a typed answer, still on its way. */
async function startOtherSubmit(
  asks: Parameters<typeof render>[1],
  answer: string,
  resolve?: RenderOpts["resolve"],
) {
  const response = delayedAnswer();
  const view = render(CAPTAIN, asks, { resolve: resolve ?? (() => response.promise) });
  await openItem(view.slot, access.key);
  submitOther(await openOther(view.slot), answer);
  await waitFor(() => expect(view.of("resolveAsk")).toHaveLength(1));
  return { ...view, response };
}

test("on a thread that is not a Captain, the banner asks only whose crew it is and draws nothing", async () => {
  const { slot, calls } = render("thr_other", [decision]);
  const reads = ["captains", "crewOf"];
  await waitFor(() => expect(calls.map((c) => c.method)).toEqual(reads));
  await U.settle();
  for (const id of ["captain-needs-you", "captain-stopped"]) expect(U.queryId(slot, id)).toBeNull();
  expect(calls.map((c) => c.method)).toEqual(reads);
});

test("asks are rows in queue order that say what each needs, and an opened one is answered in place", async () => {
  const { slot, of, inputsOf } = await renderCard([decision, access]);
  // An access request outranks a decision.
  expect(rowKeys(slot)).toEqual([access.key, decision.key]);
  U.hasText(itemRow(slot, access.key), "Grant the crew a deploy key", "PLUG-8", "Access");
  U.hasText(itemRow(slot), "PLUG-8", "3 options");
  const title = itemRow(slot).querySelector<HTMLElement>("[data-captain-title]")!;
  expect(title.title).toBe("Pick the cache backend");
  expect(title.classList.contains("truncate")).toBe(true);
  expect(of("crew")).toHaveLength(1);
  U.noBtns(slot, /^Grant read-only/u, /^Redis/u);
  await openItem(slot, access.key);
  expect(U.btn(slot, /^Grant read-only ?Recommended$/u)).toBeDefined();
  await openItem(slot);
  U.noBtns(slot, /^Grant read-only/u);
  U.clickBtn(slot, "SQLite");
  await expectResolve(inputsOf, { askId: "a1", answer: "SQLite" });
});

test("a lone item shows its age and is counted once; a snoozed one is only the clock beside the tabs", async () => {
  const { slot, card } = await renderCard();
  expect(slot.getAllByText("Pick the cache backend")).toHaveLength(1);
  U.hasText(card, "40m ago");
  expect(U.attr(card, "aria-label")).toBe("Captain: 1 needs you");
  expect(U.queryId(slot, "captain-later-chip")).toBeNull();
  cleanup();

  const snoozed = await renderCard([
    decision,
    { ...decision, key: "ask:a4", id: "a4", snoozedUntil: NOW + 60_000 },
  ]);
  expect(rowKeys(snoozed.slot)).toEqual([decision.key]);
  expect(U.attr(snoozed.card, "aria-label")).toBe("Captain: 1 needs you");
  expect(U.btn(snoozed.slot, "1 snoozed: open the list").textContent).toBe("1");
});

test("an opened item's task link and age follow its title, and each option's detail is beside its button", async () => {
  const { slot, card } = await renderCard([
    { ...decision, optionDetails: ["Shared across workers", null, null] },
  ]);
  const meta = U.byId(slot, "captain-meta");
  U.follows(slot.getByRole("heading", { name: "Pick the cache backend" }), meta);
  U.hasText(meta, "PLUG-8", "40m ago");
  expect(U.byId(slot, "captain-task-key").closest("a")).toBeTruthy();
  const answers = card.querySelector("[data-captain-answers]")!;
  expect(answers.className).toContain("flex-col");
  expect(answers.querySelector("kbd")).toBeNull();
  const redis = U.btn(slot, /^Redis ?Recommended$/u);
  expect(answers.querySelector("button")).toBe(redis);
  expect(redis.nextElementSibling?.textContent).toBe("Shared across workers");
  // The text beside it is hidden from a screen reader, which reads it from the button.
  expect(U.attr(redis, "aria-description")).toContain("Shared across workers");
  expect(redis.title).toContain("Redis — Shared across workers");
});

test("answers and Later use plain labels, and Later's menu holds only times", async () => {
  const { slot } = await renderCard();
  ["Redis", "SQLite", "No cache"].forEach((name) => {
    const button = U.btn(slot, new RegExp(name, "u"));
    expect(button.textContent).not.toMatch(/\d/u);
  });
  U.noBtns(slot, "Skip");
  const later = U.btn(slot, "Remind me later");
  expect(later.title).toBe("Remind me later");
  expect(later.textContent).toBe("Later");
  act(() => later.focus());
  U.key(later, "Enter");
  const lines = within(document.body).getAllByRole("menuitem");
  expect(lines.length).toBeGreaterThan(4);
  expect(lines.at(-1)!.textContent).toBe("Pick a time…");
  expect(lines.filter((line) => /dismiss/iu.test(line.textContent ?? ""))).toEqual([]);
});

test("Other… answers in words without firing shortcuts; an ask already answered offers no answers", async () => {
  const { slot, inputsOf } = render(CAPTAIN, [decision]);
  const box = await openOther(slot);
  U.key(box, "1");
  submitOther(box, "Use the shared cache");
  await expectResolve(inputsOf, { askId: "a1", answer: "Use the shared cache" });
  cleanup();

  // Answered on another device, and not yet with the Captain.
  const sent = await renderCard([{ ...decision, answer: "SQLite" } as QueueItem]);
  U.hasText(sent.card, "Pick the cache backend", "Sending…");
  U.noBtns(sent.slot, /Redis/u, "Other…", "Remind me later");
});

test("an opened ship ask offers no Other…, shows its reviewable work, and opens diffs in bb", async () => {
  const head = "99067ca2ac4a992b01eaef221a8728122aad0213";
  const summary = A.makeShipSummary({
    head,
    mergeBase: "0".repeat(40),
    crewBranch: "scott/bbp-155",
    pr: pr285(head, {
      title: "fix(captain): direct-ship script follow-ups (BBP-155)",
      state: "draft",
    }),
    reviewRounds: 1,
    commits: [{ sha: head, subject: "fix(captain): address direct-ship follow-ups" }],
    files: [
      A.fileChange("plugins/captain/skills/captain-ship/SKILL.md", 3, 3),
      A.fileChange("plugins/captain/skills/captain-ship/scripts/direct-ship.mjs", 132, 39),
    ],
    totalAdditions: 135,
    totalDeletions: 42,
    checks: A.makeShipChecks({ passed: 4 }),
    checksCapturedAt: NOW - 60_000,
  });
  const shipItem = A.makeShipAsk(summary, {
    task: "PLUG-8",
    since: decision.since,
    text: "Ship BBP-155: Direct-ship script follow-ups",
    detail: "",
  });
  const liveHead = watchLiveHead();
  const review = A.deferred<ShipReviewResult>();
  const { slot, card } = await renderCard([shipItem], { shipReview: () => review.promise });
  await openItem(slot);
  U.noBtns(slot, "Other…");
  // What was stored with the ask shows before its live review arrives.
  U.hasText(card, "Review passed · 1 round", "4 checks passed", "2 files", "+135", "−42");
  const prLink = U.link(slot, "Open PR #285 on GitHub");
  // The same GitHub PR link the Running rows use: browser-owned, so bb opens github.com outside bb.
  expect(U.attr(prLink, "data-testid")).toBe("ship-pr-link");
  expectBrowserLink(prLink, PR_285_URL);
  expect(prLink.textContent).toBe("#285");
  expect(prLink.title).toBe(
    "Open draft PR #285 on GitHub: fix(captain): direct-ship script follow-ups (BBP-155), into main at 99067ca",
  );
  // The size has no commit count: View diff opens the PR in Source Control once live head matches.
  U.noText(U.byId(slot, "ship-work-summary"), /commit/u);

  review.resolve({ summary, unavailableReason: null, liveHead: "matched" });
  await waitFor(() => expect(liveHead()).toBe("matched"));

  // View diff asks Source Control to open the PR's Review tab beside the Captain thread once live head matches.
  await withSourceControl(async (taken) => {
    U.clickBtn(slot, "View diff");
    expect(taken).toEqual([{ url: PR_285_URL, threadId: CAPTAIN, navigating: false }]);
    expect(slot.inspection.navigateCalls).toEqual([]);
  }, false);

  // When Source Control is unavailable and live head matched, View diff falls back to opening the PR on GitHub.
  U.clickBtn(slot, "View diff");
  U.openUrls(slot, PR_285_URL);
});

test("View diff on a PR opens Source Control only when live head matches; pending, failed, and moved open pinned compare", async () => {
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

  // 1. Lookup pending -> opens pinned compare, then switches to Source Control once live head matches.
  await withSourceControl(async (taken) => {
    const liveHead = watchLiveHead();
    const pendingReview = A.deferred<ShipReviewResult>();
    const { slot, of } = renderShip(baseSummary, () => pendingReview.promise);
    await openItem(slot);
    await waitFor(() => expect(of("shipReview").length).toBe(1));
    U.clickBtn(slot, "View diff");
    expect(taken).toEqual([]);
    U.openUrls(slot, pinnedCompareUrl);

    // 4. Head matched -> opens Source Control for the live PR.
    pendingReview.resolve(reviewOf(baseSummary, "matched"));
    await waitFor(() => expect(liveHead()).toBe("matched"));
    U.clickBtn(slot, "View diff");
    expectSc(taken);
    expect(slot.inspection.navigateCalls).toHaveLength(1);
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

  // 5. Warm Retry after a matched head -> pinned compare while refetch is in flight, never stale Source Control match.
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
    expect(taken).toHaveLength(1);
    U.openUrls(slot, pinnedCompareUrl);

    slowRefresh.resolve(reviewOf({ ...staleChecks, headMoved: moved }, "moved"));
    await U.findId(slot, "ship-head-moved");
    U.clickBtn(slot, "View diff");
    expect(taken).toHaveLength(1);
    U.openUrls(slot, pinnedCompareUrl, pinnedCompareUrl);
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

test("Show more shows only when the text is clipped, follows growth, same-paint measure, and refetched text", async () => {
  const plain = await renderCard();
  U.hasText(plain.card, "Builds re-download deps.");
  U.noBtns(plain.slot, /^Show (?:more|less)$/u);
  cleanup();

  const samePaint = layOut({ lines: 0, content: 0 });
  const zero = await renderCard();
  U.noBtns(zero.slot, "Show more");
  // bb's renderer fills the box after the first commit; the browser measures before it paints.
  samePaint.measure({ lines: 2, content: 4 });
  expect(U.btn(zero.slot, "Show more")).not.toBeNull();
  samePaint.restore();
  cleanup();

  const layout = layOut({ lines: 2, content: 2 });
  let detail = decision.detail;
  const { slot, card } = await renderCard(() => [{ ...decision, detail } as QueueItem]);
  // The whole text shows, with nothing to open.
  U.hasText(card, "Builds re-download deps.");
  U.noBtns(slot, "Show more");
  // Content grows under a box that stays two lines tall.
  layout.relayout({ lines: 2, content: 4 });
  U.clickBtn(slot, "Show more");
  expect(U.expanded(U.btn(slot, "Show less"))).toBe("true");
  U.hasText(card, "Redis is shared.");
  U.clickBtn(slot, "Show less");
  layout.relayout({ lines: 2, content: 2 });
  U.noBtns(slot, "Show more");
  // A refetch brings a longer text for the same ask; the two-line box stays two lines tall.
  detail =
    "Builds re-download deps. Redis is shared. SQLite is per runner, and it needs no network.";
  layout.resize({ lines: 2, content: 4 });
  await slot.experimental_invalidateRpc([asksTag(CAPTAIN)]);
  await waitFor(() => U.hasText(card, "needs no network"));
  expect(U.btn(slot, "Show more")).not.toBeNull();
});

test("Show more keeps focus as it turns into Show less, and gives it to the banner when the text now fits", async () => {
  const layout = layOut({ lines: 2, content: 4 });
  const { slot, inputsOf, card } = await renderCard();
  const more = U.btn(slot, "Show more");
  // Full width and 44px tall, with a visible keyboard outline.
  U.tokens(more, `${FOCUS_OUTLINE} h-11 w-full`);
  expect(more.title).toBe("Show more");
  expect(
    document.getElementById(U.attr(more, "aria-controls")!)?.hasAttribute("data-captain-text"),
  ).toBe(true);
  act(() => more.focus());
  fireEvent.click(more);
  expect(U.btn(slot, "Show less")).toBe(more);
  expect(U.expanded(more)).toBe("true");
  // Open, the box holds every line, as it does in a browser.
  layout.relayout({ lines: 2, content: 4 });
  U.focused(more);
  fireEvent.click(more);
  U.focused(more);
  expect(U.btn(slot, "Show more")).toBe(more);
  expect(U.expanded(more)).toBe("false");

  // Wider while open, or shorter after a refetch: the box now holds it all.
  fireEvent.click(more);
  layout.relayout({ lines: 4, content: 4 });
  const less = U.btn(slot, "Show less");
  act(() => less.focus());
  fireEvent.click(less);
  U.noBtns(slot, /^Show (?:more|less)$/u);
  U.focused(card);
  // The next Enter was meant for the toggle: it answers nothing.
  U.key(card, "Enter");
  await U.settle();
  expect(inputsOf("resolveAsk")).toEqual([]);
});

test("the next item starts collapsed, whatever the last one showed", async () => {
  layOut({ lines: 2, content: 4 });
  const { slot } = await renderCard([decision, access]);
  await openItem(slot, access.key);
  U.clickBtn(slot, "Show more");
  await openItem(slot);
  expect(U.expanded(U.btn(itemRow(slot), "Show more"))).toBe("false");
});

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

test("an empty queue opens Overview; failing crew never reports All clear and still lets asks be answered", async () => {
  const { slot, calls } = render(CAPTAIN, []);
  const overview = await U.findBtn(slot, "Overview");
  expect(overview.parentElement!.textContent).toBe("All clear");
  expect(slot.queryByRole("list")).toBeNull();
  fireEvent.click(overview);
  expect(slot.experimental_panelCalls).toEqual([OVERVIEW_OPEN_CALL]);
  expect(calls.map(({ method }) => method).sort()).toEqual([
    "activeTasks",
    "asks",
    "captains",
    "crew",
    "notes",
  ]);
  cleanup();

  const emptyFail = render(CAPTAIN, [], { crewFails: true }).slot;
  const problem = await emptyFail.findByText("Couldn’t load crew");
  expect(problem.title).toContain("bb did not answer");
  expect(emptyFail.queryByText("All clear")).toBeNull();
  U.clickBtn(emptyFail, "Overview");
  expect(emptyFail.experimental_panelCalls).toEqual([OVERVIEW_OPEN_CALL]);
  cleanup();

  const askFail = await renderCard([decision], { crewFails: true });
  U.hasText(askFail.card, "Couldn’t load crew", "Pick the cache backend");
  U.clickBtn(askFail.slot, "SQLite");
  await expectResolve(askFail.inputsOf, { askId: "a1", answer: "SQLite" });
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
  [
    "already open at mount keeps its tab",
    {
      open: true,
      selectedKey: "info",
      tabs: [
        { key: "info", title: "Info", status: null, closable: false, detail: { kind: "info" } },
      ],
    },
  ],
  ["closed is never opened", { open: false, selectedKey: null, tabs: [] }],
])("a Captain's panel %s", async (_label, panelTabs) => {
  const { slot, of } = render(CAPTAIN, [decision], { panelTabs });
  await waitFor(() => expect(of("asks").length).toBeGreaterThan(0));
  await U.settle();
  expect(slot.inspection.experimental_panelCalls).toEqual([]);
});

test("changing the selected side-panel tab does not rerender CaptainGate or Banner", async () => {
  const mkTab = (
    key: string,
    title: string,
    detail: Record<string, unknown>,
    closable = false,
  ) => ({
    key,
    title,
    status: null,
    closable,
    detail: detail as never,
  });
  const tabs = [
    mkTab("info", "Info", { kind: "info" }),
    mkTab("source-control:changes", "Changes", {
      kind: "plugin",
      pluginId: "source-control",
      tab: { id: "changes", context: { kind: "thread" }, availability: "fixed" },
      params: null,
    }),
    mkTab("file:README.md", "README.md", { kind: "file", path: "README.md" }, true),
  ];
  sdkHooks.setPanelTabs({ open: true, selectedKey: "info", tabs });

  const renderCounts = { captains: 0, asks: 0 };
  sdkHooks.onRpcQuery((m) => void ((m === "captains" || m === "asks") && (renderCounts[m] += 1)));

  const { slot } = await renderCard();
  const before = { ...renderCounts };
  expect(before.captains).toBeGreaterThan(0);
  expect(before.asks).toBeGreaterThan(0);

  for (const selectedKey of ["source-control:changes", "file:README.md"])
    act(() => sdkHooks.setPanelTabs({ open: true, selectedKey, tabs }));
  expect(renderCounts).toEqual(before);

  // OverviewOnOpen itself is still subscribed: closing and reopening onto Info opens Overview without rerendering the gate.
  act(() => sdkHooks.setPanelTabs({ open: false, selectedKey: "file:README.md", tabs }));
  act(() => sdkHooks.setPanelTabs({ open: true, selectedKey: "info", tabs }));
  expect(slot.inspection.experimental_panelCalls).toEqual([OVERVIEW_OPEN_CALL]);
  expect(renderCounts).toEqual(before);
});

test("an opened ship ask ignores implicit Enter, answers Hold on Don’t ship, and accepts legacy Merge", async () => {
  const { slot, inputsOf } = renderShipAsk(A.makeShipSummary());
  await openItem(slot);
  const card = U.byId(slot, "captain-needs-you");
  act(() => card.focus());
  U.key(card, "Enter");
  expect(inputsOf("resolveAsk")).toEqual([]);
  const ship = U.btn(slot, /^Ship ?Recommended$/u);
  expect(ship.title).toBe("Ship — ships PR #402 into main");
  act(() => ship.focus());
  expect(fireEvent.keyDown(ship, { key: "Enter" })).toBe(false);
  expect(inputsOf("resolveAsk")).toEqual([]);
  const hold = U.btn(slot, "Don’t ship");
  expect(hold.title).toContain("keep open without shipping");
  fireEvent.click(hold);
  await expectResolve(inputsOf, { askId: "a1", answer: "Hold" });
  cleanup();

  // Compatibility: a pre-rename ship ask with legacy option renders Ship and submits Ship.
  const legacy = A.renderShipBanner(banner, { ask: { options: ["Merge", "Hold"] } });
  await openItem(legacy.slot);
  U.clickBtn(legacy.slot, /^Ship ?Recommended$/u);
  await expectResolve(legacy.inputsOf, { askId: "a1", answer: "Ship" });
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

test("Ship stays primary while its preview loads, when it is unavailable, and beside a leading link", async () => {
  const loading = A.renderShipBanner(banner, { preview: null, pendingReview: true }).slot;
  await openItem(loading);
  expect(U.attr(U.byId(loading, "captain-ship-ask"), "aria-busy")).toBe("true");
  expectShipPrimary(U.btn(loading, /^Ship ?Recommended$/u));
  cleanup();

  const missing = A.renderShipBanner(banner, { summary: null }).slot;
  await U.findId(missing, "ship-error-reason");
  expectShipCautioned(missing);
  cleanup();

  const link = { url: "https://example.com/preview", label: "Open preview", bbBrowser: false };
  const { slot } = A.renderShipBanner(banner, { ask: { link } });
  await openItem(slot);
  const ship = U.btn(slot, /^Ship ?Recommended$/u);
  expectShipPrimary(ship);
  // The link comes first, outside the answers' own row.
  U.follows(U.btn(slot, /Open preview/u), ship.parentElement!);
  expect(U.buttonNames(ship.parentElement!)).toEqual([
    "ShipRecommended",
    "Don’t ship",
    "Remind me later",
  ]);
});

test.each([
  [
    "ship ask labels stale snapshot checks and keeps Ship primary when head moved",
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
  expectShipCautioned(slot);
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

test.each(["answered", "failed"] as const)(
  "Other on a second ask stays editable and focused when the first submit is %s",
  async (result) => {
    const { slot, response } = await startOtherSubmit([decision, access], "Read-only, for one day");
    await openItem(slot);
    const second = await openOther(slot);
    U.change(second, "Use the shared cache");
    const [editable, cancelable] = [!second.readOnly, !U.btn(slot, "Cancel").disabled];
    await act(async () =>
      result === "failed"
        ? response.reject(new Error("Access answer failed"))
        : response.resolve(ANSWERED),
    );
    U.focused(second);
    expect(otherBox(slot)).toBe(second);
    expect([second.value, editable, cancelable]).toEqual(["Use the shared cache", true, true]);
    // A refusal is the banner's to say, not this ask's, and the refused ask can be answered again.
    const alert = slot.queryByRole("alert");
    expect(alert?.textContent ?? null).toBe(result === "failed" ? "Access answer failed" : null);
    expect(itemRow(slot).contains(alert)).toBe(false);
    if (result === "answered") return U.hasText(itemRow(slot, access.key), "Sent");
    await openItem(slot, access.key);
    expect(U.btn(slot, /^Grant read-only ?Recommended$/u)).toBeDefined();
  },
);

test("refreshing the final ask away keeps focus on the banner through All clear", async () => {
  let items: QueueItem[] = [access];
  const { slot, response } = await startOtherSubmit(() => items, "Read-only, for one day");
  items = [];
  await inv(slot);
  const status = await slot.findByText("All clear");
  expect(document.activeElement).not.toBe(document.body);
  expect(document.activeElement?.contains(status)).toBe(true);
  await act(async () => response.resolve(ANSWERED));
});

test("a typed and a clicked answer on their way each keep their row, take no second answer, and leave once delivered", async () => {
  const delivered = new Set<string>();
  const release = new Map<string, () => void>();
  const { slot, of } = await startOtherSubmit(
    () => [decision, access].filter((item) => !delivered.has(item.key)),
    "Read-only for a day",
    ({ askId }) =>
      new Promise((done) =>
        release.set(askId, () => (delivered.add(`ask:${askId}`), done(ANSWERED))),
      ),
  );
  const sending = (key: string) => {
    U.hasText(itemRow(slot, key), "Sending…");
    // Nothing in the row opens it or answers it.
    expect(within(itemRow(slot, key)).queryByRole("button")).toBeNull();
  };
  sending(access.key);
  await openItem(slot);
  U.clickBtn(slot, "SQLite");
  await waitFor(() => expect(of("resolveAsk")).toHaveLength(2));
  [access.key, decision.key].forEach(sending);
  expect(rowKeys(slot)).toEqual([access.key, decision.key]);

  await act(async () => release.get("a2")!());
  await inv(slot);
  await waitFor(() => expect(rowKeys(slot)).toEqual([decision.key]));
  sending(decision.key);
  await act(async () => release.get("a1")!());
  await inv(slot);
  await slot.findByText("All clear");
  expect(of("resolveAsk").map((call) => call.input)).toEqual([
    { askId: "a2", answer: "Read-only for a day" },
    { askId: "a1", answer: "SQLite" },
  ]);
});

test("an ask that opened by itself keeps its half-typed answer when another arrives, and can then close", async () => {
  let asks: QueueItem[] = [decision];
  const { slot } = render(CAPTAIN, () => asks);
  const box = await openOther(slot);
  U.change(box, "Valkey, if");
  asks = [decision, access];
  await inv(slot);
  await waitFor(() => expect(rowKeys(slot)).toEqual([access.key, decision.key]));
  expect(otherBox(slot)).toBe(box);
  expect(box.value).toBe("Valkey, if");
  U.focused(box);
  U.clickBtn(slot, "Pick the cache backend");
  expect(slot.container.querySelector("[data-open]")).toBeNull();
});

test("an ask taken away while its answer is typed gives focus to the banner", async () => {
  let asks: QueueItem[] = [decision, access];
  const { slot } = render(CAPTAIN, () => asks);
  await openItem(slot, access.key);
  U.focused(await openOther(slot));
  asks = [decision];
  await inv(slot);
  await waitFor(() => expect(slot.queryByRole("textbox")).toBeNull());
  U.focused(U.byId(slot, "captain-needs-you"));
});

test("a focused Ship that a new commit takes off its row gives focus to the row", async () => {
  const summary = A.makeShipSummary();
  let liveHead: ShipReviewResult["liveHead"] = "matched";
  const { slot } = render(CAPTAIN, [A.makeShipAsk(summary), access], {
    shipReview: () => ({ summary, unavailableReason: null, liveHead }),
  });
  const ship = await U.findBtn(slot, "Ship BBP-282");
  await waitFor(() => expect(ship.disabled).toBe(false));
  act(() => ship.focus());
  liveHead = "moved";
  await act(() => slot.experimental_invalidateRpc(null));
  await waitFor(() => U.hasText(itemRow(slot), "New commit"));
  U.noBtns(slot, "Ship BBP-282");
  U.focused(U.btn(itemRow(slot), /Ship ask banner layout/u));
});

test("a sent answer's row leaving keeps focus on the banner, and the ask left opens ready to answer", async () => {
  const response = delayedAnswer();
  let recorded = false;
  const { slot, of } = await startOtherSubmit(
    () => [decision, ...(recorded ? [] : [access])],
    "Read-only, for one day",
    ({ askId }) => (askId === access.id ? response.promise : Promise.resolve(ANSWERED)),
  );
  // Still on its way: neither refused, which would open it again, nor with the Captain.
  U.hasText(itemRow(slot, access.key), "Sending…");
  expect(slot.queryByRole("textbox")).toBeNull();
  recorded = true;
  await inv(slot);
  await waitFor(() => expect(rowKeys(slot)).toEqual([decision.key]));

  U.focused(U.byId(slot, "captain-needs-you"));
  // The one that is left opens by itself, ready to answer.
  U.clickBtn(slot, "SQLite");
  await waitFor(() =>
    expect(of("resolveAsk").at(-1)?.input).toEqual({ askId: "a1", answer: "SQLite" }),
  );
  await act(async () => response.resolve(ANSWERED));
});

test.each([
  ["empty", []],
  ["populated", [decision]],
] as [string, QueueItem[]][])(
  "an asks refresh error reports stale status and keeps the %s queue",
  async (_state, items) => {
    let failing = false;
    const { slot } = render(CAPTAIN, () => {
      if (failing) throw new Error("Asks RPC unavailable");
      return items;
    });
    await slot.findByText(items.length ? "Pick the cache backend" : "All clear");

    failing = true;
    await inv(slot);
    const stale = await slot.findByText("Couldn’t refresh questions");
    expect(slot.queryByText("All clear")).toBeNull();
    if (items.length) {
      expect(slot.getByText("Pick the cache backend")).toBeDefined();
    } else {
      const icon = stale.parentElement?.querySelector("[data-icon]");
      expect(U.attr(icon, "data-icon")).toBe("AlertTriangle");
      expect(icon?.getAttribute("class")).toContain("text-warning-text");
      expect(stale.title).toBe("Couldn’t refresh questions: Asks RPC unavailable");
    }

    failing = false;
    await inv(slot);
    await waitFor(() => expect(slot.queryByText("Couldn’t refresh questions")).toBeNull());
    if (!items.length) {
      const label = await slot.findByText("All clear");
      expect(U.attr(label.parentElement?.querySelector("[data-icon]"), "data-icon")).toBe("Check");
    }
  },
);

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

test("todo-only tasks read All clear; open asks come before the tasks under way", async () => {
  const { slot } = renderTasks([activeTasksFixture[3]!]);
  await slot.findByText("All clear");
  expect(slot.queryAllByRole("tab")).toEqual([]);
  cleanup();

  const open = await renderCard([decision], { tasks: activeTasksFixture });
  expect(open.slot.getByText("Pick the cache backend")).toBeDefined();
  expect(
    (await open.slot.findAllByRole("tab")).map((tab) => [
      tab.textContent,
      U.attr(tab, "aria-selected"),
    ]),
  ).toEqual([
    ["Needs you1", "true"],
    ["Running3", "false"],
  ]);
  U.noText(open.card, "BBP-162");
});

test("a task the user stopped leaves the Running count, reads Stopped, and goes last", async () => {
  const stopped = A.makeTaskItem({
    key: "BBP-150",
    title: "Scale servings",
    crew: A.makeCrew("stopped", "Implement", "thr_impl_150"),
  });
  const { tab, list } = await renderList([stopped, ...activeTasksFixture]);
  expect(tab.textContent).toBe("Running3");
  const rows = within(list).getAllByRole("listitem");
  U.hasText(rows.at(-1)!, "Scale servings", "Stopped");
  expect(U.attr(U.link(list, /BBP-150/u), "aria-description")).toBe(
    "Implement stopped until you continue it. Opens the Implement thread",
  );
  cleanup();
  // The last one running stops: nothing runs, and its row still says why.
  const alone = await renderList([stopped]);
  expect(alone.tab.textContent).toBe("Running");
  U.hasText(alone.list, "Stopped");
});

test("with no open ask, in-progress and in-review tasks replace All clear and open their crew thread", async () => {
  const { slot, tab, list } = await renderList(activeTasksFixture);
  expect(slot.queryByText("All clear")).toBeNull();
  expect(tab.textContent).toBe("Running3");
  // Each row says what its task waits for; the full wording is in its description.
  U.hasText(list, "Direct-ship script follow-upsBBP-155Ready");
  U.hasText(U.link(list, /BBP-158/u), "Ship asks show reviewable work", "Review");
  U.hasText(U.link(list, /BBP-162/u), "Captain banner mobile layout", "Build");
  U.noText(list, "BBP-170");
  expect(U.link(list, /BBP-158/u).title).toMatch(/\nReview running\nOpens the Review thread$/u);
  expect(U.attr(U.link(list, /BBP-158/u), "aria-description")).toBe(
    "Review running. Opens the Review thread",
  );

  const row = U.link(slot, /BBP-162/u);
  expect(U.attr(row, "href")).toContain("thr_impl_162");
  // Ctrl- and middle-click are bb's own: it opens the href in a split or a new tab.
  for (const init of [{ ctrlKey: true }, { metaKey: true }, { button: 1 }]) {
    const seen = vi.fn((event: MouseEvent) => {
      const taken = event.defaultPrevented;
      event.preventDefault();
      return taken;
    });
    document.addEventListener("click", seen, { once: true });
    fireEvent.click(row, init);
    expect(seen).toHaveReturnedWith(false);
  }
  expect(slot.inspection.navigateCalls).toEqual([]);
  // Enter on a link arrives as a click.
  expect(fireEvent.click(row)).toBe(false);
  U.toThread(slot, "thr_impl_162", { split: true });
  U.clickBtn(slot, "Overview");
  expect(slot.experimental_panelCalls).toEqual([OVERVIEW_OPEN_CALL]);
});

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
const [PR_42, PR_43] = [U.pr(42), U.pr(43)];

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

test("a waiting-on-ship row opens its crew thread, and with none left, its change: the Source Control page for a PR, the pinned compare for a direct ship", async () => {
  const { slot } = await renderList([
    waitingOnShip("BBP-301", { sourceControl: PR_LINK }),
    waitingOnShip("BBP-302", { sourceControl: DIRECT_LINK }),
    waitingOnShip("BBP-303", {
      crew: A.makeCrew("idle", "Implement", "thr_impl_303"),
      sourceControl: DIRECT_LINK,
    }),
  ]);
  const [prRow, direct] = [U.link(slot, /BBP-301/u), U.link(slot, /BBP-302/u)];
  expect([U.attr(prRow, "href"), U.attr(direct, "href")]).toEqual([
    PR_CHANGE_HREF,
    DIRECT_COMPARE_HREF,
  ]);
  expect(U.attr(prRow, "title")).toContain("Open PR #42 in Source Control");
  expect(U.attr(direct, "title")).toContain("Compare main...0123456 on GitHub");

  // Each opens through bb, so the external compare never navigates bb away.
  fireEvent.click(prRow);
  fireEvent.click(direct);
  const crewed = U.link(slot, /BBP-303/u);
  expect(crewed.title).toBe(
    "BBP-303 BBP-303 waits on ship\nWaiting on ship\nOpens the Implement thread",
  );
  fireEvent.click(crewed);
  expect(slot.inspection.navigateCalls).toEqual([
    { method: "openUrl", url: PR_CHANGE_HREF },
    { method: "openUrl", url: DIRECT_COMPARE_HREF },
    { method: "toThread", threadId: "thr_impl_303", options: { split: true } },
  ]);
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

test("a row keeps focus while its task goes from review to ship", async () => {
  const crew = A.makeCrew("idle", "Implement", "thr_impl_321");
  let tasks = [waitingOnShip("BBP-321", { ready: false, crew: { ...crew, state: "working" } })];
  const { slot } = renderTasks(() => tasks);
  const row = await slot.findByRole("link", { name: /BBP-321 ?Build/u });
  row.focus();
  tasks = [waitingOnShip("BBP-321", { crew, sourceControl: PR_LINK, pullRequests: [PR_42] })];
  await inv(slot, activeTasksTag(CAPTAIN));
  await waitFor(() => U.hasText(row, "Ready"));
  expect(U.link(slot, /BBP-321/u)).toBe(row);
  U.focused(row);
});

test("a waiting-on-ship row with a PR links that PR on GitHub, in the browser, beside the row link", async () => {
  const { slot } = await renderList([
    waitingOnShip("BBP-331", { sourceControl: PR_LINK, pullRequests: [PR_42] }),
    waitingOnShip("BBP-332", {
      crew: A.makeCrew("idle", "Implement", "thr_impl_332"),
      sourceControl: PR_LINK,
      pullRequests: [U.pr(377)],
    }),
  ]);
  const [row, prLink] = [U.link(slot, /BBP-331/u), U.link(slot, "PR #42 on GitHub")];
  expect(U.attr(prLink, "data-testid")).toBe("captain-task-pr-link");
  // One PR: no overflow.
  expect(U.queryId(slot, "captain-task-pr-overflow")).toBeNull();
  // An explicit target keeps the anchor browser-owned: github.com opens in the browser, not in bb.
  expectBrowserLink(prLink, PR_42.url);
  expect(prLink.textContent).toBe("PR #42");
  // The row still opens its change.
  expect(U.attr(row, "href")).toBe(PR_CHANGE_HREF);
  // In the same row after its link, never nested in it: its own focus stop, in reading order.
  expect(row.contains(prLink)).toBe(false);
  expect(prLink.closest("li")).toBe(row.closest("li"));
  U.follows(row, prLink);
  prLink.focus();
  U.focused(prLink);
  row.focus();
  U.focused(row);

  // The PR link uses the banner's press/hover tokens and stays shrink-0 beside the truncating title.
  U.tokens(prLink, `${TEXT_ACTION_PRESS} ${TAP} shrink-0`);
  expect(slot.getByText("BBP-331 waits on ship").classList.contains("truncate")).toBe(true);
  // Clicking the PR link opens no row: bb records no navigation of its own.
  fireEvent.click(prLink);
  expect(slot.inspection.navigateCalls).toEqual([]);

  // With a crew the row opens its thread, and the PR link still opens the PR.
  const [crewRow, crewPr] = [U.link(slot, /BBP-332/u), U.link(slot, "PR #377 on GitHub")];
  U.follows(crewRow, crewPr);
  expect(crewRow.closest("li")!.querySelectorAll("a, button")).toHaveLength(2);
  expect(crewPr.closest("li")).toBe(crewRow.closest("li"));
  fireEvent.click(crewPr);
  fireEvent.click(crewRow);
  U.toThread(slot, "thr_impl_332", { split: true });
});

test("a row with several candidate PRs links the first and lists every one behind +N", async () => {
  const { slot } = await renderList([
    waitingOnShip("BBP-335", { sourceControl: PR_LINK, pullRequests: [PR_42, PR_43] }),
  ]);
  const [row, first, more] = [
    U.link(slot, /BBP-335/u),
    U.link(slot, "PR #42 on GitHub"),
    U.btn(slot, "+1 more PR: #43"),
  ];
  expect(isSdkUrlLink(first)).toBe(true);
  expect(first.textContent).toBe("PR #42");
  expect(slot.queryByRole("link", { name: "PR #43 on GitHub" })).toBeNull();
  expect(more.textContent).toBe("+1");
  expect(U.attr(more, "aria-haspopup")).toBe("menu");
  U.tokens(more, `${TEXT_ACTION_PRESS} ${TAP}`);
  // Both are siblings after the row link, in reading order, each its own focus stop.
  expect(row.contains(first) || row.contains(more)).toBe(false);
  U.follows(first, more);
  expect(more.parentElement?.lastElementChild).toBe(more);

  act(() => more.focus());
  U.key(more, "Enter");
  const items = within(document.body).getAllByRole("menuitem");
  expect(items.map((i) => U.attr(i, "aria-label"))).toEqual([
    "PR #42 on GitHub",
    "PR #43 on GitHub",
  ]);
  items.forEach((item, i) => expectBrowserLink(item, [PR_42, PR_43][i]!.url));
  // Each opens in the browser: bb records no navigation, and the row does not open.
  fireEvent.click(items[1]!);
  fireEvent.click(first);
  expect(slot.inspection.navigateCalls).toEqual([]);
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
  const frame = loadingSlot.container.querySelector("[data-captain-empty]");
  expect(frame?.childNodes).toHaveLength(0);
  expect(frame?.classList.contains("empty:hidden")).toBe(true);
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

test("active tasks preserve server order; each says what it waits for, and only one with crew is a link", async () => {
  const ordered: CaptainTaskItem[] = (
    [
      ["BBP-205", "Errored crew run", { crew: A.makeCrew("errored", "Implement", "thr_err") }],
      ["BBP-204", "Needs user input", { crew: A.makeCrew("needs-input", "Implement", "thr_ni") }],
      ["BBP-203", "Ready to ship", { status: "in_review", ready: true, crew: null }],
      ["BBP-202", "Implement running", { crew: A.makeCrew("working", "Implement", "thr_w") }],
      ["BBP-201", "Plain in progress", { crew: null }],
    ] as [string, string, Partial<CaptainTaskItem>][]
  ).map(([k, title, extra], i) =>
    A.makeTaskItem({ key: k, title, updatedAt: NOW - (5 - i) * 1_000, ...extra }),
  );
  const { slot, list } = await renderList(ordered);
  const rows = [...list.querySelectorAll("li")];
  expect(rows.map((row) => row.querySelector("[data-captain-row-task]")!.textContent)).toEqual(
    ordered.map((t) => t.key),
  );
  const said = [
    ["BBP-205", "Errored", "Implement errored"],
    ["BBP-204", "Needs you", "Implement needs input"],
    ["BBP-203", "Ready", "Waiting on ship"],
    ["BBP-202", "Build", "Implement working"],
    ["BBP-201", "In progress", "In progress"],
  ] as const;
  said.forEach(([key, shown, full], n) => {
    const [row, crew] = [rows[n]!, ordered[n]!.crew];
    // The short status shows; the full wording stays in its tooltip and description.
    expect(row.textContent, key).toMatch(new RegExp(`${key}${shown}$`, "u"));
    expect(row.querySelector<HTMLElement>("[title]")!.title, key).toBe(
      [`${key} ${ordered[n]!.title}`, full]
        .concat(key === "BBP-204" ? "Blocked on you: it waits on a bb question or approval" : [])
        .concat(crew === null ? [] : "Opens the Implement thread")
        .join("\n"),
    );
    expect(row.querySelectorAll("a, button"), key).toHaveLength(crew === null ? 0 : 1);
  });
  fireEvent.click(U.link(list, /BBP-202/u));
  U.toThread(slot, "thr_w");
});

test("a refresh that fails keeps the tasks and offers Retry; a focused row that leaves gives focus to the banner", async () => {
  let failRefresh = false;
  let tasks: CaptainTaskItem[] = activeTasksFixture;
  const { slot, tab } = await renderList(() => tasks, { tasksFails: () => failRefresh });
  failRefresh = true;
  await inv(slot, activeTasksTag(CAPTAIN));
  const problem = await slot.findByText("Couldn’t refresh tasks");
  expect(problem.title).toContain("Tasks did not answer");
  expect(tab.textContent).toBe("Running3");
  failRefresh = false;
  await U.clickFound(slot, "Retry");
  await waitFor(() => expect(slot.queryByText("Couldn’t refresh tasks")).toBeNull());

  const rowLink = U.link(slot, /BBP-162/u);
  rowLink.focus();
  U.focused(rowLink);
  tasks = activeTasksFixture.slice(0, 2);
  await inv(slot, activeTasksTag(CAPTAIN));
  await waitFor(() => expect(tab.textContent).toBe("Running2"));
  U.focused(U.byId(slot, "captain-needs-you"));

  U.link(slot, /BBP-158/u).focus();
  tasks = [];
  await inv(slot, activeTasksTag(CAPTAIN));
  await slot.findByText("All clear");
  U.focused(slot.container.querySelector('[data-bb-plugin="captain"]'));
});

test("guided steps mount without a starting style, so opening their row does not flash", async () => {
  const { slot } = render(CAPTAIN, [
    A.makeAsk({
      askKind: "access",
      options: [],
      steps: [{ title: "Confirm setup", action: { kind: "confirm" } }, ...A.SAMPLE_STEPS],
    }),
  ]);
  const step = (await slot.findByText("Confirm setup")).closest('li[data-step="now"]');
  const steps = step?.closest("[data-captain-steps]");
  expect(steps?.querySelectorAll("li")).toHaveLength(3);
  expect(steps?.outerHTML).not.toContain("starting:");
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

test("with everything snoozed, All clear keeps the snoozed count, which opens Overview's Snoozed", async () => {
  const { slot } = render(CAPTAIN, [{ ...decision, snoozedUntil: Date.now() + 3_600_000 }]);
  await slot.findByText("All clear");
  const chip = U.btn(slot, "1 snoozed: open the list");
  expect(chip.textContent).toBe("1");
  fireEvent.click(chip);
  expect(slot.experimental_panelCalls).toEqual([OVERVIEW_OPEN_CALL]);
});

describe("Other… drafts", () => {
  test("a half-typed answer survives a remount and a reload, and goes once sent", async () => {
    U.change(await openOther(render(CAPTAIN, [decision]).slot), "Valkey, if");
    cleanup();
    // A reload: nothing kept in memory, only what localStorage holds.
    resetDraftCache();
    const second = render(CAPTAIN, [decision]);
    expect((await U.findBtn(second.slot, "Other…")).hasAttribute("data-captain-other-draft")).toBe(
      true,
    );
    const box = await openOther(second.slot);
    expect(box.value).toBe("Valkey, if");
    submitOther(box, "Valkey, if it is free");
    await expectResolve(second.inputsOf, { askId: "a1", answer: "Valkey, if it is free" });
    await waitFor(() =>
      expect(Object.keys(window.localStorage).some((k) => k.includes("other-draft"))).toBe(false),
    );
  });

  test("Alt/Shift-click prefills Other… on decisions; on a ship ask Shift-click prefills Hold, never Ship", async () => {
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
    expect(inputsOf("resolveAsk")).toEqual([]);
    cleanup();

    const ship = await renderCard([
      { ...decision, askKind: "ship" as const, options: ["Ship", "Hold"] },
    ]);
    await openItem(ship.slot);
    expect(U.btn(ship.slot, /^Ship/u).title).not.toContain("Shift-click");
    fireEvent.click(U.btn(ship.slot, "Don’t ship"), { shiftKey: true });
    const shipBox = otherBox(ship.slot);
    expect(shipBox.value).toBe("Hold ");
    submitOther(shipBox, "Ship");
    await ship.slot.findByText(/Ship only with the Ship button/u);
    expect(ship.inputsOf("resolveAsk")).toEqual([]);
    submitOther(shipBox, "Hold until CI is green");
    await expectResolve(ship.inputsOf, { askId: "a1", answer: "Hold until CI is green" });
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

  test("shows its title, task key and plan, with Approve, Request changes and Hold and no Other…", async () => {
    const { slot, card } = await renderCard([planAsk]);
    U.hasText(card, "Approve the plan for plan asks", "BBP-268");
    const text = card.querySelector<HTMLElement>("[data-captain-text]")!;
    U.hasText(text, "Add the kind.");
    // While bb's Markdown loads, a hidden copy of the shown lines holds the box's
    // height; the browser wraps it at the box's width.
    const reserve = text.querySelector("[data-plan-reserve]");
    expect(reserve?.getAttribute("aria-hidden")).toBe("true");
    const lines = [...(reserve?.querySelectorAll("[data-text]") ?? [])];
    expect(lines.map((line) => line.getAttribute("data-text"))).toEqual([
      "Plan",
      "1. Add the kind.",
      "2. Render the banner.",
      "3. Write the docs.",
    ]);
    for (const name of ["Approve", "Request changes", "Hold", "Read plan"])
      expect(U.btn(slot, name)).toBeDefined();
    U.noBtns(slot, "Other…");
    expect(slot.queryByText("Recommended")).toBeNull();
  });

  test("Approve and Hold answer at once, and a refused send keeps the box and its text", async () => {
    for (const answer of ["Hold", "Approve"]) {
      const { slot, inputsOf } = render(CAPTAIN, [planAsk]);
      await U.clickFound(slot, answer);
      await expectResolve(inputsOf, { askId: "a9", answer });
      cleanup();
    }
    const { slot, box } = await openPlanFeedback({
      resolve: () => Promise.reject(new Error('a9 was already answered "Approve"')),
    });
    U.change(box, "Keep it");
    U.clickBtn(slot, "Send changes");
    await waitFor(() => U.hasText(U.byId(slot, "captain-needs-you"), "already answered"));
    expect(planBox(slot).value).toBe("Keep it");
  });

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

  test("cancel a revision then hold the plan", async () => {
    const { slot, inputsOf, card } = await renderCard([planAsk]);
    act(() => card.focus());
    U.key(card, "Enter");
    expect(inputsOf("resolveAsk")).toEqual([]);
    U.clickBtn(slot, "Request changes");
    const box = planBox(slot);
    U.focused(box);
    U.key(box, "1");
    expect(inputsOf("resolveAsk")).toEqual([]);
    U.key(box, "Escape");
    act(() => card.focus());
    U.clickBtn(slot, "Hold");
    await expectResolve(inputsOf, { askId: "a9", answer: "Hold" });
  });
});

test("a crew thread's plan-mode request shows its plan inline with a button to the thread's form, and no answers", async () => {
  const planReview: QueueItem = A.makeBlocked({
    key: "blocked:pint_plan",
    title: "approval: plan",
    interactionKind: "approval",
    plan: "## Plan\n\n1. Read the brief.\n2. Write the code.",
    task: "BBP-268",
    since: NOW - 5 * 60_000,
    formIndex: 0,
  });
  const { slot, inputsOf, card } = await renderCard([], { crew: [planReview] });
  U.hasText(card, "Implement plan waits for your review", "BBP-268", "Captain never answers it");
  U.hasText(card.querySelector("[data-captain-text]")!, "Write the code.");
  expect(U.btn(slot, "Review in thread")).toBeDefined();
  U.noBtns(slot, "Approve", "Request changes", "Hold", "Other…");
  expect(inputsOf("resolveAsk")).toEqual([]);
});

test("planReserve holds shown lines with heading flags and reads only the shown prefix", () => {
  const plan = "\n## Goal\n\nShip it.\n\n## Steps\n\n1. One\n2. Two\n3. Three\n4. Four\n";
  expect(planReserve(plan, 5).map(({ text, heading }) => [text, heading])).toEqual([
    ["Goal", true],
    ["Ship it.", false],
    ["Steps", true],
    ["1. One", false],
    ["2. Two", false],
  ]);
  // A long paragraph stays one line here; the browser wraps it at the box's width.
  const long = "word ".repeat(200);
  expect(planReserve(long, 5)).toEqual([{ at: 0, text: long.trim(), heading: false }]);

  const head = "## Plan\n\n1. Add the kind.\n2. Render the banner.\n3. Write the docs.\n";
  const huge = head + "- item\n".repeat(600_000); // about 4 MiB, the detail limit
  expect(planReserve(huge, 6)).toEqual([
    ...planReserve(head, 6),
    { at: head.length, text: "- item", heading: false },
    { at: head.length + 7, text: "- item", heading: false },
  ]);
  // One huge line is cut at the read budget instead of being copied whole.
  expect(planReserve("x".repeat(4 * 1024 * 1024), 6)[0]?.text.length).toBeLessThanOrEqual(4000);
  const started = performance.now();
  for (let run = 0; run < 100; run += 1) planReserve(huge, 12);
  expect((performance.now() - started) / 100).toBeLessThan(1);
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

test("maintenance polling pauses while hidden or disconnected and refreshes on return", async () => {
  const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
  try {
    const maintenanceStatus = vi.fn(() => ({
      enabled: true,
      actor: "operator",
      at: 1,
      reason: "Maintenance",
      blocked: "Task writes",
      stage: "frozen",
      operator: "Operator CLI",
      pending: { reports: 0, answers: 0, recoveries: 0, missedSchedules: 0 },
      decisions: [],
    }));
    const { slot } = A.renderCaptainBanner(banner, {
      rpc: { captains: () => ({ ids: [CAPTAIN], maintenance: true }), maintenanceStatus },
    });
    await act(() => U.settle(50));
    const step = async (ms: number) => {
      await act(async () => {
        vi.advanceTimersByTime(ms);
        await U.settle(20);
      });
    };
    const show = (value: DocumentVisibilityState) =>
      act(() => {
        visibility.mockReturnValue(value);
        document.dispatchEvent(new Event("visibilitychange"));
      });
    expect(maintenanceStatus).toHaveBeenCalledTimes(1);
    await step(30000);
    expect(maintenanceStatus).toHaveBeenCalledTimes(2);
    show("hidden");
    await step(60000);
    expect(maintenanceStatus).toHaveBeenCalledTimes(2);
    show("visible");
    await step(0);
    expect(maintenanceStatus).toHaveBeenCalledTimes(3);
    await slot.setRealtimeConnectionState("reconnecting");
    await step(60000);
    expect(maintenanceStatus).toHaveBeenCalledTimes(3);
    await slot.setRealtimeConnectionState("connected");
    await step(0);
    expect(maintenanceStatus).toHaveBeenCalledTimes(4);
    await step(30000);
    expect(maintenanceStatus).toHaveBeenCalledTimes(5);
  } finally {
    cleanup();
    vi.useRealTimers();
    visibility.mockRestore();
  }
});

test.each([null, "https://linear.app/example/issue/BBP-321"])(
  "queue task destination %s without an active task",
  async (taskUrl) => {
    const { slot } = A.renderCaptainBanner(banner, {
      asks: [A.makeAsk({ task: "BBP-321", taskUrl })],
    });
    const meta = await U.findId(slot, "captain-meta");
    U.hasText(meta, "BBP-321");
    expect(meta.querySelector("a")?.getAttribute("href") ?? null).toBe(taskUrl);
  },
);
