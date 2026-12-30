// @vitest-environment jsdom
/**
 * What the banner and the ship question show while a value is read for the first time: in the
 * banner nothing, in the Overview a shimmer in its place, and never a guess, a wrong button or a
 * failure. Every test holds a read open. The ids in the names are the rows of the loading scan
 * (BBP-209); `first-read.test.tsx` has the others.
 */
import { act, cleanup, fireEvent, waitFor } from "@testing-library/react";
import { useState, type ComponentType } from "react";
import { afterEach, describe, expect, test, vi } from "vite-plus/test";
import type { AskItem, QueueItem } from "../contract/queue.ts";
import { activeTasksTag, asksTag, notesTag } from "../contract/rpc.ts";
import type { ShipReviewResult, ShipSummary } from "../contract/ship.ts";
import * as A from "../../test/app-fixtures.ts";
import { SurfaceLive } from "./elapsed.tsx";
import { useShipAskReview } from "./item-controls.tsx";

const { CAPTAIN, ui: U } = A;
const { banner, overview } = await A.loadCaptainSlots();
const never = () => new Promise<never>(() => {});
const PROBLEM = /couldn.t|retry|warming|loading its tasks|unavailable/iu;
const LOADING = { ...A.EMPTY_TASKS, loading: true };
const KEY = "ask:a1";

afterEach(() => (A.cleanupBannerTest(), vi.useRealTimers(), vi.restoreAllMocks()));

type Slot = ReturnType<typeof A.renderCaptainBanner>["slot"];
const tabs = (slot: Slot) => slot.queryAllByRole("tab").map((tab) => tab.textContent);
const shimmers = (root: ParentNode) => root.querySelectorAll(".animate-pulse").length;
const note = A.makeNote({ text: "Told you" });
const running = A.makeTaskItem({ key: "RUN-1", title: "Under way", crew: A.makeCrew("working") });
const listing = (...tasks: (typeof running)[]) => ({
  ...A.EMPTY_TASKS,
  tasks,
  total: tasks.length,
});
const answerOf = (
  summary: ShipSummary,
  liveHead: ShipReviewResult["liveHead"] = "matched",
): ShipReviewResult => ({ summary, unavailableReason: null, liveHead });

/** The banner over tasks that answer with `answer`, which a test changes as the server would. */
function overTasks(answer: () => unknown, items: Parameters<typeof A.renderCaptainBanner>[1] = {}) {
  const server = { answer };
  const view = A.renderCaptainBanner(banner, {
    ...items,
    rpc: { activeTasks: () => server.answer() },
  });
  const change = async (next: () => unknown) => {
    server.answer = next;
    await view.slot.behavior.experimental_invalidateRpc([activeTasksTag(CAPTAIN)]);
  };
  return { ...view, change };
}

test("captain-3: tasks the Tasks plugin is still loading are no problem and no empty queue", async () => {
  const { slot, of, change } = overTasks(() => LOADING);
  await waitFor(() => expect(of("activeTasks")).toHaveLength(1));
  await U.settle(50);
  U.noText(slot.container, PROBLEM, "All clear", "Running");
  await change(() => listing(running));
  await slot.findByText("Under way");

  // Tasks starts again behind the banner: the list stays.
  await change(() => LOADING);
  await waitFor(() => expect(of("activeTasks")).toHaveLength(3));
  await U.settle(20);
  U.hasText(slot.container, "Under way");
  U.noText(slot.container, PROBLEM);
  cleanup();

  // A repo that failed says so at once, and so does a wait that ends in a failure.
  const failed = overTasks(() => ({ ...LOADING, unavailable: ["game-studio"] }));
  await failed.slot.findByText("Couldn’t load game-studio");
  await failed.change(() => {
    throw new Error("Tasks is offline");
  });
  await failed.slot.findByText(/Couldn’t load tasks/u);
  U.noText(failed.slot.container, "All clear");
});

test("captain-11: updates show before the tasks, and Running that comes later leaves them on show", async () => {
  const tasks = A.deferred<unknown>();
  const { slot, of } = overTasks(() => tasks.promise, { notes: [note] });
  await waitFor(() => expect(of("activeTasks")).toHaveLength(1));
  await U.settle(100);
  U.hasText(slot.container, "Told you");
  tasks.resolve(listing(running));
  await waitFor(() => expect(tabs(slot)).toEqual(["Running1", "Updates1"]));
  expect(U.selectedTab()).toBe("Updates1");
  U.hasText(slot.container, "Told you");
});

test.each([
  ["Tasks still loads them", () => LOADING],
  [
    "their read failed",
    () => {
      throw new Error("Tasks is offline");
    },
  ],
])("captain-11: Updates shows when %s, and stays when tasks come in", async (_, first) => {
  const { slot, change } = overTasks(first, { notes: [note] });
  await slot.findByText("Told you");
  await change(() => listing(running));
  await waitFor(() => expect(tabs(slot)).toEqual(["Running1", "Updates1"]));
  expect(U.selectedTab()).toBe("Updates1");
  U.hasText(slot.container, "Told you");
});

test("captain-11: Updates is held only for Running that comes behind it, and only while it has any", async () => {
  // No task is under way when the tasks are read: the one that starts later comes first, as ever.
  const early = overTasks(() => listing(), { notes: [note] });
  await early.slot.findByText("Told you");
  await early.change(() => listing(running));
  await waitFor(() => expect(U.selectedTab()).toBe("Running1"));
  cleanup();

  const tasks = A.deferred<unknown>();
  const notes = { items: [note] as QueueItem[] };
  const { slot, of } = A.renderCaptainBanner(banner, {
    rpc: { activeTasks: () => tasks.promise, notes: () => ({ ...notes }) },
  });
  const reread = (...items: QueueItem[]) => {
    notes.items = items;
    return slot.behavior.experimental_invalidateRpc([notesTag(CAPTAIN)]);
  };
  await slot.findByText("Told you");
  await waitFor(() => expect(of("activeTasks")).toHaveLength(1));
  tasks.resolve(listing(running));
  await waitFor(() => expect(tabs(slot)).toEqual(["Running1", "Updates1"]));
  expect(U.selectedTab()).toBe("Updates1");
  await reread();
  await waitFor(() => expect(tabs(slot)).toEqual(["Running1"]));
  await reread(note);
  await waitFor(() => expect(tabs(slot)).toEqual(["Running1", "Updates1"]));
  expect(U.selectedTab()).toBe("Running1");
});

test("captain-11: a question and a failed read do not wait for the tasks, which move neither", async () => {
  const tasks = A.deferred<unknown>();
  const { slot, of } = overTasks(() => tasks.promise, { asks: [A.makeAsk()] });
  await waitFor(() => expect(of("activeTasks")).toHaveLength(1));
  await U.settle(100);
  expect(tabs(slot)).toEqual(["Needs you1"]);
  expect(U.openKey()).toBe(KEY);
  const asked = U.row(KEY);
  tasks.resolve(listing(running));
  await waitFor(() => expect(tabs(slot)).toEqual(["Needs you1", "Running1"]));
  expect(U.selectedTab()).toBe("Needs you1");
  expect(U.openKey()).toBe(KEY);
  expect(U.row(KEY)).toBe(asked);
  cleanup();

  const failed = A.renderCaptainBanner(banner, {
    rpc: { activeTasks: never, asks: () => Promise.reject(new Error("no answer")) },
  });
  await waitFor(() => expect(failed.of("activeTasks")).toHaveLength(1));
  await U.settle(100);
  U.hasText(failed.slot.container, "Couldn’t load questions");
});

test("captain-3: while one repo still loads, the tasks of the others show", async () => {
  const { slot, change } = overTasks(() => ({ ...listing(running), loading: true }));
  await slot.findByText("Under way");
  U.noText(slot.container, PROBLEM);
  const other = A.makeTaskItem({ key: "RUN-2", title: "Loaded late", crew: A.makeCrew("working") });
  await change(() => listing(running, other));
  await slot.findByText("Loaded late");
  U.hasText(slot.container, "Under way");
  cleanup();

  // None of those it has is under way: that is not yet an empty queue.
  const idle = overTasks(() => ({
    ...listing(A.makeTaskItem({ key: "TODO-1", title: "Not begun", status: "todo", crew: null })),
    loading: true,
  }));
  await waitFor(() => expect(idle.of("activeTasks")).toHaveLength(1));
  await U.settle(50);
  U.noText(idle.slot.container, "All clear", "Running", PROBLEM);
  await idle.change(() => listing());
  await idle.slot.findByText("All clear");
});

const FAILED = A.makeShipChecks({ status: "failed", passed: 1, failed: 2, items: [] });
const PENDING = A.makeShipChecks({ status: "pending", passed: 2, pending: 3 });

test("captain-12: a change's row has its Ship from the start, and nothing guessed beside it", async () => {
  const review = A.deferred<ShipReviewResult>();
  const summary = A.makeShipSummary();
  // Two questions, so that neither opens by itself.
  const { slot, of } = A.renderCaptainBanner(banner, {
    asks: [A.makeShipAsk(summary), A.makeAsk({ id: "a2" })],
    rpc: { shipReview: () => review.promise, shipReady: () => new Promise(() => {}) },
  });
  const ship = await U.findBtn(slot, "Ship BBP-282");
  expect(shimmers(slot.container)).toBe(0);
  U.noText(U.row(KEY), /check|review/iu);
  expect(
    U.row(KEY).querySelector(".text-success-foreground svg, svg.text-success-foreground"),
  ).toBeNull();
  // Drawn with the banner, so the first press on it counts.
  U.mouse(ship);
  await waitFor(() => expect(of("shipReady")).toHaveLength(1));
});

/** Opens a row of the Overview, which remembers the one left open. */
async function openRow(slot: Slot, name: RegExp) {
  const row = await slot.findByRole("button", { name });
  if (U.expanded(row) === "false") fireEvent.click(row);
}
/** The answer, with or without its mark: a row of the Overview starts with the word too. */
const SHIP = /^Ship ?(?:Recommended)?$/u;
/** An opened ship question, stored with `preview`, whose live review the test answers. */
async function openShip(
  where: "banner" | "Overview",
  preview: ShipSummary,
  more: Record<string, () => unknown> = {},
) {
  const reviews: ReturnType<typeof A.deferred<ShipReviewResult>>[] = [];
  const rpc = {
    shipReview: () => {
      reviews.push(A.deferred<ShipReviewResult>());
      return reviews.at(-1)!.promise;
    },
    ...more,
  };
  const ask = A.makeShipAsk(preview);
  const slot =
    where === "banner"
      ? A.renderCaptainBanner(banner, { asks: [ask], rpc }).slot
      : A.renderCaptainOverview(overview, {
          rpc: { ...A.EMPTY_OVERVIEW_RPC, ...rpc, asks: () => ({ items: [ask as QueueItem] }) },
        });
  if (where === "banner") {
    await U.findId(slot, "captain-needs-you");
    U.toggleRow(KEY);
  } else await openRow(slot, /Ship ask banner layout/u);
  const facts = await U.findId(slot, "captain-ship-ask");
  await waitFor(() => expect(reviews.length).toBeGreaterThan(0));
  /** The facts and the answers, which are apart in the banner. */
  const root = () => facts.closest("li")!;
  return { slot, root, reviews };
}

test.each(["banner", "Overview"] as const)(
  "captain-5, captain-20, captain-25: the %s offers Ship, but no checks and no diff on what was stored",
  async (where) => {
    for (const checks of [PENDING, FAILED, A.makeShipChecks()]) {
      const stored = A.makeShipSummary({ checks, checksStale: true });
      const { slot, root, reviews } = await openShip(where, stored);
      const ship = U.btn(slot, "Ship");
      U.noBtns(slot, "View diff", "Retry checks");
      U.noText(root(), /check|stale|Recommended/iu);
      U.hasText(root(), "Review passed", "1 file", "+40");
      U.btn(slot, "Request changes");
      expect(U.queryId(slot, "ship-trouble")).toBeNull();
      // The places of the checks and View diff, still in the banner.
      expect(shimmers(root())).toBe(where === "banner" ? 0 : 2);
      expect(root().querySelectorAll("button[aria-hidden=true]:disabled")).toHaveLength(1);
      const said = () =>
        [...root().querySelectorAll("[data-captain-loading-status]")].map((el) => el.textContent);
      await waitFor(() => expect(said()).toEqual(["Loading ship review…"]));
      expect(root().querySelector("button div, span div")).toBeNull();
      // A screen reader may leave out what is inside a busy part.
      expect(root().querySelector("[aria-busy=true] [data-captain-loading-status]")).toBeNull();

      reviews.at(-1)!.resolve(answerOf(A.makeShipSummary()));
      expect(await U.findBtn(slot, /^Ship ?Recommended$/u)).toBe(ship);
      U.btn(slot, "View diff");
      U.hasText(root(), "3 checks passed");
      expect(shimmers(root())).toBe(0);
      expect(said()).toEqual([""]);
      A.cleanupBannerTest();
    }
  },
);

test.each(["banner", "Overview"] as const)(
  "captain-5: a review that fails offers Ship with the reason in the %s, and reading it again keeps both",
  async (where) => {
    const { slot, root, reviews } = await openShip(where, A.makeShipSummary());
    reviews.at(-1)!.reject(new Error("gh is not signed in"));
    await slot.findByText("gh is not signed in");
    U.btn(slot, "Ship");
    // The questions changed, and then the user asks for it.
    const retry = U.btn(slot, "Retry checks");
    for (const again of [
      // It settles only once the reads do.
      () => void slot.behavior.experimental_invalidateRpc([asksTag(CAPTAIN)]),
      () => (retry.focus(), fireEvent.click(retry)),
    ]) {
      const asked = reviews.length;
      again();
      await waitFor(() => expect(reviews.length).toBe(asked + 1));
      await U.settle(20);
      U.hasText(root(), "gh is not signed in", "Checking…");
      // A second press has nothing to add.
      U.clickBtn(slot, "Checking…");
      await U.settle(20);
      expect(reviews.length).toBe(asked + 1);
      U.btn(slot, "Ship");
      expect(shimmers(root())).toBe(0);
      reviews.at(-1)!.reject(new Error("gh is not signed in"));
      await U.findBtn(slot, "Retry checks");
    }
    U.focused(retry);
  },
);

test("captain-12: Ship pressed early in the Overview has the server look first, and stays with its reason", async () => {
  const replies: ReturnType<typeof A.deferred<unknown>>[] = [];
  const { slot, reviews } = await openShip("Overview", A.makeShipSummary(), {
    shipReady: () => {
      replies.push(A.deferred());
      return replies.at(-1)!.promise;
    },
  });
  const inputs = (method: string) =>
    slot.inspection.rpcCalls.filter((call) => call.method === method).map((call) => call.input);
  // Retry checks says the same while it reads.
  const button = () =>
    slot.container.querySelector<HTMLButtonElement>("[data-captain-ship-answers] button")!;
  const ship = button();
  ship.focus();
  U.mouse(ship);
  await waitFor(() => U.hasText(ship, "Checking…"));
  U.mouse(ship);
  fireEvent.click(ship);
  await U.settle(20);
  expect(inputs("shipReady")).toEqual([{ captainId: CAPTAIN, askIds: ["a1"] }]);
  U.focused(ship);
  // Closed and opened again, it is still being looked at.
  const row = slot.getByRole("button", { name: /Ship ask banner layout/u });
  fireEvent.click(row);
  fireEvent.click(row);
  U.hasText(button(), "Checking…");

  replies[0]!.resolve({
    results: [{ askId: "a1", state: "stopped", reason: "Checks not read", at: 5 }],
  });
  await slot.findByText("Checks not read");
  U.hasText(button(), "Ship");
  U.follows(button(), U.byId(slot, "ship-trouble"));

  fireEvent.click(button());
  await waitFor(() => expect(replies).toHaveLength(2));
  button().focus();
  replies[1]!.resolve({ results: [{ askId: "a1", state: "answered", reason: null, at: 5 }] });
  await slot.findByText("Sending…");
  U.noBtns(slot, SHIP, "Request changes");
  U.focused(U.byId(slot, "captain-overview-answer"));
  expect(inputs("resolveAsk")).toEqual([]);
  expect(reviews.length).toBeGreaterThan(0);
});

test.each(["banner", "Overview"] as const)(
  "the opened question in the %s: what the server found stands alone until a newer review is read",
  async (where) => {
    let at = 5;
    const { slot, reviews } = await openShip(where, A.makeShipSummary(), {
      shipReady: () => ({
        results: [{ askId: "a1", state: "stopped", reason: "Checks running", at }],
      }),
    });
    /** Answers every read there is, until the page says so. */
    const read = (readAt: number, checks: ShipSummary["checks"], says: string) =>
      waitFor(() => {
        reviews.forEach((each) =>
          each.resolve({ ...answerOf(A.makeShipSummary({ checks })), readAt }),
        );
        U.hasText(slot.container, says);
      });
    await read(4, GOOD, "3 checks passed");
    fireEvent.click(U.btn(slot, SHIP));
    await slot.findByText("Checks running");
    U.noText(slot.container, "checks passed");
    void slot.behavior.experimental_invalidateRpc([asksTag(CAPTAIN)]);
    await read(6, FAILED, "2 checks failed");
    U.noText(slot.container, "Checks running");
    at = 7;
    fireEvent.click(U.btn(slot, SHIP));
    await slot.findByText("Checks running");
    // Every press went there, and none past it.
    expect(answersOf(slot)).toEqual(["shipReady", "shipReady"]);
  },
);

test.each(
  (["banner", "Overview"] as const).flatMap((where) =>
    [true, false].map((asked) => [where, asked] as const),
  ),
)(
  "the opened question in the %s that can no longer ship offers Review (by a press: %j)",
  async (where, asked) => {
    const over = { ...A.makeShipSummary().pr!, state: "merged" as const };
    const { slot, reviews } = await openShip(where, A.makeShipSummary(asked ? {} : { pr: over }), {
      shipReady: () => ({
        results: [{ askId: "a1", state: "stopped", reason: "Already merged", over: true, at: 5 }],
      }),
    });
    if (asked) fireEvent.click(U.btn(slot, SHIP));
    const review = await U.findBtn(slot, "Review");
    U.hasText(U.byId(slot, "ship-trouble"), "Already merged");
    U.noBtns(slot, SHIP);
    U.btn(slot, "Request changes");
    reviews.at(-1)!.resolve({ ...answerOf(A.makeShipSummary({ pr: over })), readAt: 5 });
    await U.findId(slot, "ship-checks-badge");
    expect(U.btn(slot, "Review")).toBe(review);
    fireEvent.click(review);
    expect(slot.inspection.navigateCalls).toHaveLength(1);
    expect(answersOf(slot)).toEqual(asked ? ["shipReady"] : []);
  },
);

const blocker = A.makeNote({
  id: "n9",
  noteKind: "blocker",
  text: "Needs a key",
  task: "BBP-282",
});
const readyReply = (reply: () => unknown) => ({ shipReady: reply });
const refusing = (reason: string) =>
  readyReply(() => ({ results: [{ askId: "a1", state: "stopped", reason, at: 5 }] }));
/** What the user can press Ship to have sent. */
const answersOf = (slot: Slot) =>
  slot.inspection.rpcCalls
    .map(({ method }) => method)
    .filter((method) => ["resolveAsk", "shipReady", "defer", "dismiss"].includes(method));

describe.each(["banner", "Overview"] as const)("an opened question in the %s", (where) => {
  test("a folded blocker is said, and a press takes it along once it was read", async () => {
    const pass = A.stopClock();
    const { slot, reviews } = await openShip(where, A.makeShipSummary(), {
      ...refusing("Blocker"),
      notes: () => ({ items: [blocker] }),
    });
    await slot.findByText("Blocker");
    // The question had it as it was drawn, which is no time to read it.
    U.mouse(U.btn(slot, SHIP));
    await waitFor(() => expect(answersOf(slot)).toEqual(["shipReady"]));
    await U.findBtn(slot, SHIP);
    reviews.forEach((read) => read.resolve({ ...answerOf(A.makeShipSummary()), readAt: 6 }));
    await U.findId(slot, "ship-checks-badge");
    U.noBtns(slot, /^Ship ?Recommended$/u);
    U.hasText(U.byId(slot, "ship-trouble"), "Blocker");
    pass(550);
    U.mouse(U.btn(slot, SHIP));
    await waitFor(() => expect(answersOf(slot)).toEqual(["shipReady", "shipReady"]));
    const asked = slot.inspection.rpcCalls.filter(({ method }) => method === "shipReady");
    expect(asked.map(({ input }) => (input as { seen?: string }).seen)).toEqual([
      undefined,
      "Blocker",
    ]);
  });

  test("an older review nobody could read is not said beside what the server found", async () => {
    const { slot, root, reviews } = await openShip(where, A.makeShipSummary(), {
      ...refusing("2 checks failed"),
    });
    reviews.at(-1)!.reject(new Error("gh is not signed in"));
    await slot.findByText("gh is not signed in");
    U.hasText(root(), "3 checks passed (stale");
    U.mouse(U.btn(slot, SHIP));
    await slot.findByText("2 checks failed");
    U.noText(root(), "checks passed", "stale", "gh is not signed in");
    expect(shimmers(root())).toBe(0);
    U.btn(slot, "Retry checks");
  });

  test("Retry checks stays through a refusal for the checks, and does not come up for one", async () => {
    const none = A.makeShipChecks({ status: "none", total: 0, items: [] });
    for (const [checks, reason, offers] of [
      [none, "No checks yet", false],
      [FAILED, "2 checks failed", true],
    ] as const) {
      const { slot, reviews } = await openShip(where, A.makeShipSummary(), refusing(reason));
      const offered = () => slot.queryAllByRole("button", { name: "Retry checks" }).length > 0;
      const review = answerOf(A.makeShipSummary({ checks }));
      reviews.at(-1)!.resolve({ ...review, readAt: 1 });
      await U.findId(slot, "ship-checks-badge");
      expect(offered(), reason).toBe(offers);
      U.mouse(U.btn(slot, SHIP));
      // The badge goes, as the server's word is newer than the review.
      await waitFor(() => expect(U.queryId(slot, "ship-checks-badge")).toBeNull());
      U.hasText(U.byId(slot, "ship-trouble"), reason);
      expect(offered(), reason).toBe(offers);
      A.cleanupBannerTest();
    }
  });

  test("only what says the reason counts as read, whatever else speaks against the change", async () => {
    const direct = A.makeShipSummary({
      path: "direct",
      pr: null,
      checks: A.makeShipChecks({ status: "none", total: 0, items: [] }),
    });
    for (const [says, seen] of [
      ["No CI checks", undefined],
      ["Head not checked", "Commit not checked"],
    ] as const) {
      const pass = A.stopClock();
      const { slot, reviews } = await openShip(where, direct, refusing("Commit not checked"));
      reviews.at(-1)!.resolve(answerOf(direct, "unknown"));
      const front = await slot.findByText(says);
      vi.spyOn(document, "elementFromPoint").mockReturnValue(front);
      pass(550);
      U.mouse(U.btn(slot, SHIP));
      await waitFor(() => expect(answersOf(slot)).toEqual(["shipReady"]));
      const { input } = slot.inspection.rpcCalls.find(({ method }) => method === "shipReady")!;
      expect((input as { seen?: string }).seen, says).toBe(seen);
      A.cleanupBannerTest();
      vi.restoreAllMocks();
    }
  });

  test("while the server looks, every other answer counts at once", async () => {
    for (const [name, method] of [
      ["Dismiss", "dismiss"],
      ...(where === "Overview" ? [["Remind me later", "defer"]] : []),
    ] as const) {
      A.stopClock();
      const { slot } = await openShip(
        where,
        A.makeShipSummary(),
        readyReply(() => new Promise(() => {})),
      );
      U.mouse(U.btn(slot, SHIP));
      await U.findBtn(slot, "Checking…");
      U.mouse(U.btn(slot, where === "banner" && name === "Dismiss" ? /^Dismiss/u : name!));
      await waitFor(() => expect(answersOf(slot)).toEqual(["shipReady", method]));
      A.cleanupBannerTest();
    }
  });

  test("Ship is recommended only once nothing speaks against it", async () => {
    for (const [facts, recommended] of [
      [{}, true],
      [{ pr: { ...A.makeShipSummary().pr!, state: "merged" as const } }, false],
      [{ checks: A.makeShipChecks({ status: "none", total: 0, items: [] }) }, false],
      [{ checks: PENDING }, false],
    ] as const) {
      const { slot, reviews } = await openShip(where, A.makeShipSummary());
      U.noBtns(slot, /^Ship ?Recommended$/u);
      reviews.forEach((read) =>
        read.resolve({ ...answerOf(A.makeShipSummary(facts)), liveHead: "matched" }),
      );
      await U.findId(slot, "ship-checks-badge");
      expect(U.btn(slot, /^(?:Ship ?(?:Recommended)?|Review)$/u).textContent).toBe(
        recommended ? "ShipRecommended" : "pr" in facts ? "Review" : "Ship",
      );
      A.cleanupBannerTest();
    }
  });

  test("a call that fails says so there, also after the question was closed", async () => {
    const reply = A.deferred<never>();
    const { slot } = await openShip(
      where,
      A.makeShipSummary(),
      readyReply(() => reply.promise),
    );
    U.mouse(U.btn(slot, SHIP));
    await U.findBtn(slot, "Checking…");
    const toggle = () => slot.getByRole("button", { name: /Ship ask banner layout/u });
    fireEvent.click(toggle());
    reply.reject(new Error("network down"));
    await waitFor(() => U.hasText(toggle(), "Couldn’t ship"));
    fireEvent.click(toggle());
    U.hasText(await U.findId(slot, "ship-trouble"), "Couldn’t ship: network down");
  });
});

test("another answer's failure waits in the Overview for its question to be opened", async () => {
  const reply = A.deferred<never>();
  const { slot } = await openShip("Overview", A.makeShipSummary(), {
    resolveAsk: () => reply.promise,
  });
  U.clickBtn(slot, "Request changes");
  U.change(slot.getByRole("textbox"), "Rename it");
  U.clickBtn(slot, "Send changes");
  const toggle = () => slot.getByRole("button", { name: /Ship ask banner layout/u });
  fireEvent.click(toggle());
  await act(async () => reply.reject(new Error("network down")));
  fireEvent.click(toggle());
  await slot.findByText("network down");
});

test("the Overview says which answer the server holds but could not deliver", async () => {
  const { slot } = await openShip(
    "Overview",
    A.makeShipSummary(),
    readyReply(() => ({
      results: [{ askId: "a1", state: "undelivered", reason: "The Captain is archived", at: 5 }],
    })),
  );
  U.mouse(U.btn(slot, SHIP));
  U.hasText(await slot.findByRole("alert"), "The Captain is archived");
});

test("the Overview still says so once that was its last question", async () => {
  const ask = A.makeShipAsk(A.makeShipSummary());
  let items: QueueItem[] = [ask];
  const slot = A.renderCaptainOverview(overview, {
    rpc: {
      ...A.EMPTY_OVERVIEW_RPC,
      asks: () => ({ items }),
      shipReview: () => answerOf(A.makeShipSummary()),
      shipReady: () => {
        items = [];
        return {
          results: [
            { askId: "a1", state: "undelivered", reason: "The Captain is archived", at: 5 },
          ],
        };
      },
    },
  });
  await openRow(slot, /Ship ask banner layout/u);
  U.mouse(await U.findBtn(slot, /^Ship ?Recommended$/u));
  await slot.findByRole("alert");
  await act(() => slot.behavior.experimental_invalidateRpc([asksTag(CAPTAIN)]));
  await slot.findByText("Nothing needs you.");
  U.hasText(slot.getByRole("alert"), "The Captain is archived");
});

test("a Ship that ends in the Overview leaves the focus of the user, who went on to another question", async () => {
  const reply = A.deferred<unknown>();
  const asks = [A.makeShipAsk(A.makeShipSummary()), A.makeAsk({ id: "a2", text: "Which cache?" })];
  const slot = A.renderCaptainOverview(overview, {
    rpc: {
      ...A.EMPTY_OVERVIEW_RPC,
      asks: () => ({ items: asks as QueueItem[] }),
      shipReview: () => answerOf(A.makeShipSummary({ checks: FAILED })),
      shipReady: () => reply.promise,
    },
  });
  await openRow(slot, /Ship ask banner layout/u);
  fireEvent.click(await U.findBtn(slot, SHIP));
  await U.findBtn(slot, "Checking…");
  await openRow(slot, /Which cache/u);
  const later = U.btn(slot, "Remind me later");
  act(() => later.focus());
  reply.resolve({ results: [{ askId: "a1", state: "answered", reason: null, at: 5 }] });
  await slot.findByText(/Sending…/u);
  U.focused(later);
});

test("a surface that is hidden reads no live review, as the Overview behind another tab", async () => {
  const ask = A.makeShipAsk(A.makeShipSummary());
  const Stands = () => <p>{useShipAskReview(CAPTAIN, ask).ready ? "passes" : "unread"}</p>;
  const Surface = () => {
    const [live, setLive] = useState(false);
    return (
      <SurfaceLive value={live}>
        <button onClick={() => setLive(!live)}>Tab</button>
        <Stands />
      </SurfaceLive>
    );
  };
  const slot = A.renderCaptainOverview(
    { ...overview, component: Surface },
    {
      rpc: { shipReview: () => answerOf(A.makeShipSummary()) },
    },
  );
  const reads = () => slot.inspection.rpcCalls.length;
  await act(() => slot.behavior.experimental_invalidateRpc([asksTag(CAPTAIN)]));
  await U.settle(50);
  expect(reads()).toBe(0);
  fireEvent.click(U.btn(slot, "Tab"));
  await slot.findByText("passes");
  fireEvent.click(U.btn(slot, "Tab"));
  const before = reads();
  await act(() => slot.behavior.experimental_invalidateRpc([asksTag(CAPTAIN)]));
  await U.settle(50);
  expect(reads()).toBe(before);
});

test("a closed row of the Overview says of a change what is known, as the banner's row does", async () => {
  const { slot, reviews } = await openShip("Overview", A.makeShipSummary(), refusing("New commit"));
  const toggle = slot.getByRole("button", { name: /Ship ask banner layout/u });
  U.hasText(toggle, "BBP-282 · +40 −12");
  U.noText(toggle, /ready/iu);
  reviews.forEach((read) => read.resolve(answerOf(A.makeShipSummary({ checks: FAILED }))));
  await waitFor(() => U.hasText(toggle, "BBP-282 · 2 checks failed"));
  fireEvent.click(U.btn(slot, SHIP));
  await waitFor(() => U.hasText(toggle, "BBP-282 · New commit"));
  expect(answersOf(slot)).toEqual(["shipReady"]);
});

const GOOD = A.makeShipChecks();
/** How often an answer was sent. */
const sent = (slot: Slot) =>
  slot.inspection.rpcCalls.filter(({ method }) => ["resolveAsk", "shipReady"].includes(method))
    .length;
test("captain-25: Dismiss of the Overview is not pressed by mistake as checks pass, which moves it up", async () => {
  const [name, method] = ["Dismiss", "dismiss"];
  for (const mean of [
    async (button: HTMLElement) => void fireEvent.click(button),
    async (button: HTMLElement) => (await U.settle(500), U.mouse(button)),
  ]) {
    const { slot, reviews } = await openShip("Overview", A.makeShipSummary());
    const come = (checks: ShipSummary["checks"]) =>
      waitFor(() => {
        reviews.forEach((read) => read.resolve(answerOf(A.makeShipSummary({ checks }))));
        expect(U.queryId(slot, "ship-checks-badge")?.dataset["checkStatus"]).toBe(checks.status);
      });
    const done = () => slot.inspection.rpcCalls.filter((call) => call.method === method).length;
    await come(PENDING);
    await U.settle(500);
    void slot.behavior.experimental_invalidateRpc([asksTag(CAPTAIN)]);
    await come(GOOD);
    U.mouse(U.btn(slot, name));
    await U.settle(20);
    expect(done()).toBe(0);
    await mean(U.btn(slot, name));
    await waitFor(() => expect(done()).toBe(1));
    A.cleanupBannerTest();
  }
});

test.each(["banner", "Overview"] as const)(
  "captain-25: where nothing moves in the %s, Request changes and Ship take a press at once",
  async (where) => {
    for (const press of [
      (slot: Slot) => (
        U.mouse(U.btn(slot, "Request changes")),
        fireEvent.change(slot.getByRole("textbox"), { target: { value: "Rename it" } }),
        U.clickBtn(slot, "Send changes")
      ),
      (slot: Slot) => U.mouse(U.btn(slot, SHIP)),
    ]) {
      const { slot, reviews } = await openShip(where, A.makeShipSummary());
      reviews.at(-1)!.resolve(answerOf(A.makeShipSummary()));
      await U.findBtn(slot, /^Ship ?Recommended$/u);
      expect(sent(slot)).toBe(0);
      press(slot);
      await waitFor(() => expect(sent(slot)).toBe(1));
      A.cleanupBannerTest();
    }
  },
);

test.each(["banner", "Overview"] as const)(
  "captain-20: the %s says that no file changes only once the review is read",
  async (where) => {
    const none = A.makeShipSummary({
      files: [],
      commits: [],
      totalAdditions: 0,
      totalDeletions: 0,
    });
    const { slot, root, reviews } = await openShip(where, none);
    U.noText(root(), "No file changes");
    reviews.at(-1)!.resolve(answerOf(none));
    await U.findBtn(slot, /^Ship ?Recommended$/u);
    U.hasText(root(), "No file changes");
  },
);

test("captain-20: a refresh keeps what is known of the head", async () => {
  const { slot, root, reviews } = await openShip("banner", A.makeShipSummary());
  const [first] = [reviews.at(-1)!];
  first!.resolve(answerOf(A.makeShipSummary({ checks: PENDING }), "unknown"));
  await U.findId(slot, "ship-head-unknown");
  const asked = reviews.length;
  U.clickBtn(slot, "Retry checks");
  await waitFor(() => expect(reviews.length).toBe(asked + 1));
  await U.settle(20);
  U.hasText(root(), "Head not checked", "3/5 checks pending");
  U.btn(slot, "View diff");
});

const SESSION = "0f8e1c2d-3b4a-4c5d-8e6f-7a8b9c0d1e2f";
const browserAsk = (): AskItem =>
  A.makeAsk({
    askKind: "access",
    text: "Sign in to Expo",
    options: ["Done"],
    browser: {
      sessionId: SESSION,
      threadId: "thr_crew",
      hostId: "host_dev",
      backend: "local",
    },
  });
const session = (state: string) => ({
  id: SESSION,
  threadId: "thr_crew",
  hostId: "host_dev",
  backend: "local",
  state,
  expiresAt: Date.now() + 1_800_000,
});
/** The banner over an item that waits in a browser: how its session list and live view answer. */
const overBrowser = (
  list: () => unknown,
  preview: () => unknown,
  options: Parameters<typeof A.renderCaptainBanner>[1] = {},
) =>
  A.renderCaptainBanner(banner, {
    asks: [browserAsk()],
    ...options,
    sdk: {
      plugins: {
        callRpc: async ({ method }: { method: string }) => (method === "list" ? list() : preview()),
      },
    },
  });

test("captain-9: Open browser is not offered until the session is known to be open", async () => {
  const list = A.deferred<unknown>();
  const { slot } = overBrowser(() => list.promise, never);
  await slot.findByRole("figure");
  U.noBtns(slot, "Open browser", "Ask crew to reopen");
  expect(shimmers(slot.container)).toBe(0);
  list.resolve([session("closed")]);
  await U.findBtn(slot, "Ask crew to reopen");
  U.noBtns(slot, "Open browser");
  // Its line may take two on a phone.
  const ended = slot.getByText(/^The browser session ended/u);
  expect(ended.closest("[data-captain-prose]")).not.toBeNull();
  A.cleanupBannerTest();

  const failed = overBrowser(() => Promise.reject(new Error("reloading")), never);
  await U.findBtn(failed.slot, "Open browser");
});

test("captain-9: Open browser shows while bb reconnects, with the reason, until the session is read", async () => {
  const list = A.deferred<unknown>();
  const { slot } = overBrowser(() => list.promise, never, { connection: "reconnecting" });
  await U.findBtn(slot, "Open browser");
  U.hasText(slot.container, "bb is reconnecting");
  await slot.behavior.setRealtimeConnectionState("connected");
  await U.settle(20);
  // The button does not go away again for the read.
  U.btn(slot, "Open browser");
  U.noText(slot.container, "bb is reconnecting");
  list.resolve([session("closed")]);
  await U.findBtn(slot, "Ask crew to reopen");
});

test("captain-10: the live view keeps its box until a picture comes, and is not Live before", async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  let view: () => unknown = () => {
    throw new Error("down");
  };
  const { slot } = overBrowser(
    () => [session("ready")],
    () => view(),
  );
  const figure = await slot.findByRole("figure");
  const box = () => figure.querySelector(".aspect-video");
  await slot.findByText(/Reconnecting…/u);
  expect(box()).not.toBeNull();
  // An answer without a picture.
  view = () => ({ session: session("ready"), frame: null });
  await U.tick(2_500);
  U.hasText(figure, "Connecting…");
  U.noText(figure, "· Live");
  expect(box()).not.toBeNull();
  expect(shimmers(figure)).toBe(0);
  const frame = { sequence: 1, mimeType: "image/jpeg", data: "AAAA", width: 16, height: 9 };
  view = () => ({ session: session("ready"), frame: { ...frame, url: "", title: "Expo" } });
  await U.tick(1_000);
  U.hasText(figure, "· Live");
  expect(box()!.querySelector("img")).not.toBeNull();
});

test("captain-13: the maintenance card comes up whole, and stays while a failed read is tried again", async () => {
  const status = A.deferred<unknown>();
  let answer: () => unknown = () => status.promise;
  const rpc = {
    captains: () => ({ ids: [CAPTAIN], maintenance: true }),
    maintenanceStatus: () => answer(),
  };
  const { slot, of } = A.renderCaptainBanner(banner, { rpc });
  await slot.findByText("All clear");
  expect(of("maintenanceStatus")).toHaveLength(1);
  U.noText(slot.container, /maintenance/iu);
  const pending = { reports: 0, answers: 0, recoveries: 0, missedSchedules: 0 };
  status.resolve({
    enabled: true,
    actor: "operator",
    at: 1,
    reason: "Cutover paused",
    blocked: "Task mutations",
    stage: "frozen",
    operator: "Use blocker",
    pending,
    decisions: [],
  });
  await slot.findByText("Captain maintenance is on");
  U.hasText(slot.container, "Cutover paused", "Task mutations");
  cleanup();

  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
  answer = () => Promise.reject(new Error("no answer"));
  const failed = A.renderCaptainBanner(banner, { rpc });
  await failed.slot.findByRole("alert");
  answer = never;
  await U.tick(30_000);
  await waitFor(() => expect(failed.of("maintenanceStatus")).toHaveLength(2));
  await failed.slot.findByRole("alert");
});

test("captain-22: a secret step in the Overview holds its form's place until crew is read", async () => {
  const binding = {
    threadId: "thr_crew",
    interaction: "pint_key",
    host: "Dev PC",
    path: "/r/.env",
  };
  const ask = A.makeAsk({
    askKind: "access",
    text: "Set up the deploy key",
    options: [],
    steps: [
      { title: "Paste it", action: { kind: "secret", name: "DEPLOY_KEY", env: ".env.local" } },
    ],
    stepProgress: { at: 0, outcomes: [null], bindings: [binding] },
  });
  const crew = A.deferred<unknown>();
  let answer: () => unknown = () => crew.promise;
  const open = async () => {
    const slot = A.renderCaptainOverview(overview, {
      rpc: {
        ...A.EMPTY_OVERVIEW_RPC,
        asks: () => ({ items: [ask as QueueItem] }),
        crew: () => answer(),
      },
    });
    await openRow(slot, /Set up the deploy key/u);
    await waitFor(() => expect(form(slot)).not.toBeNull());
    return slot;
  };
  const form = (slot: Slot) =>
    slot.container.querySelector<HTMLElement>("[data-captain-secret-step]");
  const slot = await open();
  U.noBtns(form(slot)!, "Retry", "Send", "Show value");
  U.noText(form(slot)!, "Checking the secret request");
  expect(form(slot)!.querySelector("input")!.disabled).toBe(true);
  // The box, the button and the line under them.
  expect(shimmers(form(slot)!)).toBe(3);
  expect(form(slot)!.querySelector("button div, span div")).toBeNull();
  const state = { askId: "a1", step: 0, threadId: "thr_crew", interaction: "pint_key" };
  crew.resolve({ items: [], secretSteps: [{ ...state, status: "pending" }] });
  await U.findBtn(form(slot)!, "Send");
  expect(shimmers(form(slot)!)).toBe(0);
  U.hasText(form(slot)!, "DEPLOY_KEY goes to");
  cleanup();

  // A request the read does not know, or a read that failed, still says so.
  for (const next of [() => ({ items: [] }), () => Promise.reject(new Error("no crew"))]) {
    answer = next;
    const known = await open();
    await U.findBtn(form(known)!, "Retry");
    U.hasText(form(known)!, "Checking the secret request…");
    cleanup();
    sessionStorage.clear();
  }
});

test("captain-22: a secret step whose crew read fails waits longer before each new try, and does not flicker", async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  const ask = A.makeAsk({
    askKind: "access",
    text: "Set up the deploy key",
    options: [],
    steps: [
      { title: "Paste it", action: { kind: "secret", name: "DEPLOY_KEY", env: ".env.local" } },
    ],
    stepProgress: {
      at: 0,
      outcomes: [null],
      bindings: [
        { threadId: "thr_crew", interaction: "pint_key", host: "Dev PC", path: "/r/.env" },
      ],
    },
  });
  const slot = A.renderCaptainOverview(overview, {
    rpc: {
      ...A.EMPTY_OVERVIEW_RPC,
      asks: () => ({ items: [ask as QueueItem] }),
      crew: async () => {
        await new Promise((done) => setTimeout(done, 300));
        throw new Error("no crew");
      },
    },
  });
  await openRow(slot, /Set up the deploy key/u);
  const form = () => slot.container.querySelector<HTMLElement>("[data-captain-secret-step]")!;
  await waitFor(() => U.hasText(form(), "Checking the secret request…"), { timeout: 5_000 });
  const reads = () => slot.inspection.rpcCalls.filter(({ method }) => method === "crew").length;
  const before = reads();
  const held: number[] = [];
  for (let each = 0; each < 100; each += 1) {
    await U.tick(200);
    held.push(shimmers(form()));
  }
  // After 2 s and 5 s more; the next waits 15 s.
  expect(reads() - before).toBe(2);
  expect(Math.max(...held)).toBe(0);
  // 15 s and 30 s, and then no more by itself.
  for (let each = 0; each < 24; each += 1) await U.tick(5_000);
  expect(reads() - before).toBe(4);
  U.btn(form(), "Retry");
});

test("captain-22: one Captain's failed crew read says nothing of the next one's, in an Overview that stays", async () => {
  const other = "thr_other_captain";
  const ask = A.makeAsk({
    askKind: "access",
    text: "Set up the deploy key",
    options: [],
    steps: [
      { title: "Paste it", action: { kind: "secret", name: "DEPLOY_KEY", env: ".env.local" } },
    ],
    stepProgress: {
      at: 0,
      outcomes: [null],
      bindings: [
        { threadId: "thr_crew", interaction: "pint_key", host: "Dev PC", path: "/r/.env" },
      ],
    },
  });
  const slot = A.renderCaptainOverview(overview, {
    rpc: {
      ...A.EMPTY_OVERVIEW_RPC,
      captains: () => ({ ids: [CAPTAIN, other] }),
      asks: () => ({ items: [ask as QueueItem] }),
      crew: ({ captainId }: { captainId: string }) =>
        captainId === other ? never() : Promise.reject(new Error("no crew")),
    },
  });
  const form = () => slot.container.querySelector<HTMLElement>("[data-captain-secret-step]")!;
  await openRow(slot, /Set up the deploy key/u);
  await waitFor(() => U.hasText(form(), "Checking the secret request…"));

  const Overview = overview.component as ComponentType<{ threadId: string; environment: null }>;
  slot.rerender(<Overview threadId={other} environment={null} />);
  await waitFor(() =>
    expect(
      slot.inspection.rpcCalls.some(
        ({ method, input }) =>
          method === "crew" && (input as { captainId: string }).captainId === other,
      ),
    ).toBe(true),
  );
  await openRow(slot, /Set up the deploy key/u);
  await waitFor(() => expect(form()).not.toBeNull());
  expect(shimmers(form())).toBe(3);
  U.noText(form(), "Checking the secret request");
  U.noBtns(form(), "Retry");
});
