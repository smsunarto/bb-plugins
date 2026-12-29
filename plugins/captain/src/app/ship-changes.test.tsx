// @vitest-environment jsdom
/** Request changes on a ship question: the same box as on a plan, in the banner and the Overview. */
import { cleanup, fireEvent, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, test } from "vitest";
import type { QueueItem } from "../contract/queue.ts";
import * as A from "../../test/app-fixtures.ts";
import { resetDraftCache } from "./other-drafts.ts";

const { banner, overview } = await A.loadCaptainSlots();
const { ui: U } = A;
beforeEach(() => (window.localStorage.clear(), resetDraftCache()));
afterEach(() => A.cleanupBannerTest());

const SHIP = /^Ship ?(?:Recommended)?$/u;
const WORDS = "Rename the button.\nThen ship it.";
const CHANGES = { askId: "a1", answer: "Request changes", feedback: WORDS };
const surfaces = ["banner", "Overview"] as const;

/** An opened ship question as every one is stored, with the options Ship and Hold. */
async function openShip(
  where: (typeof surfaces)[number],
  resolveAsk: () => unknown = () => ({ state: "answered", warnings: [] }),
) {
  const summary = A.makeShipSummary();
  const ask = A.makeShipAsk(summary);
  expect(ask.options).toEqual(["Ship", "Hold"]);
  const rpc = { shipReview: () => ({ summary, unavailableReason: null }), resolveAsk };
  const slot =
    where === "banner"
      ? A.renderCaptainBanner(banner, { asks: [ask, A.makeAsk({ id: "a2" })], rpc }).slot
      : A.renderCaptainOverview(overview, {
          // The same plugin as the banner's, so that they share a draft.
          pluginId: null,
          rpc: { ...A.EMPTY_OVERVIEW_RPC, ...rpc, asks: () => ({ items: [ask as QueueItem] }) },
        });
  if (where === "banner") {
    await U.findId(slot, "captain-needs-you");
    if (U.openKey() === null) U.toggleRow(ask.key);
  } else {
    const row = await slot.findByRole("button", { name: /Ship ask banner layout/u });
    if (U.expanded(row) === "false") fireEvent.click(row);
  }
  await U.findBtn(slot, SHIP);
  const inputs = () =>
    slot.inspection.rpcCalls
      .filter(({ method }) => method === "resolveAsk")
      .map(({ input }) => input);
  return { slot, inputs, key: ask.key };
}
type Slot = Awaited<ReturnType<typeof openShip>>["slot"];
const box = (slot: Slot) =>
  slot.getByRole("textbox", { name: "What should change before it ships" }) as HTMLTextAreaElement;

test.each(surfaces)(
  "a question stored with Ship and Hold has Request changes in the %s, which sends the words typed",
  async (where) => {
    const { slot, inputs } = await openShip(where);
    U.noBtns(slot, /^Don.t ship/u, /^Hold/u);
    U.clickBtn(slot, "Request changes");
    U.focused(box(slot));
    // Nothing goes without words.
    U.change(box(slot), "  \n ");
    expect(U.btn(slot, "Send changes").disabled).toBe(true);
    U.key(box(slot), "Enter", { ctrlKey: true });
    expect(slot.getByRole("alert").textContent).toBe("Say what should change before sending.");
    // Enter is a line break: the words may take more than one.
    U.change(box(slot), `  ${WORDS} `);
    U.key(box(slot), "Enter");
    await U.settle(20);
    expect(inputs()).toEqual([]);
    U.clickBtn(slot, "Send changes");
    await waitFor(() => expect(inputs()).toEqual([CHANGES]));
  },
);

test.each(surfaces)("the word Ship typed in the %s's box never ships", async (where) => {
  const { slot, inputs } = await openShip(where);
  U.clickBtn(slot, "Request changes");
  U.change(box(slot), "Ship");
  U.key(box(slot), "Enter", { ctrlKey: true });
  await waitFor(() => expect(inputs()).toEqual([{ ...CHANGES, feedback: "Ship" }]));
});

test.each(surfaces)(
  "Cancel in the %s sends nothing, brings the answers back and keeps what was typed",
  async (where) => {
    const { slot, inputs } = await openShip(where);
    U.clickBtn(slot, "Request changes");
    U.change(box(slot), "Rename it");
    U.clickBtn(slot, "Cancel");
    expect(slot.queryByRole("textbox")).toBeNull();
    U.btn(slot, SHIP);
    // Focus is not lost to the page.
    if (where === "banner") U.focused(U.btn(slot, "Request changes"));
    else expect(document.activeElement).not.toBe(document.body);
    U.clickBtn(slot, "Request changes");
    expect(box(slot).value).toBe("Rename it");
    expect(inputs()).toEqual([]);
  },
);

test("the words typed stay through a closed row, a reload, the Overview and a refused send", async () => {
  const first = await openShip("banner");
  U.clickBtn(first.slot, "Request changes");
  U.change(box(first.slot), WORDS);
  for (const _ of ["close", "open"]) U.toggleRow(first.key);
  U.clickBtn(first.slot, "Request changes");
  expect(box(first.slot).value).toBe(WORDS);

  cleanup();
  resetDraftCache();
  const second = await openShip("Overview", () => Promise.reject(new Error("no route")));
  // A draft opens its box in place.
  expect(box(second.slot).value).toBe(WORDS);
  U.clickBtn(second.slot, "Send changes");
  await second.slot.findByText("no route");
  U.clickBtn(second.slot, "Request changes");
  expect(box(second.slot).value).toBe(WORDS);
});

test.each(
  surfaces.flatMap((where) => (["dismiss", "defer"] as const).map((op) => [where, op] as const)),
)(
  "in the %s, a question whose Request changes was cancelled can still be put away: %s",
  async (where, op) => {
    const { slot, inputs, key } = await openShip(where);
    U.clickBtn(slot, "Request changes");
    U.change(box(slot), "Rename it");
    U.clickBtn(slot, "Cancel");
    const item = where === "banner" ? U.row(key) : slot.container;
    if (op === "dismiss") fireEvent.click(within(item).getByRole("button", { name: /^Dismiss/u }));
    else if (where === "banner") U.pickLater(slot, /^In 1 hour/u);
    else U.clickBtn(slot, "Remind me later");
    await waitFor(() =>
      expect(slot.inspection.rpcCalls.filter(({ method }) => method === op)).toHaveLength(1),
    );
    expect(inputs()).toEqual([]);
  },
);
