// @vitest-environment jsdom
/**
 * What the banner and the ship question show while a value is read for the first time: in the
 * banner nothing, in the Overview a shimmer in its place, and never a guess, a wrong button or a
 * failure. Every test holds a read open. The ids in the names are the rows of the loading scan
 * (BBP-209); `first-read.test.tsx` has the others.
 */
import { act, cleanup, fireEvent, waitFor } from "@testing-library/react";
import { type ComponentType } from "react";
import { afterEach, describe, expect, test, vi } from "vite-plus/test";
import type { AskItem, QueueItem } from "../core/queue.ts";
import { activeTasksTag, notesTag } from "../contract/rpc.ts";
import type { ShipReviewResult, ShipSummary } from "../core/ship.ts";
import * as A from "../../test/app-fixtures.ts";

const { CAPTAIN, ui: U } = A;
const { banner, overview } = await A.loadCaptainSlots();
const never = () => new Promise<never>(() => {});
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

const FAILED = A.makeShipChecks({ status: "failed", passed: 1, failed: 2, items: [] });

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

const readyReply = (reply: () => unknown) => ({ shipReady: reply });
const refusing = (reason: string) =>
  readyReply(() => ({ results: [{ askId: "a1", state: "stopped", reason, at: 5 }] }));
/** What the user can press Ship to have sent. */
const answersOf = (slot: Slot) =>
  slot.inspection.rpcCalls
    .map(({ method }) => method)
    .filter((method) => ["resolveAsk", "shipReady", "defer", "dismiss"].includes(method));

describe.each(["banner", "Overview"] as const)("an opened question in the %s", (where) => {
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

/** How often an answer was sent. */
const sent = (slot: Slot) =>
  slot.inspection.rpcCalls.filter(({ method }) => ["resolveAsk", "shipReady"].includes(method))
    .length;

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
