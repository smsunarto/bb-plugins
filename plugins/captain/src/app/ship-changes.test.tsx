// @vitest-environment jsdom
/** Request changes on a ship question: the same box as on a plan, in the banner and the Overview. */
import { cleanup, fireEvent, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, test, vi } from "vite-plus/test";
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
  /** What the server says to Ship. */
  shipReady?: () => unknown,
  /** Its live review comes in, and it passes. */
  passes = shipReady === undefined,
) {
  const summary = A.makeShipSummary();
  const ask = A.makeShipAsk(summary);
  expect(ask.options).toEqual(["Ship", "Hold"]);
  const rpc = {
    shipReview: () =>
      passes
        ? { summary, unavailableReason: null, liveHead: "matched", readAt: 1 }
        : new Promise(() => {}),
    resolveAsk,
    ...(shipReady && { shipReady }),
  };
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
  await U.findBtn(slot, passes ? "ShipRecommended" : SHIP);
  const inputs = () =>
    slot.inspection.rpcCalls
      .filter(({ method }) => method === "resolveAsk")
      .map(({ input }) => input);
  const root = () =>
    where === "banner" ? U.row(ask.key) : U.byId(slot, "captain-overview-answer").parentElement!;
  return { slot, inputs, key: ask.key, root };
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
  // As in the banner, the box is closed, and has the words once it is opened.
  expect(second.slot.queryByRole("textbox")).toBeNull();
  U.clickBtn(second.slot, "Request changes");
  expect(box(second.slot).value).toBe(WORDS);
  U.clickBtn(second.slot, "Send changes");
  await second.slot.findByText("no route");
  U.clickBtn(second.slot, "Request changes");
  expect(box(second.slot).value).toBe(WORDS);
});

test("words kept by Cancel leave the Overview's box closed when the question is opened again", async () => {
  const { slot } = await openShip("Overview");
  U.clickBtn(slot, "Request changes");
  U.change(box(slot), WORDS);
  U.clickBtn(slot, "Cancel");
  const row = () => slot.getByRole("button", { name: /Ship ask banner layout/u });
  for (const open of ["false", "true"]) {
    fireEvent.click(row());
    expect(U.expanded(row())).toBe(open);
  }
  U.btn(slot, SHIP);
  expect(slot.queryByRole("textbox")).toBeNull();
  U.clickBtn(slot, "Request changes");
  expect(box(slot).value).toBe(WORDS);
});

/** A finger's or a mouse's click, which a key's is not, dated by the page's clock as in a browser. */
function press(name: RegExp | string, slot: Slot) {
  const click = new MouseEvent("click", { bubbles: true, cancelable: true, detail: 1 });
  Object.defineProperty(click, "timeStamp", { value: performance.now() });
  fireEvent(U.btn(slot, name), click);
}
test.each(["ship", "plan"] as const)(
  "in the Overview, what comes back as the box of a %s closes takes no press for half a second",
  async (kind) => {
    const plan = A.makeAsk({
      id: "a1",
      key: "ask:a1",
      askKind: "plan",
      text: "Approve the plan",
      options: ["Approve", "Request changes", "Hold"],
    });
    const summary = A.makeShipSummary();
    const item = kind === "plan" ? plan : A.makeShipAsk(summary);
    const slot = A.renderCaptainOverview(overview, {
      rpc: {
        ...A.EMPTY_OVERVIEW_RPC,
        shipReview: () => ({ summary, unavailableReason: null }),
        resolveAsk: () => ({ state: "answered", warnings: [] }),
        asks: () => ({ items: [item as QueueItem] }),
      },
    });
    const title = kind === "plan" ? /Approve the plan/u : /Ship ask banner layout/u;
    const row = await slot.findByRole("button", { name: title });
    if (U.expanded(row) === "false") fireEvent.click(row);
    const lead = kind === "plan" ? "Approve" : SHIP;
    await U.findBtn(slot, lead);
    const sent = () =>
      slot.inspection.rpcCalls
        .map(({ method }) => method)
        .filter((method) => ["resolveAsk", "shipReady", "dismiss", "defer"].includes(method));
    const all = [lead, "Remind me later", /^Dismiss/u, ...(kind === "plan" ? ["Hold"] : [])];
    press("Request changes", slot);
    slot.getByRole("textbox");
    press("Cancel", slot);
    for (const name of [...all, "Request changes"]) press(name, slot);
    await U.settle(20);
    expect(sent()).toEqual([]);
    expect(slot.queryByRole("textbox")).toBeNull();
    // Later the same press counts, and a key's counts at any time.
    await U.settle(550);
    press("Request changes", slot);
    press("Cancel", slot);
    U.clickBtn(slot, "Request changes");
    U.clickBtn(slot, "Cancel");
    await U.settle(550);
    press(lead, slot);
    await waitFor(() => expect(sent()).toEqual([kind === "plan" ? "resolveAsk" : "shipReady"]));
  },
);

const stop = (reason: string) => ({
  results: [{ askId: "a1", state: "stopped", reason, at: 5 }],
});

test.each(surfaces)(
  "Request changes pressed in the %s while Ship is Checking… opens its box, and its words are the answer",
  async (where) => {
    const reply = A.deferred<unknown>();
    const { slot, inputs, root } = await openShip(where, undefined, () => reply.promise);
    U.clickBtn(slot, SHIP);
    await U.findBtn(slot, "Checking…");
    U.clickBtn(slot, "Request changes");
    U.change(box(slot), WORDS);
    U.clickBtn(slot, "Send changes");
    await waitFor(() => expect(inputs()).toEqual([CHANGES]));
    // As the server says to a Ship that comes after the answer.
    reply.resolve(stop("Already answered"));
    await U.settle(20);
    expect(slot.queryByRole("textbox")).toBeNull();
    U.noBtns(slot, SHIP, "Checking…", "Request changes");
    U.hasText(root(), /Request changes|Sent/u);
  },
);

test.each(surfaces)(
  "a Ship that comes back refused in the %s leaves an open box, its words and the focus in it",
  async (where) => {
    const reply = A.deferred<unknown>();
    const { slot, inputs, root } = await openShip(where, undefined, () => reply.promise);
    U.clickBtn(slot, SHIP);
    await U.findBtn(slot, "Checking…");
    U.clickBtn(slot, "Request changes");
    const typing = box(slot);
    U.change(typing, WORDS);
    // What the server says is out of view, and is not scrolled to from the box.
    vi.spyOn(document, "elementFromPoint").mockReturnValue(null);
    const scrolled = vi.spyOn(Element.prototype, "scrollIntoView");
    reply.resolve(stop("2 checks failed"));
    await waitFor(() => U.hasText(root(), "2 checks failed"));
    expect(scrolled).not.toHaveBeenCalled();
    vi.restoreAllMocks();
    expect(box(slot)).toBe(typing);
    expect(typing.value).toBe(WORDS);
    U.focused(typing);
    U.clickBtn(slot, "Send changes");
    await waitFor(() => expect(inputs()).toEqual([CHANGES]));
  },
);

test("a change known to pass goes at once in the Overview, and brings its open box back if it is refused", async () => {
  const reply = A.deferred<unknown>();
  const { slot } = await openShip("Overview", undefined, () => reply.promise, true);
  U.clickBtn(slot, "Request changes");
  U.change(box(slot), WORDS);
  // Under the box, Ship is still there to be pressed.
  U.clickBtn(slot, "ShipRecommended");
  await waitFor(() => expect(slot.queryByRole("textbox")).toBeNull());
  reply.resolve(stop("2 checks failed"));
  await waitFor(() => expect(box(slot).value).toBe(WORDS));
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
