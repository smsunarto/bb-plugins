// @vitest-environment jsdom
/** The banner on a phone: two rows of a list until the user asks for all, and what holds that. */
import { act, cleanup, fireEvent, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import type { NoteItem, QueueItem } from "../contract/queue.ts";
import type { CaptainTaskItem } from "../contract/rpc.ts";
import { phoneChose, phoneExpanded } from "./banner-list.tsx";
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
const note = A.makeNote({ text: "An answer", detail: "All of it." });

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

/** The rows on show, by title, and an open one by its key. */
const rows = () =>
  [...document.querySelectorAll<HTMLElement>("[data-captain-rows] > li:not([hidden])")].map(
    (row) =>
      row.dataset["open"] === ""
        ? `open ${row.dataset["captainItem"]}`
        : row.querySelector("[data-captain-title]")!.textContent,
  );
const shows = (...titles: string[]) => waitFor(() => expect(rows()).toEqual(titles));
const list = () => U.selectedTab();
const fold = () => U.fold()!;
const tapFold = () => fireEvent.click(fold());
const questions = (...ns: number[]) => ns.map((n) => `Question ${n}`);
const asks = (...ns: number[]) => ns.map(question);
const running = (count: number) =>
  Array.from({ length: count }, (_, n) =>
    A.makeTaskItem({ key: `RUN-${n + 1}`, title: `Under way ${n + 1}` }),
  );
const under = (...ns: number[]) => ns.map((n) => `Under way ${n}`);
const goTo = ({ slot }: View, threadId: string) =>
  slot.setComposerScope({ kind: "thread", threadId, projectId: "proj_home", environmentId: null });
/** bb opened again: the page's memory is gone, and what the browser stores is not. */
const reload = () => (cleanup(), phoneExpanded.clear(), phoneChose.clear());

describe("by itself", () => {
  test.each<[string, Partial<Server>, string, string[]]>([
    ["eight tasks", { tasks: running(8) }, "Running8", under(1, 2)],
    ["one task", { tasks: running(1) }, "Running1", under(1)],
    ["an update", { notes: [note] }, "Updates1", ["An answer"]],
    ["one question", { asks: asks(1) }, "Needs you1", questions(1)],
    [
      "all three",
      { asks: asks(1, 2, 3), notes: [note], tasks: running(3) },
      "Needs you3",
      questions(1, 2),
    ],
  ])("with %s it shows the first list's first rows", async (_, holds, name, titles) => {
    const { of } = render(holds);
    await shows(...titles);
    expect(list()).toBe(name);
    // Nothing was read or opened for the user.
    expect(of("seeNote")).toEqual([]);
    expect(window.sessionStorage.length).toBe(0);
  });

  test("a lone question is a row with its button, and a tap opens it", async () => {
    const { slot } = render({ asks: asks(1) });
    await shows("Question 1");
    U.btn(slot, "Answer BBP-1");
    U.noBtns(slot, /^Redis/u);
    U.toggleRow("ask:a1");
    await shows("open ask:a1");
    U.btn(slot, /^Redis/u);
    U.toggleRow("ask:a1");
    await shows("Question 1");
  });

  test("changes in rows it leaves out count as ready", async () => {
    const { slot, of } = render(
      { asks: [ship(1), ship(2), ship(3)] },
      { shipReview: () => reviewOf(), shipReady: () => new Promise(() => {}) },
    );
    await waitFor(() => U.btn(slot, /^Ship 3/u));
    expect(rows()).toHaveLength(2);
    await U.settle(600);
    U.mouse(U.btn(slot, /^Ship 3/u));
    await waitFor(() => expect(of("shipReady")).toHaveLength(1));
  });

  test("nothing shows until there is something to say, and then never more than two rows", async () => {
    const reads = {
      asks: deferred<{ items: QueueItem[] }>(),
      crew: deferred<{ items: unknown[] }>(),
      notes: deferred<{ items: NoteItem[] }>(),
      activeTasks: deferred<typeof EMPTY_TASKS>(),
    };
    /** What the banner showed at any change of the page. */
    const seen = new Set<string>();
    const watch = new MutationObserver(() => {
      if (document.body.textContent !== "") seen.add(`${list()}: ${rows().length}`);
    });
    watch.observe(document.body, { childList: true, subtree: true, attributes: true });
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
    await settle(() => reads.activeTasks.resolve({ ...EMPTY_TASKS, tasks: running(8), total: 8 }));
    await shows(...under(1, 2));
    watch.disconnect();
    expect([...seen]).toEqual(["Running8: 2"]);
  });
});

describe("the control", () => {
  test("shows all rows and goes back to two, and says which", async () => {
    const { slot } = render({ tasks: running(8) });
    await shows(...under(1, 2));
    const control = slot.getByRole("button", { name: "More, show all 8" });
    expect(control).toBe(fold());
    expect(U.expanded(control)).toBe("false");
    expect(slot.getAllByRole("listitem")).toHaveLength(2);
    U.tokens(control, "h-11 min-w-11");
    // It is on the line of tabs, and the last thing there.
    const line = slot.getByRole("tablist").parentElement!;
    expect(line.lastElementChild!.lastElementChild).toBe(control);

    tapFold();
    await shows(...under(1, 2, 3, 4, 5, 6, 7, 8));
    expect(slot.getByRole("button", { name: "Less, show 2" })).toBe(control);
    expect(U.expanded(control)).toBe("true");
    expect(slot.getAllByRole("listitem")).toHaveLength(8);
    // The control is the only one of its kind: no chevron at the end of the list.
    expect(slot.container.querySelectorAll("[aria-controls][aria-expanded]")).toHaveLength(1);

    tapFold();
    await shows(...under(1, 2));
    expect(U.expanded(control)).toBe("false");
  });

  test("is there only for more than two rows, and hands its focus on when it goes", async () => {
    const { to, slot } = render({ tasks: running(2) });
    await shows(...under(1, 2));
    expect(U.fold()).toBeNull();
    await to({ tasks: running(3) });
    await waitFor(() => expect(U.fold()).not.toBeNull());
    fold().focus();
    await to({ tasks: running(2) });
    await waitFor(() => expect(U.fold()).toBeNull());
    expect(document.activeElement).toBe(slot.getByTestId("captain-needs-you"));
  });

  test("going back to two closes a row that is not one of them", async () => {
    render({ asks: asks(1, 2, 3, 4) });
    await shows(...questions(1, 2));
    tapFold();
    U.toggleRow("ask:a4");
    await shows(...questions(1, 2, 3), "open ask:a4");
    tapFold();
    await shows(...questions(1, 2));
    tapFold();
    await shows(...questions(1, 2, 3, 4));
    U.toggleRow("ask:a2");
    tapFold();
    await shows("Question 1", "open ask:a2");
  });

  test("the second of two taps at one place falls on no row", async () => {
    render({ asks: asks(1, 2, 3) });
    await shows(...questions(1, 2));
    const row = () => U.row("ask:a1").querySelector("button")!;
    U.mouse(fold(), 1, { x: 340, at: 1_000 });
    U.mouse(row(), 1, { x: 340, at: 1_300 });
    expect(U.openKey()).toBeNull();
    U.mouse(row(), 1, { x: 340, at: 1_900 });
    expect(U.openKey()).toBe("ask:a1");
  });
});

describe("a tap on a row", () => {
  test("opens it beside the other, and closing it goes back to the two", async () => {
    render({ asks: asks(1, 2, 3) });
    await shows(...questions(1, 2));
    U.toggleRow("ask:a2");
    await shows("Question 1", "open ask:a2");
    U.toggleRow("ask:a2");
    await shows(...questions(1, 2));
    tapFold();
    U.toggleRow("ask:a3");
    await shows(...questions(1, 2), "open ask:a3");
    U.toggleRow("ask:a3");
    await shows(...questions(1, 2, 3));
  });

  test("a row that is open stays on show when others come before it, and they are still two", async () => {
    const { to } = render({ asks: asks(3, 4) });
    await shows(...questions(3, 4));
    U.toggleRow("ask:a4");
    await shows("Question 3", "open ask:a4");
    await to({ asks: asks(1, 2, 3, 4) });
    await shows("Question 1", "open ask:a4");
    U.toggleRow("ask:a4");
    await shows(...questions(1, 2));
  });
});

describe("a tap on a tab", () => {
  test("switches the list, and on the one that is open does nothing", async () => {
    const { slot } = render({ asks: asks(1, 2, 3), notes: [note], tasks: running(3) });
    await shows(...questions(1, 2));
    U.pickTab(slot, /^Running/u);
    await shows(...under(1, 2));
    U.pickTab(slot, /^Running/u);
    await shows(...under(1, 2));
    U.pickTab(slot, /^Updates/u);
    await shows("An answer");
    expect(U.fold()).toBeNull();
    U.pickTab(slot, /^Needs you/u);
    await shows(...questions(1, 2));
  });
});

describe("a question that arrives", () => {
  test.each([
    ["two", false],
    ["all", true],
  ])("comes forward as a row, with %s of Running on show", async (_, all) => {
    const { to, slot } = render({ tasks: running(3) });
    await shows(...under(1, 2));
    U.pickTab(slot, /^Running/u);
    if (all) tapFold();
    await to({ asks: asks(1) });
    await shows("Question 1");
    expect(list()).toBe("Needs you1");
    await to({ asks: asks(1, 2, 3) });
    await shows(...(all ? questions(1, 2, 3) : questions(1, 2)));
  });

  test("waits while an update is open", async () => {
    const { to, slot } = render({ notes: [note], tasks: running(1) });
    await slot.findByRole("tab", { name: /^Updates/u });
    U.pickTab(slot, /^Updates/u);
    U.toggleRow(note.key);
    await to({ asks: asks(1) });
    await slot.findByRole("tab", { name: /^Needs you/u });
    expect(list()).toBe("Updates1");
    expect(U.openKey()).toBe(note.key);
  });

  test("does not take a press that was meant for the row that stood there", async () => {
    const pass = stopClock();
    const { to, of, slot } = render(
      { asks: [ship(2), ship(3)] },
      { shipReview: () => reviewOf(), shipReady: () => new Promise(() => {}) },
    );
    await waitFor(() => expect(U.btn(slot, "Ship BBP-2").disabled).toBe(false));
    pass(5_000);
    await to({ asks: [ship(1), ship(2), ship(3)] });
    await waitFor(() => expect(U.btn(slot, "Ship BBP-1").disabled).toBe(false));
    pass(300);
    U.mouse(U.btn(slot, "Ship BBP-1"));
    await U.settle();
    expect(of("shipReady")).toEqual([]);
    pass(700);
    U.mouse(U.btn(slot, "Ship BBP-1"));
    await waitFor(() => expect(of("shipReady")).toHaveLength(1));
  });
});

test("Ship 2 that comes up under a finger takes a tap only half a second on", async () => {
  const pass = stopClock();
  const second = deferred<ReturnType<typeof reviewOf>>();
  const { of, slot } = render(
    { asks: [ship(1), ship(2)] },
    {
      shipReview: ({ askId }: { askId: string }) => (askId === "a1" ? reviewOf() : second.promise),
    },
  );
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

test.each([
  ["a phone", 390, "stays on the question"],
  ["a phone", 390, "goes to Running"],
  ["a desktop", 1440, "stays on the question"],
  ["a desktop", 1440, "goes to Running"],
])("on %s (%i) an answer that fails says so where the user is, who %s", async (_, width, does) => {
  Object.assign(screen, { width, coarse: width < 768 });
  const reply = deferred<never>();
  const { of, slot } = render(
    { asks: asks(1, 2), tasks: running(1) },
    { resolveAsk: () => reply.promise },
  );
  await shows(...questions(1, 2));
  U.toggleRow("ask:a1");
  U.clickBtn(slot, /^Redis/u);
  await waitFor(() => expect(of("resolveAsk")).toHaveLength(1));
  const away = does === "goes to Running";
  if (away) U.pickTab(slot, /^Running/u);
  await act(async () => (reply.reject(new Error("no connection")), await U.settle(20)));
  const said = await slot.findByText(/no connection/u);
  // In the row that is open, or else under the list the user went to.
  expect(said.closest("[data-captain-item]") === null).toBe(away);
  expect(list()).toBe(away ? "Running1" : "Needs you2");
});

describe("all rows", () => {
  test("hold through a visit to another thread, for that Captain alone", async () => {
    const view = render({ asks: asks(1, 2, 3) });
    await shows(...questions(1, 2));
    tapFold();
    U.toggleRow("ask:a3");
    await goTo(view, "thr_other");
    await shows(...questions(1, 2));
    await goTo(view, "thr_plain");
    expect(rows()).toEqual([]);
    await goTo(view, CAPTAIN);
    await shows(...questions(1, 2), "open ask:a3");
    // And two hold as well.
    tapFold();
    await goTo(view, "thr_other");
    await goTo(view, CAPTAIN);
    await shows(...questions(1, 2));
  });

  test("hold while rows come and go", async () => {
    const { to } = render({ tasks: running(3) });
    await shows(...under(1, 2));
    tapFold();
    await to({ tasks: running(1) });
    await shows(...under(1));
    await to({ tasks: [] });
    await shows();
    await to({ tasks: running(4) });
    await shows(...under(1, 2, 3, 4));
  });

  test("are not kept for bb opened again, nor is a row left open", async () => {
    const holds = { asks: asks(1, 2, 3) };
    render(holds);
    await shows(...questions(1, 2));
    tapFold();
    U.toggleRow("ask:a1");
    expect(window.sessionStorage.length).toBe(1);
    reload();
    render(holds);
    await shows(...questions(1, 2));
  });
});

describe("the slide", () => {
  /** jsdom has no animations: stands in for the browser's, and says what ran. */
  function watchSlides() {
    const slides: { height: string[]; end: () => void }[] = [];
    Object.assign(Element.prototype, {
      getAnimations: () => [],
      animate: vi.fn((frames: { height: string[] }) => {
        const slide = { onfinish: null as (() => void) | null };
        slides.push({ height: frames.height, end: () => slide.onfinish?.() });
        return slide;
      }),
    });
    return slides;
  }
  afterEach(() => {
    for (const name of ["animate", "getAnimations"])
      Reflect.deleteProperty(Element.prototype, name);
  });

  test("runs for the control alone, and not with reduced motion", async () => {
    const slides = watchSlides();
    const { to, slot } = render({ tasks: running(4), notes: [note] });
    await shows(...under(1, 2));
    const body = () => document.querySelector<HTMLElement>("[data-captain-body]")!;
    await to({ tasks: running(5) });
    await slot.findByRole("button", { name: "More, show all 5" });
    U.pickTab(slot, /^Updates/u);
    U.pickTab(slot, /^Running/u);
    expect(slides).toHaveLength(0);
    tapFold();
    expect(slides).toHaveLength(1);
    expect(rows()).toHaveLength(5);
    tapFold();
    expect(slides).toHaveLength(2);
    // The rows that go are drawn until the list has slid over them.
    expect(rows()).toHaveLength(2);
    expect(body().dataset["captainSliding"]).toBe("");
    slides[1]!.end();
    expect(body().dataset["captainSliding"]).toBeUndefined();

    screen.still = true;
    media.fire();
    tapFold();
    expect(rows()).toHaveLength(5);
    expect(slides).toHaveLength(2);
  });
});

test("a read that failed says so under the rows, with Retry", async () => {
  const offline = () => {
    throw new Error("offline");
  };
  render({ tasks: running(3) }, { notes: offline });
  await shows(...under(1, 2));
  U.hasText(document.querySelector("[data-captain-read-problem]")!, "Couldn’t load updates");
  U.btn(document.body, "Retry");
});

describe("wider than a phone", () => {
  test.each([
    ["a tablet, by touch", 768, true],
    ["a narrow pane in a wide window, by mouse", 1440, false],
  ])("%s, the list folds past its own number of rows", async (_, width, coarse) => {
    Object.assign(screen, { width, coarse });
    const { slot, to } = render({ tasks: running(3) });
    slot.container.style.width = "340px";
    await shows(...under(1, 2, 3));
    expect(U.fold()).toBeNull();
    await to({ tasks: running(8) });
    await shows(...under(1, 2, 3, 4, 5, 6, 7, 8));
    expect(U.fold()).toBeNull();
    U.btn(slot, "Show all 8");
    // A question on its own opens by itself.
    await to({ asks: asks(1) });
    await shows("open ask:a1");
    expect(list()).toBe("Needs you1");
  });

  test("turning a phone on its side shows all, and back it is as it was", async () => {
    const { slot } = render({ asks: asks(1, 2, 3) });
    await shows(...questions(1, 2));
    U.toggleRow("ask:a1");
    await U.clickFound(slot, "Other…");
    U.change(slot.getByRole("textbox"), "Half a thought");
    screen.width = 844;
    media.fire();
    await shows("open ask:a1", ...questions(2, 3));
    expect((slot.getByRole("textbox") as HTMLTextAreaElement).value).toBe("Half a thought");
    screen.width = 390;
    media.fire();
    await shows("open ask:a1", "Question 2");
  });
});
