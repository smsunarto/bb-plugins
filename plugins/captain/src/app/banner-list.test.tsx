// @vitest-environment jsdom
/** The banner's lists: which tab shows, how rows open, and shipping from a row. */
import { act, fireEvent, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, test, vi } from "vitest";
import type { AskItem, QueueItem } from "../contract/queue.ts";
import type { CaptainTaskItem } from "../contract/rpc.ts";
import { SHIP_ANSWER, type ShipReviewResult, type ShipSummary } from "../contract/ship.ts";
import * as A from "../../test/app-fixtures.ts";
import { shipStore } from "./ship-check.ts";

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

type ShipReply = {
  askId: string;
  state: "answered" | "stopped" | "undelivered";
  reason: string | null;
  over?: boolean;
  at: number;
};
const never = () => new Promise<never>(() => {});
const answered = (askId: string): ShipReply => ({ askId, state: "answered", reason: null, at: 1 });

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

const { stopClock } = A;

describe("shipping from a row", () => {
  test("Ship asks the server to check and ship that one, and the row keeps its place", async () => {
    const reply = A.deferred<{ results: ShipReply[] }>();
    const view = render([ship(1), ship(2)], [decision(3)], { shipReady: () => reply.promise });
    // Both are known to pass.
    await U.findBtn(view.slot, /^Ship 2 ?ready$/u);
    const before = rows(view);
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
    const pass = stopClock();
    const view = render([ship(1), ship(2), ship(3, { checks: FAILED }), ship(4)]);
    await U.findBtn(view.slot, /^Ship 3 ?ready$/u);
    pass(550);
    U.clickBtn(view.slot, /^Ship 3 ?ready$/u);
    await waitFor(() =>
      expect(view.inputsOf("shipReady")).toEqual([
        { captainId: A.CAPTAIN, askIds: ["a1", "a2", "a4"] },
      ]),
    );
    // The failed one says why in its row, where Ship is the user's own call.
    U.tokens(view.slot.getByTitle("2 checks failed"), "text-destructive-text");
    U.btn(row(view, "ask:a3"), "Ship BBP-3");
    await view.slot.findByText("3 of 3 changes sent to ship");
  });

  test.each([
    ["a click", 1],
    ["a key", 0],
  ])("Ship N ready sends nothing by %s as its number has only just changed", async (_, detail) => {
    const pass = stopClock();
    const view = render([ship(1), ship(2), ship(3, { checks: PENDING })]);
    await U.findBtn(view.slot, /^Ship 2 ?ready$/u);
    pass(550);
    view.reviews.set("a3", ship(3).review);
    await refresh(view);
    const button = await U.findBtn(view.slot, /^Ship 3 ?ready$/u);
    pass(400);
    U.mouse(button, detail);
    await U.settle(20);
    expect(view.of("shipReady")).toEqual([]);
    pass(150);
    U.mouse(button, detail);
    // What some of them had against them once is not known here, and not said.
    await waitFor(() =>
      expect(view.inputsOf("shipReady")).toEqual([
        { captainId: A.CAPTAIN, askIds: ["a1", "a2", "a3"] },
      ]),
    );
  });

  test("a change the server leaves out stays open, with the reason", async () => {
    const pass = stopClock();
    const view = render([ship(1), ship(2)], [], {
      shipReady: ({ askIds }: { askIds: string[] }) => ({
        results: askIds.map((askId) =>
          askId === "a2"
            ? { askId, state: "stopped", reason: "New commit", over: true, at: 1 }
            : answered(askId),
        ),
      }),
    });
    await U.findBtn(view.slot, /^Ship 2 ?ready$/u);
    pass(550);
    U.clickBtn(view.slot, /^Ship 2 ?ready$/u);
    await waitFor(() => U.hasText(row(view, "ask:a2"), "New commit"));
    // It can no longer ship.
    U.btn(view.slot, "Review BBP-2");
    expect(view.of("shipReady")).toHaveLength(1);
    U.hasText(row(view, "ask:a1"), "Sent");
    await view.slot.findByText("1 of 2 changes sent to ship");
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
    await waitFor(() => U.hasText(row(view, "ask:a1"), "Couldn’t ship"));
    // The row leaves room for the task: the tooltip has all of it.
    U.btn(view.slot, "Ship BBP-1");
    within(row(view, "ask:a1")).getByTitle("Couldn’t ship: no connection");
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

  // Rows that moved are in moved-buttons.test.ts, where they have places.
  test("the second click of a double click is dropped", async () => {
    const view = render([ship(1), ship(2)]);
    await waitFor(() => expect(U.btn(view.slot, "Ship BBP-2").disabled).toBe(false));
    await U.settle(550);
    U.mouse(U.btn(view.slot, "Ship BBP-2"), 2);
    U.mouse(U.btn(view.slot, /^Ship 2 ?ready$/u), 2);
    expect(["shipReady", "resolveAsk"].map(view.inputsOf)).toEqual([[], []]);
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

  test("a change that passes, or no longer does, keeps its Ship and the focus on it", async () => {
    const view = render([ship(1), ship(2)]);
    const button = await U.findBtn(view.slot, "Ship BBP-1");
    act(() => button.focus());
    for (const [checks, fact] of [
      [FAILED, "2 checks failed"],
      [PENDING, "Checks running"],
      [A.makeShipChecks(), "+"],
    ] as const) {
      view.reviews.set("a1", ship(1, { checks }).review);
      await refresh(view);
      await waitFor(() => U.hasText(row(view, "ask:a1"), fact));
      expect(U.btn(view.slot, "Ship BBP-1")).toBe(button);
      U.focused(button);
    }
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

  test("Ship is there before the live review, and Ship N ready counts only what is known to pass", async () => {
    const reply = A.deferred<ShipReviewResult>();
    const one = ship(1);
    const view = render([one, ship(2)], [], {
      shipReview: ({ askId }: { askId: string }) =>
        askId === "a1" ? reply.promise : ship(2).review,
    });
    const button = await U.findBtn(view.slot, "Ship BBP-1");
    U.noBtns(view.slot, "Review BBP-1");
    await U.settle(20);
    U.noBtns(view.slot, /^Ship \d+ ?ready$/u);
    reply.resolve(one.review);
    await U.findBtn(view.slot, /^Ship 2 ?ready$/u);
    expect(U.btn(view.slot, "Ship BBP-1")).toBe(button);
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
  ])(
    "%s: one click answers, for a change with what its user had read",
    async (_, each, fact, answer) => {
      const pass = stopClock();
      const reply = A.deferred<unknown>();
      const asked = () => reply.promise;
      const view = over(each, { resolveAsk: asked, shipReady: asked });
      const [method, other] =
        answer === "Ship" ? ["shipReady", "resolveAsk"] : ["resolveAsk", "shipReady"];
      const button = await U.findBtn(view.slot, `${answer} BBP-1`);
      await waitFor(() => U.hasText(row(view, "ask:a1"), fact));
      // Enter does nothing, on a row just reached; nor does the second click of a double one.
      expect(U.key(button, "Enter")).toBe(false);
      pass(550);
      fireEvent.pointerDown(button);
      U.mouse(button, 2);
      expect(view.inputsOf(method!)).toEqual([]);
      U.mouse(button);
      U.mouse(button);
      fireEvent.click(button);
      await waitFor(() =>
        U.hasText(row(view, "ask:a1"), answer === "Ship" ? "Checking…" : "Sending…"),
      );
      await U.settle();
      expect(view.inputsOf(method!)).toEqual([
        answer === "Ship"
          ? { captainId: A.CAPTAIN, askIds: ["a1"], seen: fact }
          : { askId: "a1", answer },
      ]);
      // The server has it, while the list still has the question.
      reply.resolve(
        answer === "Ship" ? { results: [answered("a1")] } : { state: "answered", warnings: [] },
      );
      await waitFor(() => expect(row(view, "ask:a1").textContent).toMatch(/Sent$/u));
      expect(view.inputsOf(other!)).toEqual([]);
      expect(U.openKey()).toBeNull();
    },
  );

  const linkTo = (label: string) => ({ url: "https://example.com/x", label, bbBrowser: false });
  test.each<[string, Row, string]>([
    ["a plan", { of: { ...plan, link: linkTo("Approve") } }, "Approve"],
    [
      "a change",
      {
        of: {
          ...ship(1, { checks: FAILED }),
          item: { ...ship(1, { checks: FAILED }).item, link: linkTo("Ship") },
        },
      },
      "Ship",
    ],
  ])("%s with a link named as its answer still answers", async (_, each, answer) => {
    const open = vi.spyOn(window, "open").mockReturnValue(null);
    const pass = stopClock();
    const view = over(each);
    await waitFor(() =>
      U.hasText(row(view, "ask:a1"), answer === "Ship" ? "checks failed" : "Plan"),
    );
    pass(550);
    U.clickBtn(view.slot, `${answer} BBP-1`);
    await waitFor(() =>
      expect(view.of(answer === "Ship" ? "shipReady" : "resolveAsk")).toHaveLength(1),
    );
    expect(open).not.toHaveBeenCalled();
  });

  test.each([
    ["Ship", "Approve"],
    ["Ship", "Hold"],
  ])(
    "an older question about a plan that starts with %s, not Approve, only opens",
    async (...options) => {
      const view = over({ of: { ...plan, askKind: "decision", options } });
      fireEvent.click(await U.findBtn(view.slot, "Review BBP-1"));
      U.noBtns(view.slot, "Approve BBP-1");
      expect(U.openKey()).toBe("ask:a1");
      expect(view.inputsOf("resolveAsk")).toEqual([]);
    },
  );

  test.each<[string, Partial<ShipSummary>, string, string]>([
    ["a new commit", moved, "Review", "New commit"],
    ["a closed pull request", CLOSED, "Review", "Already closed"],
    ["neither", {}, "Ship", "Couldn’t load"],
  ])(
    "a review that fails leaves what was stored with the question: %s",
    async (_, summary, label, fact) => {
      const view = over(
        { of: ship(1, summary) },
        {
          shipReview: () => {
            throw new Error("GitHub is down");
          },
        },
      );
      await waitFor(() => expect(view.of("shipReview").length).toBeGreaterThan(0));
      await U.settle(20);
      await waitFor(() => U.hasText(row(view, "ask:a1"), fact));
      U.btn(view.slot, `${label} BBP-1`);
      U.noBtns(view.slot, `${label === "Ship" ? "Review" : "Ship"} BBP-1`);
    },
  );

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

  test("a click on Approve just after a blocker came is dropped", async () => {
    const pass = stopClock();
    const notes: QueueItem[] = [];
    const view = render([], [decision(0), plan, decision(2)], { notes: () => ({ items: notes }) });
    const button = await U.findBtn(view.slot, "Approve BBP-1");
    pass(550);
    notes.push(blockerOn(1));
    await refresh(view);
    await waitFor(() => U.hasText(row(view, "ask:a1"), "Blocker"));
    U.mouse(button);
    // A busy page gets to a click late: this one was made as soon as the last.
    const made = performance.now();
    pass(700);
    U.mouse(button, 1, { at: made });
    await U.settle();
    expect(view.inputsOf("resolveAsk")).toEqual([]);
    U.mouse(button);
    await waitFor(() => expect(view.of("resolveAsk")).toHaveLength(1));
  });

  test.each<[string, Row, string]>([
    ["a new commit", { of: ship(1, moved) }, "New commit"],
    ["a new commit and a blocker", { of: ship(1, moved), blocked: true }, "New commit"],
    [
      "a new commit, by its live head",
      { of: ship(1), review: { liveHead: "moved" } },
      "New commit",
    ],
    ["a closed pull request", { of: ship(1, CLOSED) }, "Already closed"],
    [
      "one merged with its review skipped",
      { of: ship(1, { verdict: "skipped", pr: { ...CLOSED.pr, state: "merged" } }) },
      "Already merged",
    ],
  ])("%s leaves Ship nothing to ship: Review opens the row", async (_, each, fact) => {
    const view = over(each);
    const review = await U.findBtn(view.slot, "Review BBP-1");
    await waitFor(() => U.hasText(row(view, "ask:a1"), fact));
    U.noBtns(view.slot, "Ship BBP-1");
    fireEvent.click(review);
    expect(U.openKey()).toBe("ask:a1");
  });

  test.each<[string, Partial<ShipSummary>, string]>([
    ["a new commit", moved, "New commit"],
    ["a closed pull request", CLOSED, "Already closed"],
    ["a merged pull request", { pr: { ...CLOSED.pr, state: "merged" } }, "Already merged"],
  ])("%s the question itself knows of shows Review from the first draw", async (_, known, fact) => {
    const view = over({ of: ship(1, known) }, { shipReview: never });
    await U.findBtn(view.slot, "Review BBP-1");
    U.noBtns(view.slot, "Ship BBP-1");
    U.hasText(row(view, "ask:a1"), fact);
  });
});

/** A review as the server read it at `readAt`. */
const readAs = (readAt: number, o: Partial<ShipSummary> = {}): ShipReviewResult => ({
  ...ship(1, o).review,
  readAt,
});

describe("Ship asks the server, which alone decides", () => {
  /** Two changes: the first one's review and the server's look at it are the test's to answer. */
  const early = async (o: { open?: boolean } = {}) => {
    const pass = stopClock();
    const review = A.deferred<ShipReviewResult>();
    let reading = review.promise;
    const replies: ReturnType<typeof A.deferred<{ results: ShipReply[] }>>[] = [];
    const view = render([ship(1), ship(2)], [], {
      shipReview: ({ askId }: { askId: string }) => (askId === "a1" ? reading : ship(2).review),
      shipReady: () => {
        replies.push(A.deferred<{ results: ShipReply[] }>());
        return replies.at(-1)!.promise;
      },
    });
    await U.findBtn(view.slot, "Ship BBP-1");
    if (o.open) U.toggleRow("ask:a1");
    const button = () => U.btn(row(view, "ask:a1"), /^(?:Ship|Checking…)/u);
    /** Presses Ship, and what it sent. */
    const press = async () => {
      const n = replies.length;
      fireEvent.click(button());
      await waitFor(() => expect(replies).toHaveLength(n + 1));
      return view.inputsOf("shipReady").at(-1);
    };
    /** The server answers the last press. */
    const stop = async (reason: string, at: number, over?: true) => {
      replies.at(-1)!.resolve({
        results: [{ askId: "a1", state: "stopped", reason, at, ...(over && { over }) }],
      });
      await waitFor(() => U.noText(row(view, "ask:a1"), "Checking…"));
    };
    /** The page reads the review again. */
    const reread = async (next: ShipReviewResult) => {
      reading = Promise.resolve(next);
      review.resolve(next);
      await refresh(view);
      await U.settle(20);
    };
    return { ...view, pass, review, replies, button, press, stop, reread };
  };
  const ASKED = { captainId: A.CAPTAIN, askIds: ["a1"] };
  const PLACES = [
    ["row", false],
    ["opened question", true],
  ] as const;

  test.each([
    ["row", false],
    ["opened question", true],
  ])("the %s asks the server, says Checking… and takes no second press", async (_, open) => {
    const view = await early({ open });
    const button = view.button();
    button.focus();
    expect(button.getAttribute("aria-disabled")).toBeNull();
    U.mouse(button);
    await waitFor(() => U.hasText(button, "Checking…"));
    expect(U.attr(button, "aria-disabled")).toBe("true");
    expect(button.disabled).toBe(false);
    U.tokens(button, "bg-(--foreground)");
    U.mouse(button);
    fireEvent.click(button);
    await U.settle();
    expect(view.inputsOf("shipReady")).toEqual([{ captainId: A.CAPTAIN, askIds: ["a1"] }]);
    // The review that comes in meanwhile changes none of that.
    view.review.resolve(ship(1).review);
    await waitFor(() => expect(view.of("shipReview").length).toBeGreaterThan(1));
    await U.settle(20);
    expect(view.button()).toBe(button);
    U.hasText(button, "Checking…");
    U.focused(button);
    // Nor is it counted as ready, or as sent.
    U.noBtns(view.slot, /^Ship \d+ ?ready$/u, /^Sending/u);
    view.replies[0]!.resolve({ results: [answered("a1")] });
    await waitFor(() => expect(row(view, "ask:a1").textContent).toMatch(/Sent$/u));
    expect(view.inputsOf("resolveAsk")).toEqual([]);
    // What had the focus is gone, and the banner has it.
    U.focused(U.byId(view.slot, "captain-needs-you"));
  });

  test.each(PLACES)(
    "the %s stays with the reason, and a press takes it along once it was half a second on screen",
    async (_, open) => {
      const view = await early({ open });
      expect(await view.press()).toEqual(ASKED);
      await view.stop("2 checks failed", 5);
      U.hasText(row(view, "ask:a1"), "2 checks failed");
      U.hasText(view.button(), "Ship");
      view.pass(450);
      expect(await view.press()).toEqual(ASKED);
      // It stood there all the while.
      view.pass(100);
      await view.stop("2 checks failed", 6);
      expect(await view.press()).toEqual({ ...ASKED, seen: "2 checks failed" });
      await view.stop("3 checks failed", 7);
      expect(await view.press()).toEqual(ASKED);
      expect(view.inputsOf("resolveAsk")).toEqual([]);
    },
  );

  test.each(PLACES)(
    "the %s goes by when a click was made, not by when it is heard",
    async (_, open) => {
      const view = await early({ open });
      view.review.resolve(readAs(1, { checks: FAILED }));
      await waitFor(() => U.hasText(row(view, "ask:a1"), "2 checks failed"));
      view.pass(550);
      U.mouse(view.button(), 0, { at: performance.now() - 300 });
      await waitFor(() => expect(view.inputsOf("shipReady")).toEqual([ASKED]));
    },
  );

  test.each(PLACES)(
    "the %s says the newest of the two: the server's answer, or a review read after it",
    async (_, open) => {
      const view = await early({ open });
      await view.press();
      await view.stop("Checks running", 5);
      // Read before that, and only now here.
      await view.reread(readAs(4));
      U.hasText(row(view, "ask:a1"), "Checks running");
      U.noBtns(view.slot, /^Ship 2 ?ready$/u);
      view.pass(550);
      await view.reread(readAs(6, { checks: FAILED }));
      U.hasText(row(view, "ask:a1"), "2 checks failed");
      U.noText(row(view, "ask:a1"), "Checks running");
      // The user had not read that.
      expect(await view.press()).toEqual(ASKED);
      await view.stop("2 checks failed", 7);
      await view.reread(readAs(8));
      U.noText(row(view, "ask:a1"), "checks failed");
      // An open one is not counted.
      if (!open) await U.findBtn(view.slot, /^Ship 2 ?ready$/u);
    },
  );

  test.each(PLACES)(
    "the %s holds to the server's answer over a review from the same read, until a newer one",
    async (_, open) => {
      const view = await early({ open });
      await view.press();
      await view.stop("Blocker", 5);
      await view.reread(readAs(5));
      U.hasText(row(view, "ask:a1"), "Blocker");
      U.noBtns(view.slot, /^Ship 2 ?ready$/u);
      // What that review read is not withheld.
      if (open) U.hasText(row(view, "ask:a1"), "checks passed");
      await view.reread(readAs(5, { checks: FAILED }));
      U.hasText(row(view, "ask:a1"), "Blocker");
      await view.reread(readAs(6));
      U.noText(row(view, "ask:a1"), "Blocker");
    },
  );

  test("a change that can no longer ship shows Review at once: the row opens, its question leads to it", async () => {
    const view = await early();
    const ship = view.button();
    ship.focus();
    await view.press();
    await view.stop("New commit", 5, true);
    U.hasText(row(view, "ask:a1"), "New commit");
    U.focused(toggleOf(row(view, "ask:a1")));
    U.clickBtn(view.slot, "Review BBP-1");
    expect(U.openKey()).toBe("ask:a1");
    U.noBtns(row(view, "ask:a1"), /^Ship/u);
    view.pass(550);
    U.clickBtn(row(view, "ask:a1"), "Review");
    expect(view.slot.inspection.navigateCalls).toHaveLength(1);
    expect(view.of("shipReady")).toHaveLength(1);
  });

  test("an opened question keeps the focus on its button as Ship becomes Review, which takes no press on its way", async () => {
    const view = await early({ open: true });
    const button = view.button();
    button.focus();
    await view.press();
    await view.stop("Already merged", 5, true);
    U.hasText(button, "Review");
    U.focused(button);
    U.mouse(button);
    expect(view.slot.inspection.navigateCalls).toEqual([]);
    // Nor does Ship, as it comes back.
    view.pass(550);
    await view.reread(readAs(6));
    U.hasText(button, "Ship");
    U.mouse(button);
    await U.settle(20);
    expect(view.of("shipReady")).toHaveLength(1);
  });

  test.each<[string, Partial<ShipSummary>, string]>([
    ["a new commit", { headMoved: { currentHead: "e".repeat(40), source: "pr" } }, "New commit"],
    ["a merge", { pr: { ...CLOSED.pr, state: "merged" } }, "Already merged"],
  ])(
    "%s that comes in meanwhile leaves Checking… until the server answers",
    async (_, now, fact) => {
      const view = await early();
      const button = view.button();
      button.focus();
      await view.press();
      await view.reread(readAs(4, now));
      U.hasText(row(view, "ask:a1"), fact);
      view.pass(550);
      U.mouse(button);
      fireEvent.click(button);
      await U.settle(20);
      expect(view.button()).toBe(button);
      U.hasText(button, "Checking…");
      U.focused(button);
      expect([U.openKey(), view.replies.length]).toEqual([null, 1]);
      await view.stop(fact, 5, true);
      U.btn(view.slot, "Review BBP-1");
    },
  );

  test.each(["Don’t ship", "Remind me later"])(
    "a Ship that ends leaves the focus of the user, who went on to another question: %s",
    async (name) => {
      const view = await early();
      await view.press();
      U.toggleRow("ask:a2");
      const other = U.btn(row(view, "ask:a2"), name);
      act(() => other.focus());
      view.replies[0]!.resolve({ results: [answered("a1")] });
      await waitFor(() => expect(row(view, "ask:a1").textContent).toMatch(/Sent$/u));
      U.focused(other);
    },
  );

  test("what came of a question is forgotten once it is gone", async () => {
    const view = await early();
    await view.press();
    await view.stop("Checks running", 5);
    view.review.resolve(readAs(6));
    expect([...shipStore.get(A.CAPTAIN).keys()]).toEqual(["a1"]);
    view.server.asks.shift();
    await refresh(view);
    await waitFor(() => expect([...shipStore.get(A.CAPTAIN).keys()]).toEqual([]));
  });

  test.each(["an answer", "an error"])(
    "%s that comes once its question is gone brings nothing back",
    async (what) => {
      const view = await early();
      U.mouse(view.button());
      await waitFor(() => expect(view.replies).toHaveLength(1));
      view.review.resolve(readAs(1));
      view.server.asks.shift();
      await refresh(view);
      const kept = () => [...shipStore.get(A.CAPTAIN).keys()];
      await waitFor(() => expect(kept()).toEqual([]));
      if (what === "an error") view.replies[0]!.reject(new Error("no connection"));
      else
        view.replies[0]!.resolve({
          results: [{ askId: "a1", state: "stopped", reason: "Checks running", at: 5 }],
        });
      await U.settle(20);
      expect(kept()).toEqual([]);
    },
  );

  test("an answer the server holds but could not deliver says so", async () => {
    const view = await early();
    U.mouse(view.button());
    await waitFor(() => expect(view.replies).toHaveLength(1));
    view.replies[0]!.resolve({
      results: [{ askId: "a1", state: "undelivered", reason: "The Captain is archived", at: 1 }],
    });
    U.hasText(await view.slot.findByRole("alert"), "The Captain is archived");
    await waitFor(() => expect(row(view, "ask:a1").textContent).toMatch(/Sent$/u));
  });

  test("a press just as a clean review comes in asks the server too", async () => {
    const view = await early();
    view.review.resolve(ship(1).review);
    await U.findBtn(view.slot, /^Ship 2 ?ready$/u);
    expect(await view.press()).toEqual(ASKED);
  });

  test("a check that fails says so, and Ship is there again", async () => {
    const view = await early();
    U.mouse(view.button());
    await waitFor(() => expect(view.replies).toHaveLength(1));
    view.replies[0]!.reject(new Error("no connection"));
    await waitFor(() => U.hasText(row(view, "ask:a1"), "Couldn’t ship"));
    // The row leaves room for the task: the tooltip has all of it.
    U.btn(view.slot, "Ship BBP-1");
    within(row(view, "ask:a1")).getByTitle("Couldn’t ship: no connection");
    U.hasText(view.button(), "Ship");
    // Which says nothing of the change, so it is nothing the user had read against it.
    view.pass(550);
    expect(await view.press()).toEqual(ASKED);
  });

  test("two checked at once each keep their reason", async () => {
    const replies = new Map<string, ReturnType<typeof A.deferred<{ results: ShipReply[] }>>>();
    const view = render([ship(1), ship(2)], [], {
      shipReview: never,
      shipReady: ({ askIds }: { askIds: string[] }) => {
        const reply = A.deferred<{ results: ShipReply[] }>();
        replies.set(askIds[0]!, reply);
        return reply.promise;
      },
    });
    for (const n of [1, 2]) fireEvent.click(await U.findBtn(view.slot, `Ship BBP-${n}`));
    await waitFor(() => expect(replies.size).toBe(2));
    for (const n of [1, 2]) {
      const result = { askId: `a${n}`, state: "stopped" as const, reason: `Reason ${n}`, at: 1 };
      replies.get(`a${n}`)!.resolve({ results: [result] });
      await waitFor(() => U.hasText(row(view, `ask:a${n}`), `Reason ${n}`));
    }
    U.hasText(row(view, "ask:a1"), "Reason 1");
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
    for (const name of [/^Change 1/u, /^Dismiss/u, /^Review/u, "Don’t ship"])
      U.mouse(U.btn(item, name), nth, second);
    await U.settle();
    expect(U.openKey()).toBe("ask:a1");
    nothingSent(view);
    U.openUrls(view.slot);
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
    ["Ship", /^Ship/u, (view) => waitFor(() => expect(view.of("shipReady")).toHaveLength(1))],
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

  test("on the last item left, which opens by itself", async () => {
    const pass = stopClock();
    const view = render([], [decision(2), decision(1)]);
    await U.findBtn(view.slot, /^Question 2/u);
    pass(550);
    view.server.asks = [decision(1)];
    U.mouse(U.dismissBtn("ask:a2"));
    U.mouse(await U.findBtn(row(view, "ask:a1"), /^Redis/u));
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

  test("a lone question opens by itself; a lone change only for what is known at first", async () => {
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

    // Its review comes after its row, whose Ship stays where it is.
    const failed = render([ship(1, { checks: FAILED })]);
    const button = await U.findBtn(failed.slot, "Ship BBP-1");
    await failed.slot.findByText(/2 checks failed/u);
    await U.settle(20);
    expect(U.openKey()).toBeNull();
    expect(U.btn(failed.slot, "Ship BBP-1")).toBe(button);
    A.cleanupBannerTest();

    const closed = render([ship(1, CLOSED)], [], { shipReview: never });
    await U.findId(closed.slot, "captain-needs-you");
    expect(U.openKey()).toBe("ask:a1");
    A.cleanupBannerTest();

    // The one left by another was read by then.
    const left = render([ship(1, { checks: FAILED })], [decision(2)]);
    await left.slot.findByText(/2 checks failed/u);
    left.server.asks = left.server.asks.slice(0, 1);
    await refresh(left);
    await waitFor(() => expect(U.openKey()).toBe("ask:a1"));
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
