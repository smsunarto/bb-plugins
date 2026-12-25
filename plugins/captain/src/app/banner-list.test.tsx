// @vitest-environment jsdom
/** The banner's lists: which tab shows, how rows open, and shipping from a row. */
import { act, fireEvent, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, test, vi } from "vitest";
import type { AskItem, QueueItem } from "../contract/queue.ts";
import type { ShipReviewResult, ShipSummary } from "../contract/ship.ts";
import * as A from "../../test/app-fixtures.ts";

const U = A.ui;
const { banner } = await A.loadCaptainSlots();
afterEach(() => (A.cleanupBannerTest(), vi.useRealTimers(), vi.restoreAllMocks()));

const FAILED = A.makeShipChecks({ status: "failed", passed: 1, failed: 2, items: [] });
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
  const server = { asks: [...ships.map(({ item }) => item), ...others] as QueueItem[] };
  const reviews = new Map(ships.map(({ item, review }) => [item.id, review]));
  const view = A.renderCaptainBanner(banner, {
    asks: () => server.asks,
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
    await U.clickFound(view.slot, "Ship 3 ready");
    await waitFor(() =>
      expect(view.inputsOf("shipReady")).toEqual([
        { captainId: A.CAPTAIN, askIds: ["a1", "a2", "a4"] },
      ]),
    );
    // The failed one says why in its row, and has no Ship there.
    U.hasText(row(view, "ask:a3"), "2 checks failed");
    U.noBtns(row(view, "ask:a3"), /^Ship/u);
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
    await U.clickFound(view.slot, "Ship 2 ready");
    await waitFor(() => U.hasText(row(view, "ask:a2"), "New commit"));
    U.noBtns(row(view, "ask:a2"), /^Ship/u);
    U.hasText(row(view, "ask:a1"), "Sent");
    await view.slot.findByText("1 change sent to ship, 1 change not shipped");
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
    U.mouse(U.btn(view.slot, "Ship 2 ready"));
    U.mouse(U.btn(row(view, "ask:a2"), "Don’t ship"));
    await U.settle(550);
    U.mouse(U.btn(view.slot, "Ship BBP-2"), 2);
    expect(["shipReady", "resolveAsk"].map(view.inputsOf)).toEqual([[], []]);
    U.mouse(U.btn(view.slot, "Ship BBP-2"));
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

  test("a row waits for its live review before it offers Ship", async () => {
    const reply = A.deferred<ShipReviewResult>();
    const one = ship(1);
    const view = render([one, ship(2)], [], {
      shipReview: ({ askId }: { askId: string }) =>
        askId === "a1" ? reply.promise : ship(2).review,
    });
    expect((await U.findBtn(view.slot, "Ship BBP-1")).disabled).toBe(true);
    U.noBtns(view.slot, /Ship \d ready/u);
    reply.resolve(one.review);
    await waitFor(() => expect(U.btn(view.slot, "Ship BBP-1").disabled).toBe(false));
    U.btn(view.slot, "Ship 2 ready");
  });

  test("Don’t ship on a row answers Hold", async () => {
    const view = render([ship(1), ship(2)]);
    await waitFor(() => expect(U.btn(view.slot, "Ship BBP-1").disabled).toBe(false));
    fireEvent.click(within(row(view, "ask:a1")).getByRole("button", { name: "Don’t ship" }));
    await waitFor(() =>
      expect(view.inputsOf("resolveAsk")).toEqual([{ askId: "a1", answer: "Hold" }]),
    );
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
    U.noBtns(clean.slot, /Ship \d ready/u);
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
});
