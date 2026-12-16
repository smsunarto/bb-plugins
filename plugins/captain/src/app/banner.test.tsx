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
import { DEFAULT_ICON_GLYPH } from "../contract/icon.ts";
import type { QueueItem } from "../contract/queue.ts";
import { activeTasksTag, asksTag, type CaptainTaskItem } from "../contract/rpc.ts";
import { takePullRequestReviews, type PullRequestReviewRequest } from "@bb-plugins/review-request";
import { toShipPreview, type ShipReviewResult, type ShipSummary } from "../contract/ship.ts";
import { DISCLOSURE_TOGGLE, TAP, TEXT_ACTION_PRESS } from "./banner-tokens.ts";
import { surface } from "@bb-plugins/ui/surface";
import { planReserve, useNow } from "./banner.tsx";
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
const planDecision = {
  ...decision,
  text: "Approve the plan · Board drag reorder",
  options: ["Approve", "Revise"],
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
const taskHref = (k: string) => `/plugins/scott-tasks/tasks/task/${k}`;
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
async function renderList(tasks: RenderOpts["tasks"], extra?: RenderOpts) {
  const view = renderTasks(tasks, extra);
  return { ...view, list: await U.findId(view.slot, "captain-in-progress-list") };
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
const expectShipDemoted = (s: Slot) => (
  U.noBtns(s, "Ship Recommended"),
  expect(U.btn(s, "Ship")).toBeTruthy()
);

async function renderCard(items: Parameters<typeof render>[1] = [decision], options?: RenderOpts) {
  const view = render(CAPTAIN, items, options);
  return { ...view, card: await U.findId(view.slot, "captain-needs-you") };
}

async function startOtherSubmit(
  asks: Parameters<typeof render>[1],
  answer: string,
  resolve?: RenderOpts["resolve"],
) {
  const response = delayedAnswer();
  const view = render(CAPTAIN, asks, { resolve: resolve ?? (() => response.promise) });
  submitOther(await openOther(view.slot), answer);
  await waitFor(() => expect(view.of("resolveAsk")).toHaveLength(1));
  return { ...view, response };
}

test("on a thread that is not a Captain, the banner reads only the Captain list and draws nothing", async () => {
  const { slot, calls } = render("thr_other", [decision]);
  await waitFor(() => expect(calls.map((c) => c.method)).toEqual(["captains"]));
  await U.settle();
  expect(U.queryId(slot, "captain-needs-you")).toBeNull();
  expect(calls.map((c) => c.method)).toEqual(["captains"]);
});

test("two items show readable tabs in queue order and one answer panel", async () => {
  const { slot, of, inputsOf } = render(CAPTAIN, [decision, access]);
  const tabs = await slot.findAllByRole("tab");
  expect(tabs.map((t) => t.textContent)).toEqual([
    "Grant the crew a deploy key40m",
    "Pick the cache backend40m",
  ]);
  expect(tabs[0]?.getAttribute("aria-selected")).toBe("true");
  U.hasText(slot.getByRole("tabpanel"), "PLUG-8");
  expect(U.btn(slot, "Grant read-only Recommended")).toBeDefined();
  expect(of("crew")).toHaveLength(1);

  fireEvent.click(tabs[1]!);
  expect(tabs[1]?.getAttribute("aria-selected")).toBe("true");
  U.noBtns(slot, /Grant read-only/u);
  U.clickBtn(slot, "SQLite");
  await expectResolve(inputsOf, { askId: "a1", answer: "SQLite" });
});

test("a lone item has no header unless something is snoozed, when header shows age and N later", async () => {
  const { slot, card } = await renderCard();
  expect(slot.queryByRole("tablist")).toBeNull();
  expect(slot.queryByRole("tab")).toBeNull();
  expect(slot.getAllByText("Pick the cache backend")).toHaveLength(1);
  U.noText(card, "waiting", "40m");
  // The panel is the banner's first row, with no divider above it.
  expect(card.firstElementChild?.id).toMatch(/-panel$/u);
  expect(U.attr(card, "aria-label")).toBe("Needs you, 1 item");
  cleanup();

  const snoozed = await renderCard([
    decision,
    { ...decision, key: "ask:a4", id: "a4", snoozedUntil: NOW + 60_000 },
  ]);
  expect(snoozed.slot.queryByRole("tablist")).toBeNull();
  expect(snoozed.slot.getByText("1 later")).toBeDefined();
  expect(snoozed.card.firstElementChild!.id).not.toMatch(/-panel$/u);
  expect(snoozed.card.firstElementChild!.textContent).toBe("40m1 later");
});

test("an item's task key sits on its title's line unless omitted or already in the title", async () => {
  const { slot } = await renderCard();
  const [row, taskKey] = [U.byId(slot, "captain-title-row"), U.byId(slot, "captain-task-key")];
  expect([...row.children].map((c) => c.textContent)).toEqual(["Pick the cache backend", "PLUG-8"]);
  expect(row.lastElementChild).toBe(taskKey);
  expect(U.attr(row.firstElementChild, "title")).toBe("Pick the cache backend");
  expect(U.attr(taskKey, "title")).toBe("PLUG-8");
  cleanup();

  for (const item of [
    { ...decision, task: null },
    { ...decision, key: "ask:a2", id: "a2", text: "Merge PLUG-8 into main" },
    {
      ...decision,
      askKind: "ship",
      text: "Ship PLUG-8: Pick the cache backend",
      options: ["Ship", "Hold"],
    },
  ] as QueueItem[]) {
    const view = await renderCard([item]);
    expect(U.queryId(view.slot, "captain-title-row")).toBeNull();
    expect(U.queryId(view.slot, "captain-task-key")).toBeNull();
    if (item.kind === "ask" && item.askKind !== "ship")
      expect(U.attr(view.slot.getByText(item.text), "title")).toBe(item.text);
    cleanup();
  }

  // A ship ask whose text omits its key shows the key after the title, on its line.
  const shipNoKey = render(CAPTAIN, [
    { ...decision, askKind: "ship", text: "Pick the cache backend", options: ["Ship", "Hold"] },
  ]);
  const title = await U.findId(shipNoKey.slot, "ship-title");
  const shipKey = U.byId(shipNoKey.slot, "captain-task-key");
  expect([...U.byId(shipNoKey.slot, "captain-title-row").children]).toEqual([title, shipKey]);
  expect([shipKey.textContent, U.attr(shipKey, "title")]).toEqual(["PLUG-8", "PLUG-8"]);
  expect(U.attr(title, "id")).toBeTruthy();
  expect(shipNoKey.slot.getAllByText("PLUG-8")).toHaveLength(1);
});

test("arrow keys choose among three or more asks and keep tab focus", async () => {
  const { slot } = render(CAPTAIN, [
    decision,
    access,
    { ...decision, key: "ask:a3", id: "a3", text: "Third ask" },
    { ...decision, key: "ask:a4", id: "a4", snoozedUntil: NOW + 60_000 },
  ]);
  const tabs = await slot.findAllByRole("tab");
  expect(tabs).toHaveLength(3);
  expect(slot.getByText("1 later")).toBeDefined();
  act(() => tabs[0]!.focus());
  U.key(tabs[0]!, "ArrowLeft");
  U.focused(tabs[2]!);
  expect(U.attr(tabs[2], "aria-selected")).toBe("true");
  U.hasText(slot.getByRole("tabpanel"), "Third ask");
  U.key(tabs[2]!, "ArrowRight");
  U.focused(tabs[0]!);
});

test("keys: a number answers, S skips, L hides it, Enter on the banner picks the recommended", async () => {
  const { inputsOf, card } = await renderCard();
  act(() => card.focus());
  U.key(card, "s");
  U.key(card, "L");
  await expectDefer(
    inputsOf,
    { key: "ask:a1", action: "skip" },
    { key: "ask:a1", action: "later" },
  );
  // Later hid the only item, so a number has nothing left to answer.
  U.key(card, "2");
  expect(inputsOf("resolveAsk")).toEqual([]);
  cleanup();
  const again = await renderCard();
  act(() => again.card.focus());
  U.key(again.card, "2");
  await expectResolve(again.inputsOf, { askId: "a1", answer: "SQLite" });
});

test("answer shortcuts use accessible attributes, with a labeled Remind me later and no visible Skip", async () => {
  const { slot } = await renderCard();
  ["Redis", "SQLite", "No cache"].forEach((name, i) => {
    const button = U.btn(slot, new RegExp(name, "u"));
    expect(button.getAttribute("aria-keyshortcuts")).toBe(String(i + 1));
    expect(button.getAttribute("title")).toContain(`(${i + 1})`);
    expect(button.textContent).not.toMatch(/\d/u);
  });
  const later = U.btn(slot, "Remind me later");
  expect(later.getAttribute("aria-keyshortcuts")).toBe("L");
  expect(later.getAttribute("title")).toContain("(L: in 1 hour)");
  expect(later.textContent).toBe("Remind me later");
  U.noBtns(slot, "Skip");
});

test("unfocused, pointer-focused, child-focused, and repeated Enter never fire shortcuts; banner Enter picks recommended", async () => {
  const { slot, inputsOf, card } = await renderCard();
  U.key(card, "1");
  const later = U.btn(slot, "Remind me later");
  fireEvent.pointerDown(later);
  const matches = later.matches.bind(later);
  const spy = vi
    .spyOn(later, "matches")
    .mockImplementation((s) => (s === ":focus-visible" ? false : matches(s)));
  act(() => later.focus());
  U.key(later, "L");
  U.key(later, "2");
  spy.mockRestore();
  U.key(U.btn(slot, "Other…"), "Enter");
  act(() => card.focus());
  U.key(card, "Enter", { repeat: true });
  await U.settle();
  expect(inputsOf("resolveAsk")).toEqual([]);
  expect(inputsOf("defer")).toEqual([]);
  U.key(card, "Enter");
  await expectResolve(inputsOf, { askId: "a1", answer: "Redis" });
});

test("Other… answers in words without firing shortcuts; Sending… hides answer buttons", async () => {
  const { slot, inputsOf } = render(CAPTAIN, [decision]);
  const box = await openOther(slot);
  U.key(box, "1");
  submitOther(box, "Use the shared cache");
  await expectResolve(inputsOf, { askId: "a1", answer: "Use the shared cache" });
  cleanup();

  const sent = await renderCard([{ ...decision, answer: "SQLite" } as QueueItem]);
  U.hasText(sent.card, 'Answered "SQLite" · Sending…');
  U.noBtns(sent.slot, /Redis/u, "Remind me later");
});

test("a ship ask offers no Other…, shows its reviewable work, and opens diffs in bb", async () => {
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
    detail: `Review passed at ${head}. Ships PR #285 into main. Ship lets the Captain ship it at that head. Hold keeps it open.`,
  });
  const liveHead = watchLiveHead();
  const { slot, card } = await renderCard([shipItem], {
    shipReview: () => ({ summary, unavailableReason: null, liveHead: "matched" }),
  });
  U.noBtns(slot, "Other…");
  // Slim preview renders immediately before shipReview resolves.
  U.noText(card, "Ship lets the Captain ship it", "checks passed");
  const pathLine = U.byId(slot, "ship-path-line");
  U.hasText(pathLine, "Ships PR #285 into main");
  const prLink = U.link(pathLine, "Open PR #285 on GitHub");
  // The same GitHub PR link the in-progress rows use: browser-owned, so bb opens github.com outside bb.
  expect(U.attr(prLink, "data-testid")).toBe("ship-pr-link");
  expectBrowserLink(prLink, PR_285_URL);
  expect(prLink.textContent).toBe("PR #285");
  U.hasText(card, "Review passed · 1 round", "+135", "−42");
  // A clean CI pass is the expected case, so the ask does not say it.
  expect(U.queryId(slot, "ship-checks-badge")).toBeNull();
  // The counts row has no commit count: View diff opens the PR in Source Control once live head matches.
  U.noText(U.byId(slot, "ship-work-summary"), /commit/u);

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
    await U.findId(slot, "ship-work-summary");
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
        await U.findId(slot, "ship-work-summary"),
        await waitFor(() => expect(lh()).toBe("unknown"))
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
        U.hasText(await U.findId(slot, "ship-head-moved"), "showing reviewed aaaaaaa only"),
    ],
  ] as const) {
    await withSourceControl(async (taken) => {
      const liveHead = watchLiveHead();
      const { slot } = renderShip(baseSummary, shipReview);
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
    const retry = await U.findBtn(slot, "Retry");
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
 * Lays the detail box out as a browser would, in lines of 16px: collapsed it
 * shows two of the content's lines and scrolls the rest; open it shows them
 * all, so open it never looks clipped. The ResizeObserver reports after each
 * layout, as the browser's does.
 */
function layOut(layout: { lines: number; content: number; horizontalOverflow?: boolean }) {
  const box = (el: Element) =>
    el.hasAttribute("data-detail-box")
      ? el.parentElement?.querySelector("[aria-expanded=true]")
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
    scrollWidth() {
      return box(this) !== null && layout.horizontalOverflow ? 480 : 280;
    },
    clientWidth: () => 280,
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

test("More shows only when clipped, follows growth, same-paint measure, and refetched detail", async () => {
  const plain = await renderCard();
  U.hasText(plain.card, "Builds re-download deps.");
  U.noBtns(plain.slot, /More|Less/u);
  cleanup();

  const samePaint = layOut({ lines: 0, content: 0 });
  const zero = await renderCard();
  U.noBtns(zero.slot, "More");
  // bb's renderer fills the box after the first commit; the browser measures before it paints.
  samePaint.measure({ lines: 2, content: 4 });
  expect(U.btn(zero.slot, "More")).not.toBeNull();
  samePaint.restore();
  cleanup();

  const layout = layOut({ lines: 2, content: 2 });
  let detail = decision.detail;
  const { slot, card } = await renderCard(() => [{ ...decision, detail } as QueueItem]);
  // The detail shows collapsed, with nothing to open.
  U.hasText(card, "Builds re-download deps.");
  U.noBtns(slot, "More");
  // Content grows under a box that stays two lines tall.
  layout.relayout({ lines: 2, content: 4 });
  U.clickBtn(slot, "More");
  expect(U.expanded(U.btn(slot, "Less"))).toBe("true");
  U.hasText(card, "Redis is shared.");
  U.clickBtn(slot, "Less");
  layout.relayout({ lines: 2, content: 2 });
  U.noBtns(slot, "More");
  // A refetch brings a longer detail for the same ask; the two-line box stays two lines tall.
  detail =
    "Builds re-download deps. Redis is shared. SQLite is per runner, and it needs no network.";
  layout.resize({ lines: 2, content: 4 });
  await slot.experimental_invalidateRpc([asksTag(CAPTAIN)]);
  await waitFor(() => U.hasText(card, "needs no network"));
  expect(U.btn(slot, "More")).not.toBeNull();
});

test.each([
  // bb's renderer frames code and diagrams with a header of buttons.
  [
    "framed",
    () =>
      Object.assign(document.createElement("div"), {
        innerHTML:
          "<div><span>sh</span><div><button>Copy code</button></div></div><pre><code>bun test</code></pre>",
      }),
  ],
  ["table", () => document.createElement("table")],
  ["image", () => document.createElement("img")],
] as const)("a %s block in two lines that fit still offers More", async (kind, block) => {
  const layout = layOut({ lines: 2, content: 2 });
  const { slot, card } = await renderCard();
  expect(U.queryBtn(slot, "More"), kind).toBeNull();
  // The block arrives with bb's renderer, after the first commit; the box takes its size.
  card.querySelector("[data-detail-box] [data-testid=bb-markdown]")!.append(block());
  layout.relayout({ lines: 2, content: 2 });
  expect(U.queryBtn(slot, "More"), kind).not.toBeNull();
});

test("scrolling the open detail keeps its place, and collapsing resets scroll to the top", async () => {
  layOut({ lines: 2, content: 12 });
  const { slot, card } = await renderCard();
  const box = card.querySelector<HTMLElement>("[data-detail-box]")!;
  const scroll = mockScrollTop(box);
  U.clickBtn(slot, "More");
  scroll.set(120);
  fireEvent.scroll(box);
  expect(scroll.get()).toBe(120);
  U.clickBtn(slot, "Less");
  expect(scroll.get()).toBe(0);
});

test("More disclosure styling, Less focus retention, and focus return when preview now fits", async () => {
  const layout = layOut({ lines: 2, content: 4 });
  const { slot, inputsOf, card } = await renderCard();
  const more = U.btn(slot, "More");
  U.tokens(more, `${DISCLOSURE_TOGGLE} ${TEXT_ACTION_PRESS} ${TAP} ${surface.bannerHover}`);
  // Not the old centred, full-width row.
  expect(more.classList.contains("w-full")).toBe(false);
  expect(more.textContent).toBe("More");
  expect(
    document.getElementById(more.getAttribute("aria-controls")!)?.hasAttribute("data-detail-box"),
  ).toBe(true);
  fireEvent.click(more);
  expect(U.expanded(more)).toBe("true");
  expect(more.textContent).toBe("Less");
  // Open, the box holds every line, as it does in a browser.
  layout.relayout({ lines: 2, content: 4 });
  act(() => more.focus());
  fireEvent.click(more);
  U.focused(more);
  expect(more.textContent).toBe("More");
  expect(U.expanded(more)).toBe("false");

  // Wider while open, or shorter after a refetch: two lines now hold it all.
  fireEvent.click(more);
  layout.relayout({ lines: 4, content: 4 });
  const less = U.btn(slot, "Less");
  act(() => less.focus());
  fireEvent.click(less);
  U.noBtns(slot, /More|Less/u);
  U.focused(card);
  // The next Enter was meant for the toggle: it answers nothing.
  U.key(card, "Enter");
  await U.settle();
  expect(inputsOf("resolveAsk")).toEqual([]);
});

test("the next item starts collapsed, whatever the last one showed", async () => {
  layOut({ lines: 2, content: 4 });
  const { slot, card } = await renderCard([decision, access]);
  U.hasText(card, "Grant the crew a deploy key");
  U.clickBtn(slot, "More");
  fireEvent.click(slot.getByRole("tab", { name: /Pick the cache backend/u }));
  await waitFor(() => U.hasText(card, "Pick the cache backend"));
  expect(U.expanded(U.btn(slot, "More"))).toBe("false");
});

function makeFocusableLink(text: string, href: string, how: "keyboard" | "pointer") {
  const anchor = Object.assign(document.createElement("a"), { href, textContent: text });
  const matches = anchor.matches.bind(anchor);
  Object.defineProperty(anchor, "matches", {
    value: (s: string) => (s === ":focus-visible" ? how === "keyboard" : matches(s)),
  });
  return anchor;
}

/**
 * A link past the shown lines of a collapsed detail, focused by `how`. `box`
 * is the clipped element the browser scrolls to show it: the detail box, or a
 * collapsed plan's line-clamped text.
 */
function focusHiddenLink(
  card: HTMLElement,
  how: "keyboard" | "pointer",
  box = card.querySelector<HTMLElement>("[data-detail-box]")!,
) {
  const anchor = makeFocusableLink("thr_crew", "#thread", how);
  const scrollIntoView = vi.fn();
  anchor.scrollIntoView = scrollIntoView;
  box.append(anchor);
  const scroll = mockScrollTop(box);
  act(() => anchor.focus());
  // The browser scrolls the clipped box to bring the focused link into view.
  scroll.set(32);
  fireEvent.scroll(box);
  return { link: anchor, scrollTop: scroll.get, scrollIntoView };
}

/** The collapsed plan's line-clamped text, which scrolls apart from its wrapper. */
function clampedPlan(card: HTMLElement) {
  const clamp = card.querySelector<HTMLElement>("[data-plan-preview] [class*='line-clamp-']");
  expect(clamp).not.toBeNull();
  return clamp!;
}

test("collapsed detail: Tab onto hidden link opens it; pointer click acts and keeps it closed", async () => {
  layOut({ lines: 2, content: 4 });
  const kb = await renderCard();
  focusHiddenLink(kb.card, "keyboard");
  expect(U.expanded(U.btn(kb.slot, "Less"))).toBe("true");
  cleanup();

  const ptr = await renderCard();
  const { link: chip, scrollTop } = focusHiddenLink(ptr.card, "pointer");
  const clicks: Event[] = [];
  chip.addEventListener("click", (e) => (e.preventDefault(), clicks.push(e)));
  act(() => chip.click());
  expect(clicks).toHaveLength(1);
  expect(U.expanded(U.btn(ptr.slot, "More"))).toBe("false");
  expect(scrollTop()).toBe(0);
});

test("collapsed plan: Read plan opens detail; Tab opens and scrolls hidden link; sideways table and pointer keep closed", async () => {
  const detail = Array.from({ length: 40 }, (_, i) => `Step ${i + 1}.`).join("\n\n");
  const kb = await renderCard([{ ...planDecision, detail }]);
  const read = U.btn(kb.slot, "Read plan");
  expect(kb.slot.queryByRole("tablist")).toBeNull();
  expect(U.expanded(read)).toBe("false");
  const { link: anchor, scrollIntoView } = focusHiddenLink(
    kb.card,
    "keyboard",
    clampedPlan(kb.card),
  );
  expect(U.expanded(read)).toBe("true");
  U.focused(anchor);
  expect(scrollIntoView).toHaveBeenCalledWith({ block: "nearest" });
  // The open plan scrolls in its own box, which now holds the link.
  expect(document.getElementById(U.attr(read, "aria-controls")!)!.contains(anchor)).toBe(true);
  expect(scrollIntoView.mock.contexts).toEqual([anchor]);
  cleanup();

  const { slot, card } = await renderCard([planDecision]);
  const table = Object.assign(document.createElement("div"), { style: "overflow-x:auto" });
  const cell = makeFocusableLink("cell", "#cell", "keyboard");
  table.append(cell);
  clampedPlan(card).prepend(table);
  act(() => cell.focus());
  table.scrollLeft = 40;
  fireEvent.scroll(table);
  expect(U.expanded(U.btn(slot, "Read plan"))).toBe("false");
  const { scrollTop } = focusHiddenLink(card, "pointer", clampedPlan(card));
  const readBtn = U.btn(slot, "Read plan");
  expect([U.expanded(readBtn), scrollTop()]).toEqual(["false", 0]);
  fireEvent.click(readBtn);
  expect(U.expanded(readBtn)).toBe("true");
  U.hasText(document.getElementById(U.attr(readBtn, "aria-controls")!)!, planDecision.detail);
});

test("Remind me later menu snoozes by preset or Pick a time…, and ignores arriving higher-rank items", async () => {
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
  await slot.findByText("Pick the cache backend");
  const trigger = U.btn(slot, "Remind me later");
  act(() => trigger.focus());
  U.key(trigger, "Enter");
  await within(document.body).findAllByRole("menuitem");
  // An access ask outranks the decision, so it takes the banner while the menu is open.
  asks = [decision, access];
  await inv(slot);
  await waitFor(() => U.hasText(U.byId(slot, "captain-needs-you"), "deploy key"));
  fireEvent.click(
    within(document.body)
      .getAllByRole("menuitem")
      .find((e) => e.textContent?.startsWith("In 1 hour"))!,
  );
  await waitFor(() =>
    expect(inputsOf("defer").map((i) => (i as { key: string }).key)).toEqual(["ask:a1"]),
  );
});

test("an empty queue opens Overview; failing crew never reports All clear and still lets asks skip", async () => {
  const { slot, calls } = render(CAPTAIN, []);
  const overview = await U.findBtn(slot, "Overview");
  expect(overview.parentElement!.textContent).toBe("All clearOverview");
  expect(overview.parentElement!.querySelector("ul")).toBeNull();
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
  await emptyFail.findByText("Crew status unavailable");
  expect(emptyFail.queryByText("All clear")).toBeNull();
  expect(U.btn(emptyFail, "Overview")).toBeDefined();
  cleanup();

  const askFail = await renderCard([decision], { crewFails: true });
  await waitFor(() => U.hasText(askFail.card, "crew not read"));
  U.hasText(askFail.card, "Pick the cache backend");
  act(() => askFail.card.focus());
  U.key(askFail.card, "s");
  await expectDefer(askFail.inputsOf, { key: "ask:a1", action: "skip" });
  U.hasText(askFail.card, "Pick the cache backend");
});

test("health rows Retry an errored Captain turn or an undelivered answer by ask id", async () => {
  const retried: unknown[] = [];
  const { slot } = render(CAPTAIN, [decision], {
    crew: [A.makeHealth({})],
    sdk: { threads: { retry: async (args: unknown) => (retried.push(args), {}) } },
  });
  const retry = await U.findBtn(slot, "Retry");
  // Retry is the only action, not a recommendation among options.
  U.noText(retry, "Recommended");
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
  await U.clickFound(ans.slot, /Retry/u);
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

test("a ship panel ignores implicit Enter, labels actions with tooltips, submits Hold, and accepts legacy Merge", async () => {
  const { slot, inputsOf, card } = await renderCard([
    { ...decision, askKind: "ship", options: ["Ship", "Hold"] },
  ]);
  act(() => card.focus());
  U.key(card, "Enter");
  expect(inputsOf("resolveAsk")).toEqual([]);
  expect(U.btn(slot, "Ship Recommended").getAttribute("title")).toContain("(1)");
  expect(U.btn(slot, "Don’t ship").getAttribute("title")).toContain("(2)");
  expect(U.btn(slot, "Remind me later").getAttribute("title")).toContain("(L: in 1 hour)");
  U.clickBtn(slot, "Don’t ship");
  await expectResolve(inputsOf, { askId: "a1", answer: "Hold" });
  cleanup();

  // Compatibility: a pre-rename ship ask with legacy option renders Ship and submits Ship.
  const legacy = render(CAPTAIN, [
    { ...decision, askKind: "ship" as const, options: ["Merge", "Hold"] },
  ]);
  await U.clickFound(legacy.slot, "Ship Recommended");
  await expectResolve(legacy.inputsOf, { askId: "a1", answer: "Ship" });
});

test.each([
  ["passed", null],
  ["pending", "1/3 checks pending"],
  ["failed", "1 check failed (Test)"],
] as const)(
  "ship ask says CI only when it is not a clean pass (%s) and demotes Ship on failure",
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
    await U.findId(slot, "ship-work-summary");
    const [badge, askCard, pathLine] = [
      U.queryId(slot, "ship-checks-badge"),
      U.byId(slot, "captain-ship-ask"),
      U.byId(slot, "ship-path-line"),
    ];
    if (expectedText === null) {
      expect(badge).toBeNull();
      U.noText(askCard, "checks passed");
    } else {
      expect(badge?.getAttribute("data-check-status")).toBe(status);
      U.hasText(badge!, expectedText);
    }
    U.hasText(pathLine, "Ships directly to main, no PR");
    expect(within(pathLine).queryByRole("link")).toBeNull();
    if (status === "passed") {
      U.hasText(askCard, "Review passed · 2 rounds");
      expect(U.btn(slot, "Ship Recommended")).toBeTruthy();
    } else if (status === "failed") {
      U.hasText(askCard, "Review passed");
      U.noText(askCard, "rounds");
      expectShipDemoted(slot);
    }
  },
);

test.each([
  [
    "ship ask labels stale snapshot checks and demotes Ship when head moved",
    directShipSummary({
      head: "1".repeat(40),
      checks: A.makeShipChecks({ passed: 2 }),
      checksStale: true,
      headMoved: { currentHead: "9".repeat(40), source: "branch" },
    }),
    "stale",
    ["Branch moved to 9999999", "showing reviewed 1111111 only"],
    false,
  ],
  [
    "r3 L2: stale 'none' checks on a repo with no CI shows stale label and Retry alongside demoted Ship",
    directShipSummary({
      head: "4".repeat(40),
      mergeBase: "3".repeat(40),
      checks: A.makeShipChecks({ status: "none", total: 0, items: [] }),
      checksStale: true,
    }),
    "No CI checks (stale",
    [],
    true,
  ],
] as const)("%s", async (_name, summary, badgeText, cardTexts, expectRetry) => {
  const { slot } = renderShipAsk(summary);
  const badge = await U.findId(slot, "ship-checks-badge");
  expect(U.attr(badge, "data-check-stale")).toBe("true");
  U.hasText(badge, badgeText);
  if (cardTexts.length) U.hasText(U.byId(slot, "captain-ship-ask"), ...cardTexts);
  if (expectRetry) expect(U.btn(slot, "Retry")).toBeTruthy();
  expectShipDemoted(slot);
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
  await U.findId(slot, "ship-work-summary");

  pending.reject(new Error("gh auth expired"));
  U.hasText(await U.findId(slot, "ship-error-reason"), "gh auth expired");
  const checksBadge = U.byId(slot, "ship-checks-badge");
  expect(U.attr(checksBadge, "data-check-stale")).toBe("true");
  U.hasText(checksBadge, "stale");
  expect(slot.getAllByRole("button", { name: "Retry" }).length).toBeGreaterThanOrEqual(1);
  expectShipDemoted(slot);
  U.noText(U.byId(slot, "captain-ship-ask"), "PR #999");

  // Direct-ship View diff compares the captured mergeBase against the reviewed head, never the moving target branch.
  expect(toShipPreview(summary).mergeBase).toBe("1".repeat(40));
  U.clickBtn(slot, "View diff");
  U.openUrls(slot, `https://github.com/smsunarto/bb-plugins/compare/${"1".repeat(40)}...${head}`);
  cleanup();

  // Direct ship without a captured mergeBase hides View diff rather than comparing the moving target branch.
  const unpinnedSlot = renderShipAsk(directShipSummary({ head, mergeBase: null })).slot;
  await U.findId(unpinnedSlot, "ship-work-summary");
  U.noBtns(unpinnedSlot, "View diff");
});

test("two in-flight answers each have a selectable Sending panel until delivered", async () => {
  const delivered = new Set<string>();
  const release = new Map<string, () => void>();
  const { slot } = render(CAPTAIN, () => [decision, access].filter((i) => !delivered.has(i.id)), {
    resolve: ({ askId }) =>
      new Promise((done) => release.set(askId, () => (delivered.add(askId), done(ANSWERED)))),
  });
  await U.clickFound(slot, "Grant read-write");
  await U.clickFound(slot, "SQLite");
  const decisionTab = await slot.findByRole("tab", { name: /Pick the cache/u });
  const accessTab = slot.getByRole("tab", { name: /Grant the crew/u });
  fireEvent.click(decisionTab);
  const panel = slot.getByRole("tabpanel");
  U.hasText(panel, 'Answered "SQLite"');
  expect(U.attr(panel, "aria-labelledby")).toBe(decisionTab.id);

  act(() => decisionTab.focus());
  U.key(decisionTab, "ArrowRight");
  U.focused(accessTab);
  expect(U.attr(accessTab, "aria-selected")).toBe("true");
  expect(U.attr(panel, "aria-labelledby")).toBe(accessTab.id);
  U.hasText(panel, 'Answered "Grant read-write"');

  await act(async () => release.get("a2")!());
  await inv(slot);
  await waitFor(() => expect(slot.queryByRole("tablist")).toBeNull());
  U.hasText(U.byId(slot, "captain-needs-you"), 'Answered "SQLite"');
  await act(async () => release.get("a1")!());
  await inv(slot);
  await waitFor(() => expect(U.queryId(slot, "captain-needs-you")).toBeNull());
});

test.each([
  ["a short plain line has neither fade nor More", { lines: 1, content: 1 }, null, false],
  [
    "a single-line Mermaid preview that hides part of the block offers More",
    { lines: 1, content: 1 },
    "<div><div><button>Expand diagram</button></div></div>",
    true,
  ],
  [
    "a single-line code preview that hides part of the block offers More",
    { lines: 1, content: 1 },
    "<button>Copy</button><pre><code>bun test</code></pre>",
    true,
  ],
  [
    "a single line clipped horizontally offers More",
    { lines: 1, content: 1, horizontalOverflow: true },
    null,
    true,
  ],
] as const)("%s", async (_name, cfg, markup, expectMore) => {
  const layout = layOut({ ...cfg });
  const { slot, card } = await renderCard();
  if (markup) {
    card
      .querySelector("[data-detail-box]")!
      .append(Object.assign(document.createElement("div"), { innerHTML: markup }));
    layout.relayout({ lines: 1, content: 1 });
  }
  if (!expectMore) {
    U.noBtns(slot, "More");
    expect(card.querySelector("[data-preview-fade]")).toBeNull();
  } else {
    expect(U.btn(slot, "More")).toBeDefined();
    if (markup) expect(card.querySelector("[data-preview-fade]")).toBeNull();
    else {
      U.clickBtn(slot, "More");
      expect(U.btn(slot, "Less")).toBeDefined();
    }
  }
});

test("Remind me later and Dismiss come before pen button; Other replaces row, keeps rejected draft, and sends long/4,000-char answers", async () => {
  const { slot } = render(CAPTAIN, [decision]);
  const trigger = await U.findBtn(slot, "Other…");
  const [later, dismiss] = [U.btn(slot, "Remind me later"), U.btn(slot, "Dismiss")];
  expect([later.nextElementSibling, dismiss.nextElementSibling]).toEqual([dismiss, trigger]);
  expect(trigger.querySelector("svg[aria-hidden=true]")).not.toBeNull();
  fireEvent.click(trigger);
  const input = otherBox(slot);
  U.focused(input);
  U.noBtns(slot, "Remind me later", "SQLite");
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
  expect(rejBox.readOnly).toBe(true);
  U.focused(rejBox);
  await act(async () => response.reject(new Error("Try again")));
  await rej.slot.findByText("Try again");
  expect([rejBox.value, rejBox.readOnly]).toEqual(["Keep it local", false]);
  U.focused(rejBox);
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

test("refreshing the final ask away keeps focus on the banner through All clear", async () => {
  let items = [decision];
  const { slot, response } = await startOtherSubmit(() => items, "Use the shared cache");
  items = [];
  await inv(slot);
  const status = await slot.findByText("All clear");
  expect(document.activeElement).not.toBe(document.body);
  expect(document.activeElement?.contains(status)).toBe(true);
  await act(async () => response.resolve(ANSWERED));
});

test("revisiting a typed answer blocks a second answer until the refreshed queue arrives", async () => {
  const { slot, of, response } = await startOtherSubmit([decision, access], "Read-only for a day");
  fireEvent.click(slot.getByRole("tab", { name: /Pick the cache/u }));
  expect(U.btn(slot, "SQLite")).toBeDefined();
  fireEvent.click(slot.getByRole("tab", { name: /Grant the crew/u }));
  U.noBtns(slot, /Grant read-only/u);
  await act(async () => response.resolve(ANSWERED));
  U.noBtns(slot, /Grant read-only/u);
  expect(of("resolveAsk")).toHaveLength(1);
});

test.each(["answered", "failed"] as const)(
  "Other on a second ask stays editable and focused when the first submit is %s",
  async (result) => {
    const { slot, response } = await startOtherSubmit([decision, access], "Read-only, for one day");
    fireEvent.click(slot.getByRole("tab", { name: /Pick the cache/u }));
    const second = await openOther(slot);
    U.change(second, "Use the shared cache");
    const [editable, cancelable] = [!second.readOnly, !U.btn(slot, "Cancel").disabled];
    await act(async () =>
      result === "failed"
        ? response.reject(new Error("Access answer failed"))
        : response.resolve(ANSWERED),
    );
    U.focused(second);
    expect([second.value, editable, cancelable]).toEqual(["Use the shared cache", true, true]);
    expect(slot.queryByText("Access answer failed")).toBeNull();
  },
);

test("refresh removing the submitting editor restores focus and arms the next ask's shortcuts", async () => {
  const response = delayedAnswer();
  let recorded = false;
  const { slot, of } = render(CAPTAIN, () => [decision, ...(recorded ? [] : [access])], {
    resolve: ({ askId }) => (askId === access.id ? response.promise : Promise.resolve(ANSWERED)),
  });
  submitOther(await openOther(slot), "Read-only, for one day");
  await waitFor(() => expect(of("resolveAsk")).toHaveLength(1));
  recorded = true;
  await inv(slot);
  await waitFor(() => expect(slot.queryByRole("textbox")).toBeNull());

  const next = U.byId(slot, "captain-needs-you");
  U.focused(next);
  U.key(next, "2");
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
    const stale = await slot.findByText("Couldn’t refresh asks");
    expect(slot.queryByText("All clear")).toBeNull();
    if (items.length) {
      expect(slot.getByText("Pick the cache backend")).toBeDefined();
    } else {
      const icon = stale.parentElement?.querySelector("[data-icon]");
      expect(U.attr(icon, "data-icon")).toBe("AlertTriangle");
      expect(icon?.className).toContain("text-warning-text");
      expect(stale.className).toContain("font-medium");
    }

    failing = false;
    await inv(slot);
    await waitFor(() => expect(slot.queryByText("Couldn’t refresh asks")).toBeNull());
    if (!items.length) {
      const label = await slot.findByText("All clear");
      expect(U.attr(label.parentElement?.querySelector("[data-icon]"), "data-icon")).toBe(
        DEFAULT_ICON_GLYPH,
      );
    }
  },
);

test("clearing the final ask while crew is still loading leaves only an empty frame that overview-default hides", async () => {
  const { watchNewTabClicks } = await import("./overview-default.ts");
  const dispose = watchNewTabClicks(document, new AbortController().signal);
  const crewPromise = A.deferred<{ items: QueueItem[] }>();
  let currentAsks: QueueItem[] = [decision];
  const { slot } = A.renderCaptainBanner(banner, {
    asks: () => currentAsks,
    rpc: { crew: () => crewPromise.promise },
  });

  // Ask renders while crew is still pending, mounting Queue and setting root.
  await U.findId(slot, "captain-needs-you");
  // Deferring the final ask clears items while crew has not resolved yet.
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
  await act(async () => crewPromise.resolve({ items: [] }));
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

test("todo-only tasks read All clear; open asks take priority over in-progress rows", async () => {
  const { slot } = renderTasks([activeTasksFixture[3]!]);
  await slot.findByText("All clear");
  expect(U.queryId(slot, "captain-in-progress")).toBeNull();
  cleanup();

  const open = await renderCard([decision], { tasks: activeTasksFixture });
  expect(open.slot.getByText("Pick the cache backend")).toBeDefined();
  U.noBtns(open.card, /in progress/u);
  expect(U.queryId(open.slot, "captain-in-progress-list")).toBeNull();
});

test("with no open ask, in-progress and in-review tasks replace All clear and open their task or crew thread", async () => {
  const { slot, list } = await renderList(activeTasksFixture);
  expect(slot.queryByText("All clear")).toBeNull();
  U.hasText(U.byId(slot, "captain-in-progress"), "In progress", "3");
  U.hasText(list, "BBP-155", "BBP-158", "Reviewing", "BBP-162", "Working");
  expect(within(list).getByTitle("Waiting on ship").textContent).toBe("Ready");
  U.noText(list, "BBP-170");

  // Task link opens the task in Tasks; crew button opens the crew thread.
  expect(U.attr(U.link(slot, /BBP-162/u), "href")).toBe(taskHref("BBP-162"));
  U.clickBtn(slot, /open BBP-162's Implement thread/u);
  U.toThread(slot, "thr_impl_162");

  // Header collapses and re-expands the list; Overview still opens the Overview tab.
  const toggle = U.btn(slot, /In progress 3/u);
  expect(U.expanded(toggle)).toBe("true");
  fireEvent.click(toggle);
  expect(U.expanded(toggle)).toBe("false");
  expect(U.queryId(slot, "captain-in-progress-list")).toBeNull();
  fireEvent.click(toggle);
  expect(U.byId(slot, "captain-in-progress-list")).toBeDefined();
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

test("a waiting-on-ship row opens its change: the Source Control page for a PR, the pinned compare for a direct ship", async () => {
  const { slot } = await renderList([
    waitingOnShip("BBP-301", { sourceControl: PR_LINK }),
    waitingOnShip("BBP-302", {
      crew: A.makeCrew("idle", "Implement", "thr_impl_302"),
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

  // Each opens through bb, so the external compare never navigates bb away; crew control still opens crew thread.
  fireEvent.click(prRow);
  fireEvent.click(direct);
  U.clickBtn(slot, /open BBP-302's Implement thread/u);
  expect(slot.inspection.navigateCalls).toEqual([
    { method: "openUrl", url: PR_CHANGE_HREF },
    { method: "openUrl", url: DIRECT_COMPARE_HREF },
    expect.objectContaining({ method: "toThread", threadId: "thr_impl_302" }),
  ]);
});

test("rows with no PR, a direct ship, or not yet waiting on ship show no PR link and open their task or compare", async () => {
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

  const keys = ["BBP-341", "BBP-342", "BBP-312", "BBP-314", "BBP-315", "BBP-344"];
  const urls = keys.map((k) => (k === "BBP-341" ? DIRECT_COMPARE_HREF : taskHref(k)));
  keys.forEach((k, i) => {
    const row = U.link(slot, new RegExp(k, "u"));
    expect(U.attr(row, "href")).toBe(urls[i]);
    fireEvent.click(row);
  });
  U.openUrls(slot, ...urls);
});

test("waiting-on-ship row keeps focus when its change link arrives, and its tooltip names the change", async () => {
  let changeLink: CaptainTaskItem["sourceControl"];
  const { slot } = renderTasks(() => [
    waitingOnShip(
      "BBP-321",
      changeLink === undefined
        ? {}
        : { sourceControl: changeLink, taskUrl: "https://linear.app/example/issue/BBP-321" },
    ),
  ]);
  const row = await slot.findByRole("link", { name: /BBP-321/u });
  expect(U.attr(row, "href")).toBe(taskHref("BBP-321"));
  row.focus();
  U.focused(row);

  changeLink = PR_LINK;
  await inv(slot, activeTasksTag(CAPTAIN));
  await waitFor(() => expect(U.attr(row, "href")).toBe(PR_CHANGE_HREF));
  expect(U.link(slot, /BBP-321/u)).toBe(row);
  U.focused(row);
  expect(row.title).not.toMatch(/Open BBP-321 in (Linear|Tasks)/u);
  expect(row.title).toContain("Source Control");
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
  // A sibling after the row link, never nested in it: its own focus stop, in reading order.
  expect(row.contains(prLink)).toBe(false);
  expect(prLink.parentElement).toBe(row.parentElement);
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

  // With a crew, the PR link still ends the row, after the crew control.
  const [crewRow, crewPr, crewButton] = [
    U.link(slot, /BBP-332/u),
    U.link(slot, "PR #377 on GitHub"),
    U.btn(slot, /open BBP-332's Implement thread/u),
  ];
  U.follows(crewRow, crewButton);
  U.follows(crewButton, crewPr);
  expect(crewPr.parentElement?.lastElementChild).toBe(crewPr);
  fireEvent.click(crewPr);
  fireEvent.click(crewRow);
  U.openUrls(slot, PR_CHANGE_HREF);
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
  // Loading state reserves the row with aria-busy and never shows All clear.
  const pendingTasks = A.deferred<ActiveTasksListing>();
  const loadingSlot = fromListing(() => pendingTasks.promise);
  expect(U.attr(await U.findId(loadingSlot, "captain-tasks-loading"), "aria-busy")).toBe("true");
  expect(loadingSlot.queryByText("All clear")).toBeNull();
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
    U.clickBtn(failedSlot, "Retry");
    await failedSlot.findByText(expected);
  }
  cleanup();

  // Incomplete states with no active tasks never claim All clear.
  for (const [listing, expected] of [
    [activeListing({ unavailable: ["WebApp"] }), "Couldn’t load WebApp"],
    [activeListing({ crewError: "crew snapshot timed out" }), "Crew unavailable"],
  ] as const) {
    const view = fromListing(() => listing);
    await view.findByText(expected);
    expect(view.queryByText("All clear")).toBeNull();
    cleanup();
  }

  // Active tasks with crewError still list the tasks and label Crew unavailable.
  const partialSlot = fromListing(() =>
    activeListing({
      tasks: [{ ...activeTasksFixture[2]!, crew: null }],
      total: 1,
      crewError: "bb threads offline",
    }),
  );
  U.hasText(await U.findId(partialSlot, "captain-in-progress-list"), "Crew unavailable", "BBP-162");
});

test("active tasks preserve server order and label errored, needs-input, ship, and working states", async () => {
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
  expect([...list.querySelectorAll("a")].map((a) => U.attr(a, "href"))).toEqual(
    ordered.map((t) => taskHref(t.key)),
  );
  expect(U.btn(slot, "Errored: open BBP-205's Implement thread")).toBeDefined();
  expect(U.btn(slot, "Needs you: open BBP-204's Implement thread")).toBeDefined();
  // The short status shows; the full wording stays in its tooltip.
  expect(slot.getByTitle("Waiting on ship").textContent).toBe("Ready");
  expect(U.attr(U.link(slot, /^BBP-203 Ready to ship ?Ready$/u), "href")).toBe(taskHref("BBP-203"));
  U.clickBtn(slot, "Working: open BBP-202's Implement thread");
  U.toThread(slot, "thr_w");
});

test("collapsed list header surfaces degraded cues and Retry, and unmounting a focused row returns focus", async () => {
  // 1. Collapsed idle list still surfaces a refresh failure cue in the header.
  let failRefresh = false;
  let idleTasks: CaptainTaskItem[] = activeTasksFixture;
  const { slot } = renderTasks(() => idleTasks, { tasksFails: () => failRefresh });
  const headerToggle = await U.findBtn(slot, /In progress 3/u);
  fireEvent.click(headerToggle);
  expect(U.expanded(headerToggle)).toBe("false");
  failRefresh = true;
  await inv(slot, activeTasksTag(CAPTAIN));
  await waitFor(() => U.hasText(headerToggle, "Couldn’t refresh tasks"));
  // Expanding shows the Retry control and recovers.
  fireEvent.click(headerToggle);
  failRefresh = false;
  U.clickBtn(slot, "Retry");
  await waitFor(() => U.noText(headerToggle, "Couldn’t refresh tasks"));

  const rowLink = await slot.findByRole("link", { name: /BBP-162/u });
  const bannerFrame = slot.container.querySelector('[data-bb-plugin="captain"]')!;
  rowLink.focus();
  U.focused(rowLink);
  idleTasks = [];
  await inv(slot, activeTasksTag(CAPTAIN));
  await slot.findByText("All clear");
  U.focused(bannerFrame);
});

test("loading placeholder reserves rows using saved collapse state and last known count", async () => {
  const pending = () => new Promise<ActiveTasksListing>(() => undefined);
  // First load records 3 active tasks; collapse then expand preserves lastCount=3.
  const toggle = await U.findBtn(renderTasks(activeTasksFixture).slot, /In progress 3/u);
  fireEvent.click(toggle);
  expect(U.expanded(toggle)).toBe("false");
  fireEvent.click(toggle);
  expect(U.expanded(toggle)).toBe("true");
  cleanup();

  // Next mount while loading reserves 3 shimmer rows (matching expanded state).
  const exp = await U.findId(
    render(CAPTAIN, [], { tasksListing: pending }).slot,
    "captain-tasks-loading-rows",
  );
  expect(exp.querySelectorAll("li")).toHaveLength(3);
  cleanup();

  // Collapsing saves open=false; next mount while loading reserves only the header row.
  await U.clickFound(renderTasks(activeTasksFixture).slot, /In progress 3/u);
  cleanup();
  const loadingCollapsed = render(CAPTAIN, [], { tasksListing: pending }).slot;
  await U.findId(loadingCollapsed, "captain-tasks-loading");
  expect(U.queryId(loadingCollapsed, "captain-tasks-loading-rows")).toBeNull();
});

test("in-progress collapse state persists per Captain thread across count changes and remounts", async () => {
  const captains = [CAPTAIN, "thr_other_cap"];
  let currentTasks: CaptainTaskItem[] = activeTasksFixture;
  const first = renderTasks(() => currentTasks, { captains });
  const toggle = await U.findBtn(first.slot, /In progress 3/u);
  expect(U.expanded(toggle)).toBe("true");
  fireEvent.click(toggle);
  expect(U.expanded(toggle)).toBe("false");

  // Repro B: receiving a new active task count after collapse must not restore open=true.
  currentTasks = [
    ...activeTasksFixture,
    { ...activeTasksFixture[2]!, key: "BBP-199", title: "Fourth active task" },
  ];
  await inv(first.slot, activeTasksTag(CAPTAIN));
  await U.findBtn(first.slot, /In progress 4/u);
  expect(U.expanded(toggle)).toBe("false");
  cleanup();

  // Remounting the same Captain keeps the list collapsed; another Captain starts expanded.
  const remount = renderTasks(() => currentTasks, { captains }).slot;
  expect(U.expanded(await U.findBtn(remount, /In progress 4/u))).toBe("false");
  expect(U.queryId(remount, "captain-in-progress-list")).toBeNull();
  cleanup();
  const other = render("thr_other_cap", [], { captains, tasks: activeTasksFixture }).slot;
  expect(U.expanded(await U.findBtn(other, /In progress 3/u))).toBe("true");
});

test("blocked crew item outranks asks, opens its thread, and exposes Remind me later without Other", async () => {
  const blocked = A.makeBlocked({
    key: "blocked:int_mobile",
    threadId: "thr_crew_m",
    title: "secrets request: API_KEY",
    interactionKind: "secret",
    task: "BBP-162",
    since: NOW - 10_000,
  });
  const { slot, inputsOf } = await renderCard([decision], { crew: [blocked] });
  U.noBtns(slot, "Other…");
  U.clickBtn(slot, "Open thread");
  U.toThread(slot, "thr_crew_m");
  snoozeWith(U.btn(slot, "Remind me later"), "In 1 hour");
  await expectDefer(inputsOf, {
    key: "blocked:int_mobile",
    action: "later",
    until: expect.any(Number),
  });
});

test("with everything snoozed, All clear keeps an `N later` chip that opens Overview's Snoozed", async () => {
  const { slot } = render(CAPTAIN, [{ ...decision, snoozedUntil: Date.now() + 3_600_000 }]);
  await slot.findByText("All clear");
  const chip = await U.findId(slot, "captain-later-chip");
  U.hasText(chip, "1 later");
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
    expect(U.attr(U.btn(ship.slot, "Ship Recommended"), "title")).not.toContain("Shift-click");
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

test("an option's detail is in its tooltip, and each tab previews its whole line, task, kind and age", async () => {
  const { slot } = await renderCard([
    { ...decision, optionDetails: ["Shared by every builder", null, null] },
    {
      ...decision,
      key: "ask:a9",
      id: "a9",
      text: "Pick the queue backend for builds",
      since: NOW - 5 * 60_000,
    },
  ]);
  expect(U.btn(slot, /Redis/u).getAttribute("title")).toContain(
    "Redis — Shared by every builder (1)",
  );
  const tab = slot.getAllByRole("tab")[1]!;
  act(() => tab.focus());
  fireEvent.pointerMove(tab);
  fireEvent.focus(tab);
  U.hasText(
    await within(document.body).findByTestId("captain-tab-preview", undefined, { timeout: 2_000 }),
    "Pick the queue backend for builds",
    /PLUG-8 · decision ask · 5m ago/u,
  );
});

test("in the banner, crew rows stay one line with elapsed time, compact Needs Captain age, full tooltips, and PR links", async () => {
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
  // Short status with a compact age: "Needs Captain · 5m", never "5m ago".
  expect(U.btn(list, "Needs Captain: open BBP-302's Review thread").textContent).toMatch(
    /^Needs Captain·(now|\d+[smhd])$/u,
  );
  expect(
    within(list)
      .getAllByTestId("captain-task-row-line")
      .map((l) => l.textContent)
      .slice(2),
  ).toEqual([
    `GAMESTUDIO-37${long}`,
    "GAMESTUDIO-13Agents can obtain a provider key without the user pasting it",
  ]);
  // Whether they fit on one line is measured in Chromium: oneline-layout.test.tsx.
  // Each control's name starts with its visible label; the full wording is its tooltip.
  const ship = U.btn(list, "Ready: open GAMESTUDIO-37's Implement thread");
  expect(ship.textContent).toBe("Ready");
  expect(U.attr(ship, "title")).toMatch(
    /^Ready: open GAMESTUDIO-37's Implement thread · Waiting on ship/u,
  );
  const captain = U.btn(list, "Needs Captain: open GAMESTUDIO-13's Implement thread");
  expect(captain.textContent).toMatch(/^Needs Captain·\d+d$/u);
  expect(U.attr(captain, "title")).toMatch(
    /^Needs Captain: open GAMESTUDIO-13's Implement thread · Implement waiting on Captain/u,
  );
  for (const control of within(list).getAllByRole("button")) {
    const visible = control.textContent!.split("·")[0]!.trim();
    expect(U.attr(control, "aria-label")?.startsWith(visible), visible).toBe(true);
    expect(U.attr(control, "title")?.startsWith(visible), visible).toBe(true);
  }
  expect(U.btn(list, "+1 more PR: #378")).toBeDefined();
  const prLink = U.byId(list, "captain-task-pr-link");
  expect([U.attr(prLink, "aria-label"), U.attr(prLink, "title")]).toEqual([
    "PR #377 on GitHub",
    "Open PR #377 on GitHub",
  ]);
  // The PR link and its +N overflow still sit on the ready row.
  U.hasText(prLink, "PR #377");
  expect(U.byId(list, "captain-task-pr-overflow").textContent).toBe("+1");
});

describe("a plan ask", () => {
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
    const preview = card.querySelector<HTMLElement>("[data-plan-preview]");
    U.hasText(preview!, "Add the kind.");
    // While bb's Markdown loads, a hidden copy of the shown lines holds the box's
    // height; the browser wraps it at the box's width under the same clamp.
    const reserve = preview?.querySelector("[data-plan-reserve]");
    expect(reserve?.getAttribute("aria-hidden")).toBe("true");
    expect([...(reserve?.firstElementChild?.children ?? [])].map((l) => l.textContent)).toEqual([
      "Plan",
      "1. Add the kind.",
      "2. Render the banner.",
      "3. Write the docs.",
    ]);
    for (const name of ["Approve", "Request changes", "Hold", "Read plan"])
      expect(U.btn(slot, name)).toBeDefined();
    U.noBtns(slot, "Other…");
    expect(slot.queryByText("Recommended")).toBeNull();
    expect(card.getAttribute("aria-keyshortcuts")).toBe("1 2 3 L");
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

  test("Request changes validates empty input, toggles plan keeping draft, cancels on Escape, and submits via Ctrl/⌘-Enter", async () => {
    const { slot, inputsOf, box } = await openPlanFeedback();
    U.focused(box);
    // Empty feedback is refused; typing clears the alert.
    U.change(box, "   \n ");
    expect(U.btn(slot, "Send changes").disabled).toBe(true);
    U.key(box, "Enter", { ctrlKey: true });
    expect(slot.getByRole("alert").textContent).toBe("Say what should change before sending.");
    expect(U.attr(box, "aria-invalid")).toBe("true");
    U.focused(box);
    // Toggling the plan keeps the draft; Escape cancels and returns focus to Request changes.
    U.change(box, "Step 3 first.");
    expect(slot.queryByRole("alert")).toBeNull();
    const read = U.btn(slot, "Read plan");
    fireEvent.click(read);
    expect(U.expanded(read)).toBe("true");
    expect(document.getElementById(U.attr(read, "aria-controls")!)).not.toBeNull();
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
    await waitFor(() =>
      U.hasText(U.byId(slot, "captain-needs-you"), 'Answered "Request changes" · Sending…'),
    );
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

  test("keys: 2 opens the box, 1 approves, 3 holds; Enter on the banner never approves", async () => {
    const { slot, inputsOf, card } = await renderCard([planAsk]);
    act(() => card.focus());
    U.key(card, "Enter");
    expect(inputsOf("resolveAsk")).toEqual([]);
    U.key(card, "2");
    const box = planBox(slot);
    U.focused(box);
    U.key(box, "1");
    expect(inputsOf("resolveAsk")).toEqual([]);
    U.key(box, "Escape");
    act(() => card.focus());
    U.key(card, "3");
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
  U.hasText(card.querySelector("[data-plan-preview]")!, "Write the code.");
  expect(U.btn(slot, "Review in thread")).toBeDefined();
  expect(U.btn(slot, "Read plan")).toBeDefined();
  U.noBtns(slot, "Approve");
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
      action: "rollback",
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
          rollback: "local-unclosed",
          warning: "Check external Linear safety",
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
      "local-unclosed",
      "Check external Linear safety",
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
      rollback: "closed",
      warning: "Closed",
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
