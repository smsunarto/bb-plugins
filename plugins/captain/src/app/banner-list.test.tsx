// @vitest-environment jsdom
/** The banner's lists: which tab shows, how rows open, and shipping from a row. */
import { fireEvent, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, test, vi } from "vite-plus/test";
import type { AskItem, QueueItem } from "../core/queue.ts";
import type { CaptainTaskItem } from "../contract/rpc.ts";
import { type ShipReviewResult, type ShipSummary } from "../core/ship.ts";
import * as A from "../../test/app-fixtures.ts";

const U = A.ui;
const { banner } = await A.loadCaptainSlots();
afterEach(() => (A.cleanupBannerTest(), vi.useRealTimers(), vi.restoreAllMocks()));

const FAILED = A.makeShipChecks({ status: "failed", passed: 1, failed: 2, items: [] });
const PENDING = A.makeShipChecks({ status: "pending", passed: 1, pending: 2, items: [] });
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

const row = ({ slot }: View, key: string) =>
  slot.container.querySelector<HTMLElement>(`li[data-captain-item="${key}"]`)!;
const decision = (n: number, o: Partial<AskItem> = {}) =>
  A.makeAsk({ id: `a${n}`, text: `Question ${n}`, task: `BBP-${n}`, since: 1_000 + n, ...o });

const { stopClock } = A;

describe("shipping from a row", () => {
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
    await view.slot.findByText("1 of 2 sent to ship");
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
});

describe("opening rows", () => {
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
});
