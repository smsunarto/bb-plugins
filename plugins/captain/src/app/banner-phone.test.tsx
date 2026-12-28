// @vitest-environment jsdom
/** The banner on a phone: one line until a list is tapped, and what may and may not open it. */
import { act, cleanup, fireEvent, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import type { NoteItem, QueueItem } from "../contract/queue.ts";
import type { CaptainTaskItem } from "../contract/rpc.ts";
import * as A from "../../test/app-fixtures.ts";

const U = A.ui;
const { CAPTAIN, EMPTY_TASKS, deferred } = A;
const { banner } = await A.loadCaptainSlots();

/** The window, which decides what is a phone, and the pointer and motion, which do not. */
const screen = { width: 390, coarse: true, still: false };
let media: ReturnType<typeof A.mockMatchMedia>;
beforeEach(() => {
  Object.assign(screen, { width: 390, coarse: true, still: false });
  media = A.mockMatchMedia((query) => {
    const max = /max-width: (\d+)px/u.exec(query);
    if (max) return screen.width <= Number(max[1]);
    if (query.includes("reduced-motion")) return screen.still;
    return query.includes("coarse") && screen.coarse;
  });
});
afterEach(() => (A.cleanupBannerTest(), media.restore(), vi.restoreAllMocks()));

const question = (n: number) =>
  A.makeAsk({ id: `a${n}`, text: `Question ${n}`, task: `BBP-${n}`, since: 1_000 + n });
const ship = (n: number) =>
  A.makeShipAsk(A.makeShipSummary(), { id: `a${n}`, key: `ask:a${n}`, task: `BBP-${n}`, since: n });
const reviewOf = (summary = A.makeShipSummary()) => ({
  summary,
  unavailableReason: null,
  liveHead: "matched",
});
/** Holds the banner's clock still, and moves it on by hand. */
function stopClock() {
  let now = performance.now();
  vi.spyOn(performance, "now").mockImplementation(() => now);
  return (ms: number) => void (now += ms);
}
const offline = () => {
  throw new Error("offline");
};
const note = A.makeNote({ text: "An answer", detail: "All of it." });
const task = A.makeTaskItem({ key: "BBP-9", title: "Under way" });

type Server = { asks: QueueItem[]; notes: NoteItem[]; tasks: CaptainTaskItem[] };
const EMPTY: Server = { asks: [], notes: [], tasks: [] };
/** The banner over what the server holds, which a test may change. */
function render(holds: Partial<Server>, rpc: Record<string, (...args: never[]) => unknown> = {}) {
  const server: Server = { ...EMPTY, ...holds };
  const view = A.renderCaptainBanner(banner, {
    asks: () => server.asks,
    notes: () => server.notes,
    tasks: () => server.tasks,
    captains: [CAPTAIN, "thr_other"],
    rpc,
  });
  const to = (next: Partial<Server>) => {
    Object.assign(server, next);
    return act(() => view.slot.experimental_invalidateRpc(null));
  };
  return { ...view, server, to };
}
type View = ReturnType<typeof render>;

const line = () => document.querySelector<HTMLElement>("[data-captain-line]");
/** The line in words: each list's name and count, and the question beside the first. */
const says = () => U.lines().map((each) => each.textContent);
const items = () => document.querySelectorAll("[data-captain-body] li").length;
const next = () => document.querySelector("[data-captain-next]");
/** One line and nothing under it. */
const isClosed = () => {
  expect(line()).not.toBeNull();
  expect(U.openList()).toBeNull();
  expect(items()).toBe(0);
};
const loaded = (list: string) =>
  waitFor(() => expect(says().some((each) => each!.startsWith(list))).toBe(true));
const goTo = ({ slot }: View, threadId: string) =>
  slot.setComposerScope({ kind: "thread", threadId, projectId: "proj_home", environmentId: null });

describe("closed", () => {
  test.each<[string, Partial<Server>, string[]]>([
    ["tasks", { tasks: [task] }, ["Running1"]],
    ["an update", { notes: [note] }, ["Updates1"]],
    ["one question", { asks: [question(1)] }, ["Needs you1Question 1"]],
    [
      "all three",
      { asks: [question(1), question(2)], notes: [note], tasks: [task] },
      ["Needs you2Question 1", "Running1", "Updates1"],
    ],
  ])("with %s it is one line of names and counts", async (_, holds, words) => {
    const { of } = render(holds);
    await waitFor(() => expect(says()).toEqual(words));
    isClosed();
    // No list is open, so nothing was read or opened for the user.
    expect(of("seeNote")).toEqual([]);
    expect(window.sessionStorage.length).toBe(0);
  });

  test("the question's title is one line that names itself whole, and leaves while its list is open", async () => {
    render({ asks: [question(1)], tasks: [task] });
    await loaded("Needs you");
    U.tokens(next()!, "truncate");
    expect(U.attr(next(), "title")).toBe("Question 1");
    U.tapList("Running");
    expect(next()).not.toBeNull();
    U.tapList("Needs you");
    expect(next()).toBeNull();
  });

  test("the whole line is its buttons, each 44 px high, with no mark that says so", async () => {
    render({ asks: [question(1)], notes: [note], tasks: [task] });
    await loaded("Needs you");
    U.tokens(line()!, "h-11");
    for (const each of U.lines()) U.tokens(each, "h-11 touch-manipulation select-none");
    U.tokens(U.lines()[0]!, "flex-1");
    for (const each of U.lines()) expect(each.querySelector("svg, [data-icon]")).toBeNull();
    cleanup();
    render({ tasks: [task], notes: [note] });
    await loaded("Running");
    // Without a question the last name takes what is left.
    U.tokens(U.lines().at(-1)!, "flex-1");
  });

  test("a question that arrives changes the line and opens nothing", async () => {
    const { to } = render({ tasks: [task] });
    await loaded("Running");
    await to({ asks: [question(1)] });
    await waitFor(() => expect(says()).toEqual(["Needs you1Question 1", "Running1"]));
    isClosed();
    expect(document.querySelectorAll("[data-captain-line]")).toHaveLength(1);
  });

  test("changes that are ready cannot be shipped from the line, only from their open list", async () => {
    const ready = [1, 2].map((n) =>
      A.makeShipAsk(A.makeShipSummary(), { id: `a${n}`, key: `ask:a${n}`, task: `BBP-${n}` }),
    );
    render(
      { asks: ready },
      {
        shipReview: () => ({
          summary: A.makeShipSummary(),
          unavailableReason: null,
          liveHead: "matched",
        }),
      },
    );
    await loaded("Needs you");
    await act(() => U.settle(50));
    U.noBtns(document.body, /^Ship/u);
    U.tapList("Needs you");
    await waitFor(() => U.btn(document.body, /^Ship 2/u));
    U.tapList("Needs you");
    U.noBtns(document.body, /^Ship 2/u);
    await waitFor(isClosed);
    U.noBtns(document.body, /^Ship/u);
  });

  test("a lone change is not checked until its list is open, nor once it is closed again", async () => {
    const pending = A.makeShipSummary({ checks: A.makeShipChecks({ status: "pending" }) });
    const { of } = render({ asks: [ship(1)] }, { shipReview: () => reviewOf(pending) });
    await loaded("Needs you");
    vi.useFakeTimers();
    try {
      const reads = () => of("shipReview").length;
      await U.tick(130_000);
      expect(reads()).toBe(0);
      U.tapList("Needs you");
      await U.tick(1_000);
      const first = reads();
      expect(first).toBeGreaterThan(0);
      await U.tick(61_000);
      expect(reads()).toBeGreaterThan(first);
      U.tapList("Needs you");
      await U.tick(1_000);
      const last = reads();
      await U.tick(180_000);
      expect(reads()).toBe(last);
    } finally {
      vi.useRealTimers();
    }
  });

  test("an answer that fails once its list is closed says so under the line", async () => {
    const reply = deferred<never>();
    const { of } = render({ asks: [question(1)] }, { resolveAsk: () => reply.promise });
    await loaded("Needs you");
    U.tapList("Needs you");
    U.clickBtn(document.body, /^Redis/u);
    await waitFor(() => expect(of("resolveAsk")).toHaveLength(1));
    U.tapList("Needs you");
    await waitFor(isClosed);
    await act(async () => (reply.reject(new Error("no connection")), await U.settle(20)));
    await waitFor(() =>
      U.hasText(document.querySelector('[role="alert"]') ?? document.body, "no connection"),
    );
    isClosed();
  });

  test("a read that failed still says so under the line, with Retry", async () => {
    render(
      { tasks: [task] },
      {
        notes: offline,
      },
    );
    await loaded("Running");
    isClosed();
    U.hasText(document.querySelector("[data-captain-read-problem]")!, "Couldn’t load updates");
    U.btn(document.body, "Retry");
  });
});

describe("a tap", () => {
  test("opens a list, switches to another, and on the open one closes it", async () => {
    render({ asks: [question(1), question(2)], notes: [note], tasks: [task] });
    await loaded("Needs you");
    const states = () => U.lines().map(U.expanded);
    const body = document.getElementById(U.attr(U.lines()[0], "aria-controls")!)!;
    expect(states()).toEqual(["false", "false", "false"]);
    expect(body.hasAttribute("inert")).toBe(true);

    U.tapList("Running");
    expect(states()).toEqual(["false", "true", "false"]);
    expect(body.hasAttribute("inert")).toBe(false);
    expect(U.attr(body, "aria-label")).toBe("Running");
    U.hasText(body, "Under way");

    U.tapList("Needs you");
    expect(states()).toEqual(["true", "false", "false"]);
    U.hasText(body, "Question 1", "Question 2");
    U.noText(body, "Under way");

    U.tapList("Needs you");
    expect(states()).toEqual(["false", "false", "false"]);
    expect(body.hasAttribute("inert")).toBe(true);
    await waitFor(isClosed);
  });

  test("a lone question opens with its list, as on a wider screen", async () => {
    render({ asks: [question(1)] });
    await loaded("Needs you");
    expect(U.openKey()).toBeNull();
    U.tapList("Needs you");
    expect(U.openKey()).toBe("ask:a1");
    U.btn(document.body, /^Redis/u);
  });

  test("the rows stay while the list slides shut, and a tap meanwhile opens it again", async () => {
    render({ tasks: [task] });
    await loaded("Running");
    vi.useFakeTimers();
    try {
      U.tapList("Running");
      U.tapList("Running");
      expect(U.openList()).toBeNull();
      expect(items()).toBe(1);
      await U.tick(100);
      U.tapList("Running");
      await U.tick(1_000);
      expect(U.openList()).toBe("Running1");
      expect(items()).toBe(1);
      U.tapList("Running");
      await U.tick(250);
      isClosed();
    } finally {
      vi.useRealTimers();
    }
  });

  test("with reduced motion the list closes at once", async () => {
    screen.still = true;
    render({ tasks: [task] });
    await loaded("Running");
    U.tapList("Running");
    U.tokens(
      document.getElementById(U.attr(U.lines()[0], "aria-controls")!)!,
      "motion-reduce:transition-none",
    );
    U.tapList("Running");
    isClosed();
  });

  test("a tap that closes a list does not swallow the one that opens it again", async () => {
    render({ asks: [question(1), question(2)] });
    await loaded("Needs you");
    const tap = (at: number) => U.mouse(U.lines()[0]!, 1, { x: 40, at });
    tap(1_000);
    expect(U.openList()).toMatch(/^Needs you/u);
    // The second tap on a line that opens is the one that is dropped.
    tap(1_150);
    expect(U.openList()).toMatch(/^Needs you/u);
    tap(2_000);
    expect(U.openList()).toBeNull();
    tap(2_150);
    expect(U.openList()).toMatch(/^Needs you/u);
  });

  test.each(["while it slides shut", "once it has"])(
    "opened again %s, a row's Ship counts at once, and Ship 2 once it is no surprise",
    async (when) => {
      const pass = stopClock();
      const { of, slot } = render(
        { asks: [ship(1), ship(2)] },
        { shipReview: () => reviewOf(), shipReady: () => new Promise(() => {}) },
      );
      await loaded("Needs you");
      U.tapList("Needs you");
      await waitFor(() => U.btn(slot, /^Ship 2/u));
      pass(600);
      U.tapList("Needs you");
      if (when === "once it has") await waitFor(isClosed);
      pass(200);
      U.tapList("Needs you");
      await waitFor(() => expect(U.btn(slot, "Ship BBP-1").disabled).toBe(false));
      pass(100);
      U.mouse(U.btn(slot, /^Ship 2/u));
      expect(of("shipReady")).toEqual([]);
      U.mouse(U.btn(slot, "Ship BBP-1"));
      await waitFor(() => expect(of("shipReady")).toHaveLength(1));
    },
  );

  test("Ship 2 that comes up under a finger takes a tap only half a second on", async () => {
    const pass = stopClock();
    const second = deferred<ReturnType<typeof reviewOf>>();
    const { of, slot } = render(
      { asks: [ship(1), ship(2)] },
      {
        shipReview: ({ askId }: { askId: string }) =>
          askId === "a1" ? reviewOf() : second.promise,
      },
    );
    await loaded("Needs you");
    U.tapList("Needs you");
    await waitFor(() => expect(U.btn(slot, "Ship BBP-1").disabled).toBe(false));
    pass(5_000);
    U.noBtns(slot, /^Ship 2/u);
    second.resolve(reviewOf());
    const both = await U.findBtn(slot, /^Ship 2/u);
    pass(400);
    U.mouse(both);
    await U.settle();
    expect(of("shipReady")).toEqual([]);
    pass(200);
    U.mouse(both);
    await waitFor(() => expect(of("shipReady")).toHaveLength(1));
  });

  test("the second of two taps at one place falls on no row", async () => {
    render({ asks: [question(1), question(2)] });
    await loaded("Needs you");
    U.mouse(U.lines()[0]!, 1, { x: 40, at: 1_000 });
    U.mouse(U.row("ask:a1").querySelector("button")!, 1, { x: 40, at: 1_300 });
    expect(U.openKey()).toBeNull();
    U.mouse(U.row("ask:a1").querySelector("button")!, 1, { x: 40, at: 1_900 });
    expect(U.openKey()).toBe("ask:a1");
  });
});

describe("the choice", () => {
  test("holds through a visit to another thread, for that Captain alone", async () => {
    const view = render({ asks: [question(1), question(2)], tasks: [task] });
    await loaded("Running");
    U.tapList("Running");
    await goTo(view, "thr_other");
    await loaded("Running");
    isClosed();
    await goTo(view, "thr_plain");
    expect(line()).toBeNull();
    await goTo(view, CAPTAIN);
    await waitFor(() => expect(U.openList()).toBe("Running1"));
    // And a list closed stays closed.
    U.tapList("Running");
    await goTo(view, "thr_other");
    await goTo(view, CAPTAIN);
    await loaded("Running");
    isClosed();
  });

  test("holds while rows come and go, and a question that arrives does not take its place", async () => {
    const { to } = render({ tasks: [task, A.makeTaskItem({ key: "BBP-10" })] });
    await loaded("Running");
    U.tapList("Running");
    await to({ tasks: [task], asks: [question(1)] });
    await waitFor(() => expect(says()).toEqual(["Needs you1Question 1", "Running1"]));
    expect(U.openList()).toBe("Running1");
    expect(U.openKey()).toBeNull();
  });

  test("ends with the list's last item, and what comes next stays closed", async () => {
    const { to, of } = render({ asks: [question(1)], notes: [note], tasks: [task] });
    await loaded("Needs you");
    U.tapList("Needs you");
    U.clickBtn(document.body, /^Redis/u);
    await waitFor(() => expect(of("resolveAsk")).toHaveLength(1));
    // Answered, its row keeps its place: the list closes when the question leaves it.
    await waitFor(() => U.hasText(U.row("ask:a1"), /Sending|Sent/u));
    expect(U.openList()).toMatch(/^Needs you/u);
    await to({ asks: [] });
    await waitFor(() => expect(says()).toEqual(["Running1", "Updates1"]));
    await waitFor(isClosed);
    await to({ asks: [question(2)] });
    await loaded("Needs you");
    isClosed();
  });

  test("ends with the last question while another list's read keeps failing", async () => {
    const { to } = render(
      { asks: [question(1)], notes: [note] },
      {
        activeTasks: offline,
      },
    );
    await loaded("Needs you");
    U.tapList("Needs you");
    await to({ asks: [] });
    await waitFor(() => expect(says()).toEqual(["Updates1"]));
    await waitFor(isClosed);
    await to({ asks: [question(2)] });
    await loaded("Needs you");
    isClosed();
  });

  test.each<[string, Partial<Server>, Partial<Server>, Record<string, () => unknown>]>([
    ["Updates", { notes: [note] }, { notes: [] }, { asks: offline }],
    ["Running", { tasks: [task] }, { tasks: [] }, { notes: offline }],
  ])(
    "%s ends with its last item while another list’s read keeps failing",
    async (name, has, none, rpc) => {
      const { to } = render(has, rpc);
      await loaded(name);
      U.tapList(name);
      await to(none);
      await waitFor(() => expect(says()).toEqual([]));
      await to(has);
      await loaded(name);
      isClosed();
    },
  );

  test("Running ends with its last task though the crew could not be read", async () => {
    let tasks = [task];
    const { to } = render(
      {},
      {
        activeTasks: () => ({ ...EMPTY_TASKS, tasks, total: tasks.length, crewError: "offline" }),
      },
    );
    await loaded("Running");
    U.tapList("Running");
    tasks = [];
    await to({});
    await waitFor(() => expect(says()).toEqual([]));
    tasks = [task];
    await to({});
    await loaded("Running");
    isClosed();
  });

  test("outlasts a read that fails, which says nothing about its list", async () => {
    let down = false;
    const view = render(
      { asks: [question(1)] },
      {
        activeTasks: () => {
          if (down) throw new Error("offline");
          return { ...EMPTY_TASKS, tasks: [task], total: 1 };
        },
      },
    );
    await loaded("Running");
    U.tapList("Running");
    down = true;
    cleanup();
    const again = render(
      { asks: [question(1)] },
      {
        activeTasks: () => {
          if (down) throw new Error("offline");
          return { ...EMPTY_TASKS, tasks: [task], total: 1 };
        },
      },
    );
    await U.findBtn(document.body, "Retry");
    expect(U.openList()).toBeNull();
    down = false;
    await again.to({});
    await waitFor(() => expect(U.openList()).toBe("Running1"));
    expect(view).toBeDefined();
  });

  test("is not kept for bb opened again, even with a row left open", async () => {
    window.sessionStorage.setItem(`captain.banner.selected.${CAPTAIN}`, "ask:a1");
    render({ asks: [question(1), question(2)], notes: [note] });
    await loaded("Needs you");
    isClosed();
    // The row is still the one that was open, once its list is.
    U.tapList("Needs you");
    expect(U.openKey()).toBe("ask:a1");
  });
});

describe("while it loads", () => {
  test("nothing shows until there is something to say, and then it is the closed line, never rows", async () => {
    const reads = {
      asks: deferred<{ items: QueueItem[] }>(),
      crew: deferred<{ items: unknown[] }>(),
      notes: deferred<{ items: NoteItem[] }>(),
      activeTasks: deferred<typeof EMPTY_TASKS>(),
    };
    /** What the banner showed at any change of the page. */
    const seen = new Set<string>();
    const watch = new MutationObserver(() => {
      if (items() > 0) seen.add("rows");
      if (line()) seen.add("line");
      if (document.body.textContent !== "" && !line()) seen.add("something else");
    });
    watch.observe(document.body, { childList: true, subtree: true });
    const { of } = render(
      {},
      Object.fromEntries(Object.entries(reads).map(([n, d]) => [n, () => d.promise])),
    );
    await waitFor(() => expect(of("activeTasks")).toHaveLength(1));
    const settle = (run: () => void) => act(async () => (run(), await U.settle(20)));
    await settle(() => reads.asks.resolve({ items: [] }));
    await settle(() => reads.crew.resolve({ items: [] }));
    await settle(() => reads.notes.resolve({ items: [] }));
    expect([...seen]).toEqual([]);
    await settle(() => reads.activeTasks.resolve({ ...EMPTY_TASKS, tasks: [task], total: 1 }));
    await loaded("Running");
    isClosed();
    watch.disconnect();
    expect([...seen]).toEqual(["line"]);
  });

  test("a question shows on the line before the tasks are read", async () => {
    render({ asks: [question(1)] }, { activeTasks: () => new Promise(() => {}) });
    await loaded("Needs you");
    isClosed();
  });
});

describe("wider than a phone", () => {
  test.each([
    ["a tablet, by touch", 768, true],
    ["a narrow pane in a wide window, by mouse", 1440, false],
  ])("%s, the first list with anything in it is open", async (_, width, coarse) => {
    Object.assign(screen, { width, coarse });
    const { slot, to } = render({ tasks: [task] });
    slot.container.style.width = "340px";
    const shows = (name: string) =>
      waitFor(() =>
        expect(U.attr(slot.getByRole("tab", { selected: true }), "id")).toBe(
          slot.getByRole("tab", { name: new RegExp(`^${name}`, "u") }).id,
        ),
      );
    await slot.findByRole("tab", { name: /^Running/u });
    await shows("Running");
    expect(items()).toBe(1);
    await to({ asks: [question(1)] });
    await waitFor(() => expect(U.openKey()).toBe("ask:a1"));
    await shows("Needs you");
    expect(line()).toBeNull();
  });

  test.each([
    ["on a wide screen", 1440, false],
    ["on a phone with reduced motion", 390, true],
  ])("%s no timer waits for a slide", async (_, width, still) => {
    Object.assign(screen, { width, still });
    const timers = vi.spyOn(globalThis, "setTimeout");
    const { to, slot } = render({ tasks: [task], notes: [note] });
    if (width < 768) {
      await loaded("Running");
      U.tapList("Running");
      U.tapList("Running");
    } else await slot.findByRole("tab", { name: /^Running/u });
    await to({ tasks: [], notes: [] });
    expect(timers.mock.calls.filter(([, ms]) => ms === 200)).toEqual([]);
  });

  test("turning a phone on its side shows the lists, and back it is as it was", async () => {
    const { slot } = render({ asks: [question(1), question(2)] });
    await loaded("Needs you");
    U.tapList("Needs you");
    U.toggleRow("ask:a1");
    await U.clickFound(slot, "Other…");
    U.change(slot.getByRole("textbox"), "Half a thought");
    screen.width = 844;
    media.fire();
    await slot.findByRole("tab", { name: /^Needs you/u });
    // The words are kept with the question, as they are across threads.
    expect(U.openKey()).toBe("ask:a1");
    expect((slot.getByRole("textbox") as HTMLTextAreaElement).value).toBe("Half a thought");
    screen.width = 390;
    media.fire();
    await waitFor(() => expect(U.openList()).toMatch(/^Needs you/u));
  });
});

test("the thread of a push opens on its question by name, and one tap shows it open", async () => {
  // A push names a thread and no question, so it is a visit like any other: see the README.
  const view = render({ asks: [question(1)], tasks: [task] });
  await goTo(view, "thr_plain");
  await goTo(view, CAPTAIN);
  await waitFor(() => expect(says()[0]).toBe("Needs you1Question 1"));
  isClosed();
  fireEvent.click(next()!);
  expect(U.openKey()).toBe("ask:a1");
});
