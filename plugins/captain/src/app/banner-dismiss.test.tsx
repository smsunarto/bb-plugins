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

/** Longer than a click is held back after rows moved. */
const SETTLED = 550;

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

/** Each kind's closed row that its button opens, and the word on it. */
const LABELS: [string, QueueItem, string][] = [
  ["a question", decision, "Answer"],
  ["an improvement", KINDS.improve, "Answer"],
  ["access", KINDS.access, "Start"],
  ["guided steps", KINDS.steps, "Start"],
  [
    "guided steps, part done",
    ask({
      askKind: "access",
      options: [],
      steps: SAMPLE_STEPS,
      stepProgress: { at: 1, outcomes: SAMPLE_STEPS.map((_, n) => (n ? null : { kind: "done" })) },
    }),
    "Resume",
  ],
  ["a blocker", KINDS.blocker, "View"],
  ["a problem with nothing to press", { ...KINDS.health, action: null }, "View"],
];
/** The rows whose button acts, and what it is named by. */
const RUNS: [string, QueueItem, string][] = [
  ["a plan", KINDS.plan, "Approve"],
  // Nothing answers its review here: it could not be read, and the row says so.
  ["a change on hold", KINDS.ship, "Ship"],
  ["a crew's approval", KINDS["blocked approval"], "Open"],
  ["a crew's secret", KINDS["blocked secret"], "Open"],
  ["a crew's password", KINDS["blocked sudo"], "Open"],
  ["a crew's plan", KINDS["blocked plan"], "Open"],
  ["a problem to retry", KINDS.health, "Retry"],
];
/** The closed row's buttons, in the order they are read. */
const buttonsOf = (item: QueueItem) => [
  ...U.row(item.key).querySelectorAll<HTMLButtonElement>("button"),
];
const filled = (button: Element) => button.classList.contains("bg-(--foreground)");

describe("every closed row ends in a labelled button, then Dismiss", () => {
  /** The row, its own button and Dismiss, in that order, and no chevron. Of the three it alone is white. */
  async function closedRow(item: QueueItem, label: string) {
    const view = await render([item, TWIN]);
    await waitFor(() => expect(buttonsOf(item)[1]!.textContent).toBe(label));
    const [toggle, button, cross, ...rest] = buttonsOf(item);
    expect(rest).toEqual([]);
    expect([U.expanded(toggle!), U.expanded(button!)]).toEqual(["false", null]);
    expect(cross).toBe(U.dismissBtn(item.key));
    expect(U.row(item.key).querySelector('[data-icon^="Chevron"]')).toBeNull();
    expect(button!.disabled).toBe(false);
    expect([toggle, button, cross].map((each) => filled(each!))).toEqual([false, true, false]);
    return { view, button: button! };
  }

  test.each(LABELS)("%s, which it opens", async (_, item, label) => {
    const { view, button } = await closedRow(item, label);
    const name = item.task ?? U.row(item.key).querySelector("[data-captain-title]")!.textContent;
    expect(button.getAttribute("aria-label")).toBe(`${label} ${name}`);
    U.mouse(button);
    expect(U.openKey()).toBe(item.key);
    const title = U.row(item.key).querySelector("[data-captain-toggle]")!;
    expect(U.expanded(title)).toBe("true");
    U.focused(title);
    await U.settle();
    onlyDismissed(view);
    expect(view.inputsOf("dismiss")).toEqual([]);
    expect(view.slot.inspection.navigateCalls).toEqual([]);
  });

  test.each(RUNS)("%s, which acts from the row", async (_, item, label) => {
    const { button } = await closedRow(item, label);
    const title = U.row(item.key).querySelector("[data-captain-title]")!.textContent!;
    expect(button.getAttribute("aria-label")).toContain(item.kind === "ask" ? item.task : title);
    expect(button.hasAttribute("data-captain-opens")).toBe(false);
  });

  test("a problem in a thread, whose Open goes to that thread", async () => {
    const problem: QueueItem = {
      ...KINDS.health,
      action: { kind: "open-thread", threadId: "thr_stuck" },
    };
    const { view, button } = await closedRow(problem, "Open");
    expect(button.getAttribute("aria-label")).toBe(`Open thread: ${problem.title}`);
    fireEvent.click(button);
    U.toThread(view.slot, "thr_stuck", { split: true });
    expect(U.openKey()).toBeNull();
    onlyDismissed(view);
    expect(view.inputsOf("dismiss")).toEqual([]);
  });

  test("a change: no button while its review loads, then Ship", async () => {
    const reply = A.deferred<unknown>();
    const view = await render([KINDS.ship, TWIN], { rpc: { shipReview: () => reply.promise } });
    const button = () => buttonsOf(KINDS.ship)[1]!;
    // The title and Dismiss alone, with the button's lane between them.
    expect(buttonsOf(KINDS.ship)).toHaveLength(2);
    await act(async () => reply.resolve(await passed["shipReview"]!()));
    await waitFor(() => expect(button().textContent).toBe("Ship"));
    expect([...view.card.querySelectorAll("li button")].filter(filled)).toEqual([
      button(),
      buttonsOf(TWIN)[1]!,
    ]);
  });

  const link = { url: "https://example.com/spec", label: "Read the spec", bbBrowser: false };
  test.each<[string, QueueItem, string]>([
    ["a question", KINDS.decision, "Redis"],
    ["an improvement", KINDS.improve, "Redis"],
    ["a plan", KINDS.plan, "Approve"],
    ["a change", KINDS.ship, "Ship"],
    ["a question with a link", { ...(decision as AskItem), link }, "Redis"],
    ["a plan with a link", { ...(KINDS.plan as AskItem), link }, "Approve"],
    ["a change with a link", { ...(KINDS.ship as AskItem), link }, "Ship"],
    ["a sign-in, whose link is the step to take", KINDS.access, "Sign in to Linear"],
    [
      "an improvement with only a link",
      { ...(KINDS.improve as AskItem), options: [], link },
      "Read the spec",
    ],
    ["a crew's secret", KINDS["blocked secret"], "Go to secret form"],
    ["a crew's plan", KINDS["blocked plan"], "Review in thread"],
  ])("opened, %s has one white button: %s", async (_, item, label) => {
    const view = await render([item], { rpc: passed });
    if (U.openKey() !== item.key) {
      await waitFor(() => expect(buttonsOf(item)).toHaveLength(3));
      openItem(item.key);
    }
    await waitFor(() => {
      const white = [...view.card.querySelectorAll("button")].filter(filled);
      expect(white.map((each) => each.textContent!.startsWith(label))).toEqual([true]);
    });
  });
});

describe("a Dismiss nobody meant", () => {
  test.each([
    ["Needs you", [decision, TWIN]],
    ["Updates", [KINDS["update: an answer"], KINDS["update: a result"]]],
  ])("Enter on a row just reached in %s does nothing on its Dismiss", async (list, items) => {
    const view = await render(items);
    if (list === "Updates") U.pickTab(view.slot, /^Updates/u);
    const { key } = items[0]!;
    const button = U.dismissBtn(key);
    // Reached by keyboard, so it is no hidden or skipped control.
    expect([button.tabIndex, button.disabled]).toEqual([0, false]);
    // Not prevented, the browser turns either key into a click.
    expect(U.key(button, "Enter")).toBe(false);
    expect(U.key(button, " ")).toBe(true);
    const toggle = U.row(key).querySelector("button")!;
    expect(U.expanded(toggle)).toBe("false");
    expect(U.key(toggle, "Enter")).toBe(true);
    expect(view.inputsOf("dismiss")).toEqual([]);
  });

  test.each(["decision", "blocked approval", "blocker"] as const)(
    "the second click of a double click never takes the next item: %s",
    async (kind) => {
      const next = KINDS[kind];
      const view = await render([LOGS, next, TWIN]);
      await U.settle(SETTLED);
      const [first] = rows();
      const [second] = rows().slice(1);
      U.mouse(U.dismissBtn(first!));
      await waitFor(() => expect(rows()).toHaveLength(2));
      U.mouse(U.dismissBtn(second!), 2);
      // A press the browser does not count as a double click lands on a row that just moved up.
      U.mouse(U.dismissBtn(second!));
      // Long after, a second click is still one the row under it did not ask for.
      await U.settle(SETTLED);
      U.mouse(U.dismissBtn(second!), 2);
      expect(rows()).toHaveLength(2);
      expect(view.inputsOf("dismiss")).toHaveLength(1);
      U.mouse(U.dismissBtn(second!));
      await waitFor(() => expect(rows()).toHaveLength(1));
    },
  );

  test("a double click that opens a row does not go on to dismiss it", async () => {
    const view = await render([decision, TWIN]);
    U.mouse(U.row(TWIN.key).querySelector<HTMLElement>("[data-captain-toggle]")!);
    U.mouse(U.dismissBtn(TWIN.key), 2);
    expect(U.openKey()).toBe(TWIN.key);
    expect(view.inputsOf("dismiss")).toEqual([]);
  });

  test("a double click on a related blocker's Dismiss leaves the blocker after it", async () => {
    const related = ["n7", "n8"].map((id) =>
      A.makeNote({ id, noteKind: "blocker", text: `Blocker ${id}`, task: decision.task }),
    );
    const view = await render([decision, ...related]);
    await waitFor(() => expect(U.openKey()).toBe(decision.key));
    const details = U.row(decision.key).querySelector("details")!;
    details.open = true;
    fireEvent(details, new Event("toggle"));
    const buttons = () => within(details).findAllByRole("button", { name: /^Dismiss/u });
    U.mouse((await buttons())[0]!);
    await waitFor(async () => expect(await buttons()).toHaveLength(1));
    U.mouse((await buttons())[0]!, 2);
    await U.settle();
    expect(view.inputsOf("dismiss")).toHaveLength(1);
  });

  test("a question that takes the place of another, its key only longer, takes no click", async () => {
    const [one, ten] = ["a1", "a10"].map((id) => ask({ id, key: `ask:${id}`, text: id, task: id }));
    const view = await render([one!]);
    await waitFor(() => expect(U.openKey()).toBe(one!.key));
    view.server.splice(0, 1, ten!);
    await act(() => view.slot.experimental_invalidateRpc(null));
    await waitFor(() => expect(U.openKey()).toBe(ten!.key));
    U.mouse(U.dismissBtn(ten!.key));
    await U.settle();
    expect(view.inputsOf("dismiss")).toEqual([]);
  });

  test("a list that comes forward on its own takes no click meant for the one it replaced", async () => {
    const view = await render([KINDS["update: an answer"]], { rpc: passed });
    U.dismissBtn("note:n5");
    view.server.push(decision, TWIN);
    await act(() => view.slot.experimental_invalidateRpc(null));
    await waitFor(() => expect(rows()).toEqual([decision.key, TWIN.key]));
    U.mouse(U.dismissBtn(decision.key));
    await U.settle();
    expect(view.inputsOf("dismiss")).toEqual([]);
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
    fireEvent.click(ship);
    await waitFor(() => noDismiss("ask:a5"));
    openItem(stepsDone.key);
    U.clickBtn(U.row(stepsDone.key), "Finish");
    await waitFor(() => noDismiss(stepsDone.key));
    expect(view.inputsOf("finishSteps")).toEqual([{ askId: "a7" }]);
    expect(view.inputsOf("dismiss")).toEqual([]);
  });
});

/** Every click here is one the user meant, so each counts at once. */
describe("a click right after another", () => {
  test("Dismiss, after opening or closing a row", async () => {
    const view = await render([decision, LOGS, TWIN]);
    const toggle = (key: string) =>
      U.mouse(U.row(key).querySelector<HTMLElement>("[data-captain-toggle]")!);
    toggle(LOGS.key);
    U.mouse(U.dismissBtn(LOGS.key));
    await sent(view, [{ captainId: CAPTAIN, key: LOGS.key }]);
    await U.settle(SETTLED);
    toggle(TWIN.key);
    toggle(TWIN.key);
    expect(U.openKey()).toBeNull();
    U.mouse(U.dismissBtn(decision.key));
    await waitFor(() => expect(rows()).toEqual([TWIN.key]));
  });

  test("Dismiss, after choosing a list", async () => {
    const view = await render([decision, TWIN, KINDS["update: an answer"]]);
    U.pickTab(view.slot, /^Updates/u);
    expect(rows()).toEqual(["note:n5"]);
    U.pickTab(view.slot, /^Needs you/u);
    U.mouse(U.dismissBtn(decision.key));
    await sent(view, [A1]);
  });

  test("Ship and Open, after opening another row", async () => {
    const crew = KINDS["blocked approval"];
    const change = { ...KINDS.ship, id: "a5", key: "ask:a5", task: "PLUG-8" } as QueueItem;
    const view = await render([decision, change, crew], { rpc: passed });
    const ship = await U.findBtn(U.row(change.key), /^Ship/u);
    await U.settle(SETTLED);
    U.mouse(U.row(decision.key).querySelector<HTMLElement>("[data-captain-toggle]")!);
    expect(U.openKey()).toBe(decision.key);
    U.mouse(U.btn(U.row(crew.key), /^Open/u));
    expect(view.slot.inspection.navigateCalls).toHaveLength(1);
    U.mouse(ship);
    await waitFor(() => expect(view.inputsOf("shipReady")).toHaveLength(1));
  });

  test("five updates, one after another, even as double clicks", async () => {
    const updates = [1, 2, 3, 4, 5].map((n) => note(`n${n}`, "result", `Result ${n}`));
    const view = await render(updates);
    for (const n of [1, 2, 1, 2, 3]) U.mouse(U.dismissBtn(rows()[0]!), n);
    await waitFor(() => expect(view.inputsOf("dismiss")).toHaveLength(5));
    await waitFor(() => expect(rows()).toEqual([]));
  });

  test("any key press, on rows that just moved", async () => {
    const view = await render([decision, LOGS, TWIN]);
    U.dismiss(rows()[0]!);
    U.dismiss(rows()[0]!);
    U.dismiss(rows()[0]!);
    await waitFor(() => expect(view.inputsOf("dismiss")).toHaveLength(3));
  });
});

test("focus passes over an item whose answer is being sent", async () => {
  const view = await render([decision, LOGS, TWIN], {
    rpc: { resolveAsk: () => new Promise<never>(() => {}) },
  });
  openItem(LOGS.key);
  U.clickBtn(U.row(LOGS.key), /^Redis/u);
  await waitFor(() => U.hasText(U.row(LOGS.key), "Sending…"));
  U.dismiss(decision.key);
  await sent(view, [A1]);
  U.focused(U.row(TWIN.key).querySelector("[data-captain-toggle]"));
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
