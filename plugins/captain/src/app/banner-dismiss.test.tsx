// @vitest-environment jsdom
import { act, fireEvent, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, test, vi } from "vitest";
import type { AskItem, NoteKind, QueueItem } from "../contract/queue.ts";
import * as A from "../../test/app-fixtures.ts";

const { CAPTAIN, SAMPLE_STEPS, ui: U } = A;
const { banner, overview } = await A.loadCaptainSlots();

afterEach(() => (A.cleanupBannerTest(), vi.restoreAllMocks()));

const NOW = Date.now();
const A1 = { captainId: CAPTAIN, key: "ask:a1" };
const ask = (overrides: Partial<AskItem> = {}): QueueItem =>
  A.makeAsk({ detail: "Builds re-download deps.", since: NOW - 40 * 60_000, ...overrides });
const decision = ask();
const note = (id: string, noteKind: NoteKind, text: string) =>
  A.makeNote({ id, noteKind, text, since: NOW - 5 * 60_000 });
const blocked = (extra: Partial<QueueItem & { kind: "blocked" }> = {}): QueueItem =>
  A.makeBlocked({ since: NOW, ...extra });

/** One item of each kind the banner lists, by name. */
const KINDS = {
  decision,
  improve: ask({ askKind: "improve" }),
  access: ask({
    askKind: "access",
    options: ["Done", "Can't now"],
    link: { url: "https://linear.app/login", label: "Sign in to Linear", bbBrowser: false },
  }),
  ship: ask({
    askKind: "ship",
    text: "Ship PLUG-8: Render PR images",
    options: ["Ship", "Hold"],
    head: "a".repeat(40),
    verdict: "passed",
  }),
  plan: ask({
    askKind: "plan",
    text: "Approve the cache plan",
    detail: "# Plan\n\n1. Add Redis.",
    options: ["Approve", "Request changes", "Hold"],
  }),
  steps: ask({
    askKind: "access",
    text: "Set up the Convex project",
    options: [],
    steps: SAMPLE_STEPS,
  }),
  "blocked approval": blocked(),
  "blocked secret": blocked({
    interactionKind: "plugin",
    title: "secrets request: UNITY_TOKEN",
    secret: { names: ["UNITY_TOKEN"], purpose: "Build the game" },
  }),
  "blocked sudo": blocked({
    title: "sudo request",
    interactionKind: "plugin",
    sudo: { command: "pacman -S ffmpeg", host: "Dev PC", purpose: null },
  }),
  "blocked plan": blocked({ plan: "# Plan\n\nShip it." }),
  health: A.makeHealth({ since: NOW }),
  blocker: note("n3", "blocker", "Dev Mac is offline"),
  "update: an answer": note("n5", "answer", "Tasks reads use one index"),
  "update: a result": note("n6", "result", "The share button shipped"),
} satisfies Record<string, QueueItem>;

const LOGS = ask({
  id: "a2",
  askKind: "improve",
  text: "Trim the logs",
  detail: "Logs grow without bound.",
});

type Rpc = Record<string, (...args: never[]) => unknown>;
type Read = "asks" | "crew" | "notes";
const readOf = ({ kind }: QueueItem): Read =>
  kind === "ask" ? "asks" : kind === "note" ? "notes" : "crew";

/**
 * The banner over a fake server that holds `items` in their reads. A Dismiss takes its item off
 * the server, unless `refuse` names it: that throws the reason instead. Pass the `server` of an
 * earlier render to come back to it.
 */
async function render(
  items: QueueItem[],
  o: {
    refuse?: Record<string, string>;
    server?: QueueItem[];
    gate?: Promise<void>;
    rpc?: Rpc;
  } = {},
) {
  const server = o.server ?? [...items];
  const read = (name: Read) => () => server.filter((item) => readOf(item) === name);
  const { slot, inputsOf } = A.renderCaptainBanner(banner, {
    asks: read("asks"),
    crew: read("crew"),
    notes: read("notes"),
    rpc: {
      ...o.rpc,
      dismiss: async ({ key }: { key: string }) => {
        await o.gate;
        const reason = o.refuse?.[key];
        if (reason !== undefined) throw new Error(reason);
        remove(key);
        return { dismissedAt: NOW };
      },
    },
  });
  const remove = (key: string) => {
    const at = server.findIndex((item) => item.key === key);
    if (at !== -1) server.splice(at, 1);
  };
  const card = await U.findId(slot, "captain-needs-you");
  return { slot, card, inputsOf, server, remove };
}
type View = Awaited<ReturnType<typeof render>>;

/** Opens an item unless it is open already. */
const openItem = (key: string) => {
  if (U.openKey() !== key) U.toggleRow(key);
};
/** Dismisses an item from beside its open title. */
function dismiss(item: QueueItem) {
  openItem(item.key);
  U.dismiss(item.key);
}
const rows = () =>
  [...document.querySelectorAll("[data-captain-item]")].map((row) =>
    U.attr(row, "data-captain-item"),
  );
const refusals = () =>
  [...document.querySelectorAll("[data-captain-dismiss-failed]")].map((line) => line.textContent);
const sent = (view: View, expected: unknown[]) => U.rpcInputs(view.inputsOf, "dismiss", expected);

/** What the server is told to dismiss `item`: a paused thread's request is named with its thread. */
const told = (item: QueueItem) => ({
  captainId: CAPTAIN,
  key: item.key,
  ...(item.kind === "blocked" && { threadId: item.threadId }),
});
/** Nothing was answered, shipped or put off: Dismiss is none of those. */
const onlyDismissed = (view: View) => {
  for (const method of ["resolveAsk", "shipReady", "finishSteps", "defer"])
    expect(view.inputsOf(method), method).toEqual([]);
};
/** Ship questions whose review has passed, so their rows offer Ship. */
const passed: Rpc = {
  shipReview: () => ({
    summary: A.makeShipSummary(),
    unavailableReason: null,
    liveHead: "matched",
  }),
};
const TWIN = ask({ id: "a9", key: "ask:a9", text: "Rotate the keys", task: "BBP-9" });

describe("every item can be dismissed", () => {
  test.each(Object.entries(KINDS))("%s, open", async (_name, item) => {
    const view = await render([item]);
    // A lone item that has to be read opens by itself; an update opens when pressed.
    if (item.kind === "note" && item.noteKind !== "blocker") openItem(item.key);
    await waitFor(() => expect(U.openKey()).toBe(item.key));
    const row = U.row(item.key);
    const button = U.dismissBtn(item.key);
    expect(button.getAttribute("aria-label")).toMatch(/^Dismiss ./u);
    // With the title, before the text and every answer, so nothing has to be scrolled past.
    U.follows(row.querySelector("[data-captain-title]")!, button);
    U.follows(button, U.byId(row, "captain-meta"));
    expect(button.closest("[data-captain-answers]")).toBeNull();
    U.noBtns(row, /Got it/u);
    U.dismiss(item.key);
    await sent(view, [told(item)]);
    await waitFor(() => expect(rows()).toEqual([]));
    onlyDismissed(view);
  });

  test.each(Object.entries(KINDS))("%s, closed, without opening it", async (_name, item) => {
    const view = await render([item, TWIN]);
    if (item.kind === "note" && item.noteKind !== "blocker") U.pickTab(view.slot, /^Updates/u);
    expect(U.openKey()).toBeNull();
    U.dismiss(item.key);
    await sent(view, [told(item)]);
    await waitFor(() => expect(rows()).toEqual([TWIN.key]));
    onlyDismissed(view);
    expect(view.inputsOf("seeNote")).toEqual([]);
  });

  test("a change that is ready to ship, from its row, is neither shipped nor held", async () => {
    const view = await render([KINDS.ship, TWIN], { rpc: passed });
    const ship = await U.findBtn(U.row(KINDS.ship.key), /^Ship/u);
    await waitFor(() => expect(ship.disabled).toBe(false));
    U.dismiss(KINDS.ship.key);
    await sent(view, [A1]);
    onlyDismissed(view);
  });
});

describe("a Dismiss nobody meant", () => {
  test("Enter on a row just reached opens it, or does nothing on its Dismiss", async () => {
    const view = await render([decision, TWIN]);
    const button = U.dismissBtn(decision.key);
    // Reached by keyboard, so it is no hidden or skipped control.
    expect([button.tabIndex, button.disabled]).toEqual([0, false]);
    // Not prevented, the browser turns either key into a click.
    expect(U.key(button, "Enter")).toBe(false);
    expect(U.key(button, " ")).toBe(true);
    const toggle = U.row(decision.key).querySelector("button")!;
    expect(U.expanded(toggle)).toBe("false");
    expect(U.key(toggle, "Enter")).toBe(true);
    expect(view.inputsOf("dismiss")).toEqual([]);
  });

  test("the second click of a double click never takes the next item", async () => {
    const view = await render([decision, LOGS, TWIN]);
    U.dismiss(decision.key);
    await waitFor(() => expect(rows()).toHaveLength(2));
    fireEvent.click(U.dismissBtn(LOGS.key));
    // Nor does one that opened a row land on the Dismiss that came under the pointer.
    await U.settle();
    expect(rows()).toHaveLength(2);
    U.toggleRow(TWIN.key);
    fireEvent.click(U.dismissBtn(TWIN.key));
    await U.settle();
    expect(U.openKey()).toBe(TWIN.key);
    expect(view.inputsOf("dismiss")).toEqual([A1]);
  });

  test("an item whose answer is being sent has no Dismiss", async () => {
    const never = () => new Promise<never>(() => {});
    const stepsDone = {
      ...KINDS.steps,
      id: "a7",
      key: "ask:a7",
      stepProgress: { at: 1, outcomes: SAMPLE_STEPS.map(() => ({ kind: "done" })) },
    } as QueueItem;
    const items = [decision, { ...KINDS.ship, id: "a5", key: "ask:a5" } as QueueItem, stepsDone];
    const view = await render(items, {
      rpc: { ...passed, resolveAsk: never, shipReady: never, finishSteps: never },
    });
    const noDismiss = (key: string) => {
      U.hasText(U.row(key), "Sending…");
      expect(within(U.row(key)).queryAllByRole("button")).toEqual([]);
    };
    openItem(decision.key);
    U.clickBtn(U.row(decision.key), /^Redis/u);
    await waitFor(() => noDismiss(decision.key));
    const ship = await U.findBtn(U.row("ask:a5"), /^Ship/u);
    await waitFor(() => expect(ship.disabled).toBe(false));
    await U.settle(550);
    fireEvent.click(ship);
    await waitFor(() => noDismiss("ask:a5"));
    openItem(stepsDone.key);
    U.clickBtn(U.row(stepsDone.key), "Finish");
    await waitFor(() => noDismiss(stepsDone.key));
    expect(view.inputsOf("finishSteps")).toEqual([{ askId: "a7" }]);
    expect(view.inputsOf("dismiss")).toEqual([]);
  });
});

describe("Immediate dismissal", () => {
  test("the row goes at once, while the server is still being told", async () => {
    const gate = A.deferred();
    const view = await render([decision, LOGS], { gate: gate.promise });
    dismiss(decision);
    await sent(view, [A1]);
    expect(rows()).toEqual([LOGS.key]);
    expect(refusals()).toEqual([]);
    await act(async () => gate.resolve());
    await U.settle();
    expect(rows()).toEqual([LOGS.key]);
  });

  test("Overview hides an in-flight dismissal in both views", async () => {
    const gate = A.deferred<{ dismissedAt: number }>();
    await render([decision]);
    const tab = A.renderCaptainOverview(overview, {
      rpc: A.buildBannerRpc({ asks: [decision], rpc: { dismiss: () => gate.promise } }),
    });
    await U.clickFound(tab, /Pick the cache backend/u);
    expect(rows()).toEqual([decision.key]);
    await U.clickFound(await U.findId(tab, "captain-overview"), "Dismiss");
    await U.expectRpc(tab, "dismiss", [A1]);
    expect(rows()).toEqual([]);
    gate.resolve({ dismissedAt: NOW });
  });

  test("navigating away still sends it, and the item is gone on return (round 2, finding 1)", async () => {
    const first = await render([decision, LOGS]);
    dismiss(decision);
    first.slot.unmount();
    await sent(first, [A1]);
    const back = await render([], { server: first.server });
    expect(rows()).toEqual([LOGS.key]);
    U.noText(back.card, "Pick the cache backend");
    expect(refusals()).toEqual([]);
  });
});

describe("a refused Dismiss (finding 6)", () => {
  test("brings the item back in its place with the server's reason", async () => {
    const gate = A.deferred();
    const view = await render([decision, LOGS], {
      refuse: { "ask:a1": "a1 is snoozed elsewhere" },
      gate: gate.promise,
    });
    dismiss(decision);
    await waitFor(() => expect(rows()).toEqual([LOGS.key]));
    gate.resolve();
    await waitFor(() =>
      expect(refusals()).toEqual([
        "Couldn't dismiss Pick the cache backend: a1 is snoozed elsewhere",
      ]),
    );
    expect(rows()).toEqual([decision.key, LOGS.key]);
    U.hasText(view.card, "Pick the cache backend");
  });

  test("leaves a question answered elsewhere gone, with the reason", async () => {
    const gate = A.deferred();
    const view = await render([decision, LOGS], {
      refuse: { "ask:a1": 'a1 was already answered "Redis"' },
      gate: gate.promise,
    });
    dismiss(decision);
    view.remove("ask:a1");
    gate.resolve();
    await waitFor(() =>
      expect(refusals()).toEqual([
        'Couldn\'t dismiss Pick the cache backend: a1 was already answered "Redis"',
      ]),
    );
    await waitFor(() => expect(rows()).toEqual([LOGS.key]));
  });

  test("a later dismissal keeps the previous refusal visible", async () => {
    const view = await render([decision, LOGS], { refuse: { "ask:a1": "First refusal" } });
    dismiss(decision);
    await waitFor(() => expect(refusals()).toHaveLength(1));
    dismiss(LOGS);
    await sent(view, [A1, { captainId: CAPTAIN, key: LOGS.key }]);
    await waitFor(() => expect(rows()).toEqual([decision.key]));
    expect(refusals()).toEqual(["Couldn't dismiss Pick the cache backend: First refusal"]);
  });

  test("names each refused item with its own reason, grouping a shared one (round 2, finding 8)", async () => {
    const gate = A.deferred();
    const expo = note("n4", "blocker", "Expo is signed out");
    const items = [decision, KINDS["blocked approval"], KINDS.blocker, expo];
    await render(items, {
      refuse: {
        "ask:a1": 'a1 was already answered "Redis"',
        "blocked:int_1": "blocked:int_1 is no longer pending",
        "note:n3": "the Captain cleared it",
        "note:n4": "the Captain cleared it",
      },
      gate: gate.promise,
    });
    for (const item of items) dismiss(item);
    expect(rows()).toEqual([]);
    gate.resolve();
    await waitFor(() => expect(refusals()).toHaveLength(3));
    expect(refusals().toSorted()).toEqual([
      "Couldn't dismiss Dev Mac is offline, Expo is signed out: the Captain cleared it",
      "Couldn't dismiss Implement needs you: approval: command execution: blocked:int_1 is no longer pending",
      'Couldn\'t dismiss Pick the cache backend: a1 was already answered "Redis"',
    ]);
  });
});

test.each([1, 2])("retry after %i refusals", async (count) => {
  const refuse: Record<string, string> = { "ask:a1": "Unavailable" };
  const { server, inputsOf } = await render([decision], { refuse });
  for (let i = 0; i < count; i++) {
    dismiss(decision);
    await waitFor(() => expect(inputsOf("dismiss")).toHaveLength(i + 1));
    await waitFor(() => expect(rows()).toEqual([decision.key]));
    await waitFor(() =>
      expect(refusals()).toEqual(["Couldn't dismiss Pick the cache backend: Unavailable"]),
    );
  }
  delete refuse["ask:a1"];
  dismiss(decision);
  await waitFor(() => expect(server).toEqual([]));
  await waitFor(() => expect(rows()).toEqual([]));
  expect(refusals()).toEqual([]);
});

test("retry clears only its own refusal when two asks have the same label", async () => {
  const refuse: Record<string, string> = { "ask:a1": "Unavailable", "ask:a2": "Busy" };
  const twin = ask({ id: "a2", detail: "Second request." });
  const view = await render([decision, twin], { refuse });
  dismiss(decision);
  await waitFor(() => expect(refusals()).toHaveLength(1));
  dismiss(twin);
  await waitFor(() => expect(refusals()).toHaveLength(2));
  await waitFor(() => expect(rows()).toEqual([decision.key, twin.key]));
  delete refuse["ask:a1"];
  dismiss(decision);
  await waitFor(() => expect(view.server.map((item) => item.key)).toEqual(["ask:a2"]));
  expect(view.inputsOf("dismiss")).toEqual([A1, { captainId: CAPTAIN, key: "ask:a2" }, A1]);
  expect(refusals()).toEqual(["Couldn't dismiss Pick the cache backend: Busy"]);
});
