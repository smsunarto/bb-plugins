// @vitest-environment jsdom
/** The banner's lists: which tab shows, how rows open, and shipping from a row. */
import { act, fireEvent, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, test, vi } from "vitest";
import type { AskItem, QueueItem } from "../contract/queue.ts";
import type { CaptainTaskItem } from "../contract/rpc.ts";
import { SHIP_ANSWER, type ShipReviewResult, type ShipSummary } from "../contract/ship.ts";
import * as A from "../../test/app-fixtures.ts";

const U = A.ui;
const { banner } = await A.loadCaptainSlots();
afterEach(() => (A.cleanupBannerTest(), vi.useRealTimers(), vi.restoreAllMocks()));

const FAILED = A.makeShipChecks({ status: "failed", passed: 1, failed: 2, items: [] });
const PENDING = A.makeShipChecks({ status: "pending", passed: 1, pending: 2, items: [] });
/** A change whose pull request is closed, which no Ship can bring back. */
const CLOSED = { pr: { ...A.makeShipSummary().pr!, state: "closed" as const } };
/** Ship question `a<n>` for BBP-<n>, oldest first, with what its live review says. */
const ship = (n: number, summary: Partial<ShipSummary> = {}) => {
  const whole = A.makeShipSummary(summary);
  return {
    item: A.makeShipAsk(whole, {
      id: `a${n}`,
      key: `ask:a${n}`,
      task: `BBP-${n}`,
      text: `Ship BBP-${n}: Change ${n}`,
      since: 1_000 + n,
    }),
    review: { summary: whole, unavailableReason: null, liveHead: "matched" } as ShipReviewResult,
  };
};
type Ship = ReturnType<typeof ship>;

type ShipReply = { askId: string; state: "answered" | "stopped"; reason: string | null };
const answered = (askId: string): ShipReply => ({ askId, state: "answered", reason: null });

/** The banner over ship questions and other items; the reads follow `server`. */
function render(ships: Ship[], others: QueueItem[] = [], rpc: Record<string, unknown> = {}) {
  const server = {
    asks: [...ships.map(({ item }) => item), ...others] as QueueItem[],
    tasks: [] as CaptainTaskItem[],
  };
  const reviews = new Map(ships.map(({ item, review }) => [item.id, review]));
  const view = A.renderCaptainBanner(banner, {
    asks: () => server.asks,
    tasks: () => server.tasks,
    rpc: {
      shipReview: ({ askId }: { askId: string }) => reviews.get(askId),
      shipReady: ({ askIds }: { askIds: string[] }) => ({ results: askIds.map(answered) }),
      ...rpc,
    } as never,
  });
  return { ...view, server, reviews };
}
type View = ReturnType<typeof render>;

const rows = ({ slot }: View) =>
  [...slot.container.querySelectorAll<HTMLElement>("li[data-captain-item]")].map(
    (row) => row.dataset["captainItem"],
  );
const row = ({ slot }: View, key: string) =>
  slot.container.querySelector<HTMLElement>(`li[data-captain-item="${key}"]`)!;
const refresh = (view: View) => act(() => view.slot.experimental_invalidateRpc(null));
const decision = (n: number, o: Partial<AskItem> = {}) =>
  A.makeAsk({ id: `a${n}`, text: `Question ${n}`, task: `BBP-${n}`, since: 1_000 + n, ...o });

/** Stops the clock the click guards read, so a slow machine never runs it out; call to move it on. */
const stopClock = () => {
  let now = performance.now();
  vi.spyOn(performance, "now").mockImplementation(() => now);
  return (ms: number) => void (now += ms);
};

describe("shipping from a row", () => {
  test("Ship asks the server to check and ship that one, and the row keeps its place", async () => {
    const reply = A.deferred<{ results: ShipReply[] }>();
    const view = render([ship(1), ship(2)], [decision(3)], { shipReady: () => reply.promise });
    const before = await waitFor(() => {
      expect(U.btn(view.slot, "Ship BBP-1").disabled).toBe(false);
      return rows(view);
    });
    U.clickBtn(view.slot, "Ship BBP-1");
    await waitFor(() => U.hasText(row(view, "ask:a1"), "Sending…"));
    expect(view.inputsOf("shipReady")).toEqual([{ captainId: A.CAPTAIN, askIds: ["a1"] }]);
    // Never the plain answer, which would skip the server's own check.
    expect(view.inputsOf("resolveAsk")).toEqual([]);
    reply.resolve({ results: [answered("a1")] });
    await waitFor(() => U.hasText(row(view, "ask:a1"), "Sent"));
    expect(rows(view)).toEqual(before);
    expect(within(row(view, "ask:a1")).queryByRole("button")).toBeNull();
    expect(view.slot.getByRole("tab", { name: /Needs you/u }).textContent).toContain("2");
  });

  test("Ship N ready sends only the ones that passed everything", async () => {
    const view = render([ship(1), ship(2), ship(3, { checks: FAILED }), ship(4)]);
    await U.clickFound(view.slot, /^Ship 3 ?ready$/u);
    await waitFor(() =>
      expect(view.inputsOf("shipReady")).toEqual([
        { captainId: A.CAPTAIN, askIds: ["a1", "a2", "a4"] },
      ]),
    );
    // The failed one says why in its row, where Ship is the user's own call.
    U.hasText(row(view, "ask:a3"), "2 checks failed");
    U.btn(row(view, "ask:a3"), "Ship BBP-3");
    await view.slot.findByText("3 changes sent to ship");
  });

  test("a change the server leaves out stays open, with the reason", async () => {
    const view = render([ship(1), ship(2)], [], {
      shipReady: ({ askIds }: { askIds: string[] }) => ({
        results: askIds.map((askId) =>
          askId === "a2" ? { askId, state: "stopped", reason: "New commit" } : answered(askId),
        ),
      }),
    });
    await U.clickFound(view.slot, /^Ship 2 ?ready$/u);
    await waitFor(() => U.hasText(row(view, "ask:a2"), "New commit"));
    // Until the page has read why itself, its Ship asks the server to check again.
    U.clickBtn(view.slot, "Ship BBP-2");
    await waitFor(() =>
      expect(view.inputsOf("shipReady").at(-1)).toMatchObject({ askIds: ["a2"] }),
    );
    expect(view.inputsOf("resolveAsk")).toEqual([]);
    U.hasText(row(view, "ask:a1"), "Sent");
    await view.slot.findByText("1 change not shipped");
  });

  test("a call that fails says so, and Ship is there to press again", async () => {
    const view = render([ship(1), ship(2)], [], {
      shipReady: () => {
        throw new Error("no connection");
      },
    });
    const button = await U.findBtn(view.slot, "Ship BBP-1");
    await waitFor(() => expect(button.disabled).toBe(false));
    fireEvent.click(button);
    const alert = await view.slot.findByRole("alert");
    U.hasText(alert, "Couldn’t ship: no connection");
    expect(U.btn(view.slot, "Ship BBP-1").disabled).toBe(false);
  });

  test("Enter on a row's Ship does not ship; a click does", async () => {
    const view = render([ship(1), ship(2)]);
    const button = await U.findBtn(view.slot, "Ship BBP-1");
    await waitFor(() => expect(button.disabled).toBe(false));
    // Not prevented, the browser turns Enter on a button into a click.
    expect(U.key(button, "Enter")).toBe(false);
    fireEvent.click(button);
    await waitFor(() => expect(view.of("shipReady")).toHaveLength(1));
  });

  test("a click just after the rows moved is dropped: it was meant for another row", async () => {
    const view = render([ship(1), ship(2), ship(3)]);
    await waitFor(() => expect(U.btn(view.slot, "Ship BBP-2").disabled).toBe(false));
    await U.settle(550);
    view.server.asks = view.server.asks.slice(1);
    await refresh(view);
    await waitFor(() => expect(rows(view)).toEqual(["ask:a2", "ask:a3"]));
    U.mouse(U.btn(view.slot, "Ship BBP-2"));
    U.mouse(U.btn(view.slot, /^Ship 2 ?ready$/u));
    await U.settle(550);
    U.mouse(U.btn(view.slot, "Ship BBP-2"), 2);
    expect(["shipReady", "resolveAsk"].map(view.inputsOf)).toEqual([[], []]);
    U.mouse(U.btn(view.slot, "Ship BBP-2"));
    await waitFor(() => expect(view.of("shipReady")).toHaveLength(1));
  });

  test("a click just after Running emptied by itself is dropped: Needs you took its place", async () => {
    const pass = stopClock();
    const view = render([ship(1), ship(2)]);
    await waitFor(() => expect(U.btn(view.slot, "Ship BBP-1").disabled).toBe(false));
    view.server.tasks = [A.makeTaskItem()];
    await refresh(view);
    await view.slot.findByRole("tab", { name: /^Running/u });
    U.pickTab(view.slot, /^Running/u);
    pass(550);
    view.server.tasks = [];
    await refresh(view);
    await waitFor(() => expect(rows(view)).toEqual(["ask:a1", "ask:a2"]));
    U.mouse(U.btn(view.slot, "Ship BBP-1"));
    U.mouse(U.btn(view.slot, /^Ship 2 ?ready$/u));
    U.mouse(U.dismissBtn("ask:a1"));
    await U.settle();
    expect(["shipReady", "dismiss"].map(view.inputsOf)).toEqual([[], []]);
    pass(550);
    U.mouse(U.btn(view.slot, "Ship BBP-1"));
    await waitFor(() => expect(view.of("shipReady")).toHaveLength(1));
  });

  test("a click just after the user chose Needs you counts, whatever joined it meanwhile", async () => {
    const pass = stopClock();
    const view = render([ship(1), ship(2)]);
    await waitFor(() => expect(U.btn(view.slot, "Ship BBP-1").disabled).toBe(false));
    view.server.tasks = [A.makeTaskItem()];
    await refresh(view);
    await view.slot.findByRole("tab", { name: /^Running/u });
    U.pickTab(view.slot, /^Running/u);
    pass(550);
    // The oldest comes first, so it moves every row down.
    const oldest = ship(9);
    view.reviews.set("a9", oldest.review);
    view.server.asks = [{ ...oldest.item, since: 1 }, ...view.server.asks];
    await refresh(view);
    const needs = view.slot.getByRole("tab", { name: /^Needs you/u });
    await waitFor(() => expect(needs.textContent).toContain("3"));
    U.pickTab(view.slot, /^Needs you/u);
    expect(rows(view)).toEqual(["ask:a9", "ask:a1", "ask:a2"]);
    U.mouse(await U.findBtn(view.slot, "Ship BBP-1"));
    await waitFor(() => expect(view.of("shipReady")).toHaveLength(1));
  });

  test("a row added at the end moves nothing, so the next click counts", async () => {
    const view = render([ship(1), ship(2)]);
    await waitFor(() => expect(U.btn(view.slot, "Ship BBP-2").disabled).toBe(false));
    await U.settle(550);
    view.server.asks = [...view.server.asks, decision(9)];
    await refresh(view);
    await waitFor(() => expect(rows(view)).toHaveLength(3));
    U.mouse(U.btn(view.slot, "Ship BBP-2"));
    await waitFor(() => expect(view.of("shipReady")).toHaveLength(1));
  });

  test("a pull request opened again while Review is under the pointer is not shipped by that press", async () => {
    const pass = stopClock();
    const view = render([ship(1, CLOSED), ship(2)]);
    const review = await U.findBtn(view.slot, "Review BBP-1");
    await waitFor(() => expect(U.btn(view.slot, "Ship BBP-2").disabled).toBe(false));
    act(() => review.focus());
    pass(550);
    view.reviews.set("a1", ship(1).review);
    await refresh(view);
    const button = await U.findBtn(view.slot, "Ship BBP-1");
    // Nor does a key pressed on Review: its focus is on the row, not on the Ship in its place.
    U.focused(toggleOf(row(view, "ask:a1")));
    U.mouse(button);
    await U.settle();
    expect(view.inputsOf("shipReady")).toEqual([]);
    pass(550);
    U.mouse(button);
    await waitFor(() => expect(view.of("shipReady")).toHaveLength(1));
  });

  test("a change that passes, or no longer does, keeps its Ship, but not for a press on its way", async () => {
    const pass = stopClock();
    const view = render([ship(1), ship(2)]);
    const button = await U.findBtn(view.slot, "Ship BBP-1");
    act(() => button.focus());
    for (const [checks, fact] of [
      [FAILED, "2 checks failed"],
      [PENDING, "Checks running"],
      [A.makeShipChecks(), "+"],
    ] as const) {
      pass(550);
      view.reviews.set("a1", ship(1, { checks }).review);
      await refresh(view);
      await waitFor(() => U.hasText(row(view, "ask:a1"), fact));
      expect(U.btn(view.slot, "Ship BBP-1")).toBe(button);
      U.focused(button);
      U.mouse(button);
    }
    await U.settle();
    expect(["shipReady", "resolveAsk"].flatMap(view.inputsOf)).toEqual([]);
  });

  test("a change whose pull request closes keeps focus on its row, and Review opens it", async () => {
    const view = render([ship(1), ship(2)]);
    await waitFor(() => expect(U.btn(view.slot, "Ship BBP-1").disabled).toBe(false));
    act(() => U.btn(view.slot, "Ship BBP-1").focus());
    view.reviews.set("a1", ship(1, CLOSED).review);
    await refresh(view);
    const review = await U.findBtn(view.slot, "Review BBP-1");
    U.focused(toggleOf(row(view, "ask:a1")));
    fireEvent.click(review);
    expect(U.openKey()).toBe("ask:a1");
    expect(view.inputsOf("shipReady")).toEqual([]);
  });

  test("a row waits for its live review before it offers Ship", async () => {
    const reply = A.deferred<ShipReviewResult>();
    const one = ship(1);
    const view = render([one, ship(2)], [], {
      shipReview: ({ askId }: { askId: string }) =>
        askId === "a1" ? reply.promise : ship(2).review,
    });
    await U.findBtn(view.slot, "Ship BBP-2");
    U.noBtns(view.slot, "Ship BBP-1", "Review BBP-1", /^Ship \d+ ?ready$/u);
    reply.resolve(one.review);
    await U.findBtn(view.slot, "Ship BBP-1");
    U.btn(view.slot, /^Ship 2 ?ready$/u);
  });

  test("Don’t ship and Later wait in the opened row; the closed one has neither", async () => {
    const view = render([ship(1), ship(2)]);
    await waitFor(() => expect(U.btn(view.slot, "Ship BBP-1").disabled).toBe(false));
    const item = row(view, "ask:a1");
    for (const name of [/^Change 1/u, "Ship BBP-1", "Dismiss BBP-1"]) U.btn(item, name);
    expect(within(item).getAllByRole("button")).toHaveLength(3);
    U.toggleRow("ask:a1");
    U.btn(item, "Remind me later");
    U.clickBtn(item, "Don’t ship");
    await waitFor(() =>
      expect(view.inputsOf("resolveAsk")).toEqual([{ askId: "a1", answer: "Hold" }]),
    );
  });
});

const blockerOn = (n: number) =>
  A.makeNote({ id: `n${n}`, noteKind: "blocker", text: "Dev Mac is offline", task: `BBP-${n}` });

describe("answering from a row that says why to look first", () => {
  const plan = decision(1, {
    askKind: "plan",
    text: "Approve the plan for a cache",
    detail: "# Plan",
    options: ["Approve", "Request changes", "Hold"],
  });
  const moved = { headMoved: { currentHead: "e".repeat(40), source: "pr" as const } };
  type Row = { of: Ship | AskItem; blocked?: boolean; review?: Partial<ShipReviewResult> };
  /** The banner over one item and a question, with its review as the server has it. */
  const over = ({ of, blocked = false, review }: Row, rpc?: Record<string, unknown>) => {
    const ships = "review" in of ? [{ ...of, review: { ...of.review, ...review } }] : [];
    const view = render(ships, "review" in of ? [decision(2)] : [of, decision(2)], {
      notes: () => ({ items: blocked ? [blockerOn(1)] : [] }),
      ...rpc,
    });
    return view;
  };

  test.each<[string, Row, string | RegExp, string]>([
    ["failed checks", { of: ship(1, { checks: FAILED }) }, "2 checks failed", "Ship"],
    ["running checks", { of: ship(1, { checks: PENDING }) }, "Checks running", "Ship"],
    ["a blocker", { of: ship(1), blocked: true }, "Blocker", "Ship"],
    ["no review", { of: ship(1, { verdict: "skipped" }) }, "Review skipped", "Ship"],
    [
      "a review nobody could read",
      { of: ship(1), review: { summary: null, unavailableReason: "GitHub is down" } },
      "Couldn’t load",
      "Ship",
    ],
    ["a plan", { of: plan }, "Plan", "Approve"],
    ["a plan with a blocker", { of: plan, blocked: true }, "Blocker", "Approve"],
    [
      "an older question about a plan",
      { of: { ...plan, askKind: "decision", options: ["Approve", "Rework it"] } },
      "2 options",
      "Approve",
    ],
  ])("%s: one click answers as the opened row does", async (_, each, fact, answer) => {
    const reply = A.deferred<unknown>();
    const view = over(each, { resolveAsk: () => reply.promise });
    const button = await U.findBtn(view.slot, `${answer} BBP-1`);
    await waitFor(() => U.hasText(row(view, "ask:a1"), fact));
    // Enter does nothing, on a row just reached; nor does the second click of a double one.
    expect(U.key(button, "Enter")).toBe(false);
    await U.settle(550);
    U.mouse(button, 2);
    expect(view.inputsOf("resolveAsk")).toEqual([]);
    U.mouse(button);
    U.mouse(button);
    fireEvent.click(button);
    await waitFor(() => U.hasText(row(view, "ask:a1"), "Sending…"));
    await U.settle();
    expect(view.inputsOf("resolveAsk")).toEqual([{ askId: "a1", answer }]);
    expect(view.inputsOf("shipReady")).toEqual([]);
    expect(U.openKey()).toBeNull();
  });

  test("the rest of a plan's row opens it", async () => {
    const view = over({ of: plan });
    await U.findBtn(view.slot, "Approve BBP-1");
    U.toggleRow("ask:a1");
    expect(U.openKey()).toBe("ask:a1");
    expect(view.inputsOf("resolveAsk")).toEqual([]);
  });

  test("an answer the server refuses says why, and its button takes no click on its way", async () => {
    const pass = stopClock();
    const reply = A.deferred<never>();
    const view = over({ of: plan }, { resolveAsk: () => reply.promise });
    const button = await U.findBtn(view.slot, "Approve BBP-1");
    pass(550);
    U.mouse(button);
    await waitFor(() => U.hasText(row(view, "ask:a1"), "Sending…"));
    reply.reject(new Error("a1 was already answered “Hold”"));
    U.hasText(await view.slot.findByRole("alert"), "already answered “Hold”");
    const back = await U.findBtn(view.slot, "Approve BBP-1");
    U.mouse(back);
    await U.settle();
    expect(view.of("resolveAsk")).toHaveLength(1);
    pass(550);
    U.mouse(back);
    await waitFor(() => expect(view.of("resolveAsk")).toHaveLength(2));
  });

  test("a click on Approve just after the rows moved, or a blocker came, is dropped", async () => {
    const pass = stopClock();
    const notes: QueueItem[] = [];
    const view = render([], [decision(0), plan, decision(2)], { notes: () => ({ items: notes }) });
    const button = await U.findBtn(view.slot, "Approve BBP-1");
    pass(550);
    notes.push(blockerOn(1));
    await refresh(view);
    await waitFor(() => U.hasText(row(view, "ask:a1"), "Blocker"));
    U.mouse(button);
    pass(550);
    view.server.asks = view.server.asks.slice(1);
    await refresh(view);
    await waitFor(() => expect(rows(view)).toEqual(["ask:a1", "ask:a2"]));
    U.mouse(button);
    await U.settle();
    expect(view.inputsOf("resolveAsk")).toEqual([]);
  });

  test.each<[string, Row, string]>([
    ["a new commit", { of: ship(1, moved) }, "New commit"],
    ["a new commit and a blocker", { of: ship(1, moved), blocked: true }, "Blocker"],
    [
      "a new commit, by its live head",
      { of: ship(1), review: { liveHead: "moved" } },
      "New commit",
    ],
    ["a closed pull request", { of: ship(1, CLOSED) }, "Already closed"],
    [
      "one merged with its review skipped",
      { of: ship(1, { verdict: "skipped", pr: { ...CLOSED.pr, state: "merged" } }) },
      "Review skipped",
    ],
  ])("%s leaves Ship nothing to ship: Review opens the row", async (_, each, fact) => {
    const view = over(each);
    const review = await U.findBtn(view.slot, "Review BBP-1");
    U.hasText(row(view, "ask:a1"), fact);
    U.noBtns(view.slot, "Ship BBP-1");
    fireEvent.click(review);
    expect(U.openKey()).toBe("ask:a1");
  });

  test("a change with a blocker has no button either until its review is read", async () => {
    const reply = A.deferred<ShipReviewResult>();
    const view = over({ of: ship(1), blocked: true }, { shipReview: () => reply.promise });
    await waitFor(() => U.hasText(row(view, "ask:a1"), "Blocker"));
    U.noBtns(view.slot, "Ship BBP-1", "Review BBP-1");
    reply.resolve(ship(1).review);
    await U.findBtn(view.slot, "Ship BBP-1");
  });
});

/** When and where the first press of each test below lands. */
const FIRST = { x: 100, at: 10_000 };
const toggleOf = (item: HTMLElement) =>
  item.querySelector<HTMLElement>("button[data-captain-toggle]")!;

describe("the second press of a double tap", () => {
  const nothingSent = (view: View) =>
    expect(["resolveAsk", "shipReady", "dismiss"].flatMap(view.inputsOf)).toEqual([]);
  /** Two ready changes, long after the rows came. */
  const ready = async () => {
    const pass = stopClock();
    const view = render([ship(1), ship(2)]);
    await waitFor(() => expect(U.btn(view.slot, "Ship BBP-1").disabled).toBe(false));
    pass(550);
    return { view, item: row(view, "ask:a1") };
  };
  // A finger's second tap says it is a first one, or a second.
  const presses = [100, 300, 450].flatMap((ms) => [1, 2].map((nth) => [ms, nth] as const));

  test.each(presses)("after opening a row, %i ms on, detail %i", async (ms, nth) => {
    const { view, item } = await ready();
    U.mouse(toggleOf(item), 1, FIRST);
    expect(U.openKey()).toBe("ask:a1");
    const second = { x: FIRST.x + 10, at: FIRST.at + ms };
    for (const name of [/^Change 1/u, /^Dismiss/u, /^Ship/u, "Don’t ship", "View diff"])
      U.mouse(U.btn(item, name), nth, second);
    await U.settle();
    expect(U.openKey()).toBe("ask:a1");
    nothingSent(view);
    U.openUrls(view.slot);
    U.mouse(U.btn(item, "Don’t ship"), nth, { ...FIRST, at: FIRST.at + 600 });
    await waitFor(() =>
      expect(view.inputsOf("resolveAsk")).toEqual([{ askId: "a1", answer: "Hold" }]),
    );
  });

  test.each(presses)("after closing a row, %i ms on, detail %i", async (ms, nth) => {
    const { view, item } = await ready();
    U.toggleRow("ask:a1");
    U.mouse(toggleOf(item), 1, FIRST);
    expect(U.openKey()).toBeNull();
    const second = { x: FIRST.x + 10, at: FIRST.at + ms };
    for (const name of [/^Change 1/u, "Ship BBP-1", "Dismiss BBP-1"])
      U.mouse(U.btn(item, name), nth, second);
    U.mouse(U.btn(view.slot, /^Ship 2 ?ready$/u), nth, second);
    await U.settle();
    expect(U.openKey()).toBeNull();
    nothingSent(view);
    U.mouse(toggleOf(item), nth, { ...FIRST, at: FIRST.at + 600 });
    expect(U.openKey()).toBe("ask:a1");
  });

  test.each(presses)("after a row's own button opened it, %i ms on, detail %i", async (ms, nth) => {
    const pass = stopClock();
    const view = render([ship(1, CLOSED)], [decision(2)]);
    const review = await U.findBtn(view.slot, "Review BBP-1");
    pass(550);
    const item = row(view, "ask:a1");
    U.mouse(review, 1, FIRST);
    expect(U.openKey()).toBe("ask:a1");
    const second = { x: FIRST.x + 10, at: FIRST.at + ms };
    for (const name of [/^Change 1/u, /^Dismiss/u, /^Ship/u, "Don’t ship"])
      U.mouse(U.btn(item, name), nth, second);
    await U.settle();
    expect(U.openKey()).toBe("ask:a1");
    nothingSent(view);
  });

  test("after closing a row, Ship counts 600 ms on", async () => {
    const { view, item } = await ready();
    U.toggleRow("ask:a1");
    U.mouse(toggleOf(item), 1, FIRST);
    U.mouse(U.btn(item, "Ship BBP-1"), 1, { ...FIRST, at: FIRST.at + 600 });
    await waitFor(() => expect(view.of("shipReady")).toHaveLength(1));
  });
});

describe("a press the user means counts at once", () => {
  const answered = (view: View, answer: string) =>
    waitFor(() => expect(view.inputsOf("resolveAsk")).toEqual([{ askId: "a1", answer }]));

  test.each<[string, RegExp, (view: View) => unknown]>([
    ["Ship", /^Ship/u, (view) => answered(view, "Ship")],
    ["Don’t ship", /^Don’t ship/u, (view) => answered(view, "Hold")],
    ["Dismiss", /^Dismiss/u, (view) => waitFor(() => expect(view.of("dismiss")).toHaveLength(1))],
    [
      "View diff",
      /^View diff/u,
      ({ slot }) => expect(slot.inspection.navigateCalls).toHaveLength(1),
    ],
    ["an option", /^Redis/u, (view) => answered(view, "Redis")],
    ["Other…", /^Other/u, ({ slot }) => slot.getByRole("textbox")],
  ])("on %s, 100 ms after its row opened", async (_, name, counted) => {
    const pass = stopClock();
    const view = /Redis|Other/u.test(name.source)
      ? render([], [decision(1), decision(2)])
      : render([ship(1), ship(2)]);
    await U.findBtn(view.slot, /^(?:Change|Question) 1/u);
    await waitFor(() => expect(view.slot.queryByTitle("Checking the change")).toBeNull());
    pass(550);
    const item = row(view, "ask:a1");
    U.mouse(toggleOf(item), 1, FIRST);
    U.mouse(U.btn(item, name), 1, { x: FIRST.x + 60, at: FIRST.at + 100 });
    await counted(view);
  });

  test("on an item that opens by itself: alone from the start, or the last one left", async () => {
    const first = render([], [decision(1)]);
    U.mouse(await U.findBtn(first.slot, /^Redis/u));
    await answered(first, "Redis");
    A.cleanupBannerTest();

    const pass = stopClock();
    const view = render([], [decision(2), decision(1)]);
    await U.findBtn(view.slot, /^Question 2/u);
    pass(550);
    view.server.asks = [decision(1)];
    U.mouse(U.dismissBtn("ask:a2"));
    U.mouse(await U.findBtn(row(view, "ask:a1"), /^Redis/u));
    await answered(view, "Redis");
  });

  test("on an open row, back from another list", async () => {
    const view = render([], [decision(1), decision(2)]);
    await U.findBtn(view.slot, /^Question 1/u);
    view.server.tasks = [A.makeTaskItem()];
    await refresh(view);
    await view.slot.findByRole("tab", { name: /^Running/u });
    U.mouse(toggleOf(row(view, "ask:a1")));
    U.pickTab(view.slot, /^Running/u);
    U.pickTab(view.slot, /^Needs you/u);
    U.mouse(U.btn(row(view, "ask:a1"), /^Redis/u));
    await answered(view, "Redis");
  });
});

describe("opening rows", () => {
  test("one row is open at a time, and a second press closes it", async () => {
    const view = render([], [decision(1), decision(2)]);
    const first = await U.findBtn(view.slot, /Question 1/u);
    fireEvent.click(first);
    expect(row(view, "ask:a1").hasAttribute("data-open")).toBe(true);
    U.btn(row(view, "ask:a1"), /Redis/u);
    U.clickBtn(view.slot, /Question 2/u);
    expect(row(view, "ask:a1").hasAttribute("data-open")).toBe(false);
    expect(row(view, "ask:a2").hasAttribute("data-open")).toBe(true);
    const head = U.btn(view.slot, /Question 2/u);
    expect(U.expanded(head)).toBe("true");
    fireEvent.click(head);
    expect(view.slot.container.querySelector("[data-open]")).toBeNull();
  });

  test("a lone question opens by itself; a lone change that passed stays one row", async () => {
    const lone = render([], [decision(1)]);
    await U.findBtn(lone.slot, /Redis/u);
    // Nothing to go back to, so its title is a heading and no button.
    lone.slot.getByRole("heading", { name: "Question 1" });
    A.cleanupBannerTest();

    const clean = render([ship(1)]);
    await waitFor(() => expect(U.btn(clean.slot, "Ship BBP-1").disabled).toBe(false));
    expect(clean.slot.container.querySelector("[data-open]")).toBeNull();
    U.noBtns(clean.slot, /^Ship \d+ ?ready$/u);
    A.cleanupBannerTest();

    const failed = render([ship(1, { checks: FAILED })]);
    await failed.slot.findByText(/2 checks failed/u);
    expect(row(failed, "ask:a1").hasAttribute("data-open")).toBe(true);
  });

  test("a long list folds, says how many there are, and stays whole while a row is open", async () => {
    const view = render(
      [],
      Array.from({ length: 9 }, (_, n) => decision(n + 1)),
    );
    const all = await U.findBtn(view.slot, "Show all 9");
    expect(U.expanded(all)).toBe("false");
    fireEvent.click(all);
    U.clickBtn(view.slot, "Show fewer");
    U.btn(view.slot, "Show all 9");
    U.clickBtn(view.slot, /Question 4/u);
    U.noBtns(view.slot, "Show all 9", "Show fewer");
  });

  test("a list that fits has no fold", async () => {
    const view = render([], [decision(1), decision(2), decision(3)]);
    await U.findBtn(view.slot, /Question 1/u);
    U.noBtns(view.slot, /Show all/u);
  });
});

describe("tabs", () => {
  const tabNames = ({ slot }: Pick<View, "slot">) =>
    slot.queryAllByRole("tab").map((tab) => tab.textContent);

  test("a tab exists only while it has something, and the first one shows", async () => {
    const { slot } = A.renderCaptainBanner(banner, {
      tasks: [A.makeTaskItem()],
      notes: [A.makeNote({ text: "Done with the sweep" })],
    });
    await slot.findByRole("tab", { name: /Running/u });
    expect(tabNames({ slot })).toEqual(["Running1", "Updates1"]);
    slot.getByText("Verify Unity builds");
  });

  test("the first thing to need the user brings Needs you forward", async () => {
    const server: { asks: QueueItem[] } = { asks: [] };
    const { slot } = A.renderCaptainBanner(banner, {
      asks: () => server.asks,
      tasks: [A.makeTaskItem()],
      notes: [A.makeNote({ text: "Done with the sweep" })],
    });
    fireEvent.mouseDown(await slot.findByRole("tab", { name: /Updates/u }), { button: 0 });
    await slot.findByText("Done with the sweep");
    server.asks = [decision(1)];
    await act(() => slot.experimental_invalidateRpc(null));
    await waitFor(() =>
      expect(slot.getByRole("tab", { name: /Needs you/u }).getAttribute("aria-selected")).toBe(
        "true",
      ),
    );
  });

  test("an update being read is not taken away when something needs the user", async () => {
    const server: { asks: QueueItem[] } = { asks: [] };
    const { slot } = A.renderCaptainBanner(banner, {
      asks: () => server.asks,
      notes: [A.makeNote({ text: "Done with the sweep", detail: "Two rows left." })],
    });
    await U.clickFound(slot, /^Done with the sweep/u);
    const updates = slot.getByRole("tab", { name: /Updates/u });
    server.asks = [decision(1)];
    await act(() => slot.experimental_invalidateRpc(null));
    await slot.findByRole("tab", { name: /Needs you/u });
    expect(updates.getAttribute("aria-selected")).toBe("true");
    U.btn(slot.container.querySelector<HTMLElement>("[data-open]")!, /^Done with the sweep/u);
  });

  test("a task that only waits to ship shows once, as its question", async () => {
    const waiting = A.makeTaskItem({ key: "BBP-1", title: "Change 1", ready: true });
    const { slot } = A.renderCaptainBanner(banner, {
      asks: [ship(1).item],
      tasks: [waiting, A.makeTaskItem()],
      rpc: { shipReview: () => ship(1).review } as never,
    });
    expect((await slot.findByRole("tab", { name: /Running/u })).textContent).toBe("Running1");
  });

  test("a task whose Ship answer is still being sent shows once too", async () => {
    const answered = { key: "BBP-1", title: "Change 1", ready: true, review: "approved" } as const;
    const { slot } = A.renderCaptainBanner(banner, {
      asks: [{ ...ship(1).item, answer: SHIP_ANSWER }],
      tasks: [A.makeTaskItem(answered), A.makeTaskItem()],
      rpc: { shipReview: () => ship(1).review } as never,
    });
    expect((await slot.findByRole("tab", { name: /Running/u })).textContent).toBe("Running1");
    expect(slot.getByRole("tab", { name: /Needs you/u })).toBeTruthy();
  });

  test("a task crew updates while its ship question is open is under way too", async () => {
    const updating = A.makeTaskItem({
      key: "BBP-1",
      title: "Change 1",
      ready: true,
      review: "reopened",
      crew: A.makeCrew("working", "Implement", "thr_1"),
    });
    const { slot } = A.renderCaptainBanner(banner, {
      asks: [ship(1).item],
      tasks: [updating],
      rpc: { shipReview: () => ship(1).review } as never,
    });
    await slot.findByRole("tab", { name: /^Running/u });
    U.pickTab(slot, /^Running/u);
    await slot.findByText("Updating");
  });
});
