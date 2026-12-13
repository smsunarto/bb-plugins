// @vitest-environment jsdom
import { act, cleanup, fireEvent, waitFor, within } from "@testing-library/react";
import { afterEach, expect, test, vi } from "vitest";
import {
  DISMISS_UNDO_MS,
  type NoteItem,
  type NoteKind,
  type QueueItem,
} from "../contract/queue.ts";
import { notesTag } from "../contract/rpc.ts";
import {
  buildBannerRpc,
  CAPTAIN,
  cleanupBannerTest,
  EMPTY_DRIVE,
  EMPTY_TASKS,
  loadCaptainSlots,
  makeAsk,
  makeNote,
  renderCaptainBanner,
  renderCaptainOverview,
} from "../../test/app-fixtures.ts";

const { banner, overview } = await loadCaptainSlots();

// jsdom has no scrollIntoView; tests spy on this stand-in.
Element.prototype.scrollIntoView ??= () => undefined;

/** Record the text of every element scrolled into view until the test ends. */
function spyScroll(): string[] {
  const scrolled: string[] = [];
  vi.spyOn(Element.prototype, "scrollIntoView").mockImplementation(function (this: Element) {
    scrolled.push(this.textContent ?? "");
  });
  return scrolled;
}

afterEach(() => {
  cleanupBannerTest();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const NOW = Date.now();
const decision: QueueItem = makeAsk({
  detail: "Builds re-download deps.",
  since: NOW - 40 * 60_000,
});
const ask = (id: string, text: string): QueueItem => ({ ...decision, key: `ask:${id}`, id, text });
const note = (id: string, noteKind: NoteKind, text: string, extra: Partial<NoteItem> = {}) =>
  makeNote({ id, noteKind, text, since: extra.since ?? NOW - 5 * 60_000, ...extra });

const answer = note("n1", "answer", "Tasks reads use one index", {
  detail: "The Overview and the banner share **one** crew read.",
  messageSeq: 42,
});
const result = note("n2", "result", "The share button shipped", { task: "BBP-12" });
const blocker = note("n3", "blocker", "Dev Mac is offline", { since: NOW - 60 * 60_000 });

/** Notes `n1`…`n<count>` as results, oldest first. */
const results = (count: number) =>
  Array.from({ length: count }, (_, i) =>
    note(`n${i + 1}`, "result", `Result ${i + 1}`, { since: NOW - (30 - i) * 60_000 }),
  );

const dismissRpc = (notes: NoteItem[]) => ({
  dismiss: ({ key }: { key: string }) => {
    const i = notes.findIndex((each) => each.key === key);
    if (i !== -1) notes.splice(i, 1);
    return { dismissedAt: NOW };
  },
});

async function render(asks: QueueItem[], notes: NoteItem[]) {
  const res = renderCaptainBanner(banner, { asks, notes, rpc: dismissRpc(notes) as never });
  return { ...res, card: await res.slot.findByTestId("captain-needs-you") };
}
type Slot = Awaited<ReturnType<typeof render>>["slot"];

/** A tab's title, without its age. */
const tabTitle = (tab: HTMLElement | undefined) =>
  tab?.querySelector("[data-tab-title]")?.textContent;
const tabs = (slot: Slot) => slot.getAllByRole("tab");
const clickTab = (slot: Slot, name: RegExp) => act(() => slot.getByRole("tab", { name }).click());
const selectedTab = (slot: Slot) =>
  tabTitle(tabs(slot).find((t) => t.getAttribute("aria-selected") === "true"));
const clickDismiss = (slot: { getByRole: Slot["getByRole"] }) =>
  act(() => slot.getByRole("button", { name: /^Dismiss(?! all)/u }).click());
const moreNotes = (slot: Slot) => slot.getByTestId("captain-more-notes");
const settle = () => new Promise((resolve) => setTimeout(resolve, 20));
const expectSeen = (inputsOf: (method: string) => unknown[], noteId: string) =>
  waitFor(() => expect(inputsOf("seeNote")).toEqual([{ captainId: CAPTAIN, noteId }]));

async function mountUnfocused(asks: QueueItem[], notes: NoteItem[]) {
  const hasFocus = vi.spyOn(document, "hasFocus").mockReturnValue(false);
  const res = await render(asks, notes);
  await settle();
  expect(res.inputsOf("seeNote")).toEqual([]);
  return { ...res, hasFocus };
}

async function expandAndDropToLimit(notes: NoteItem[]) {
  const { slot } = await render([decision], notes);
  act(() => moreNotes(slot).click());
  expect(tabs(slot)).toHaveLength(5);
  clickTab(slot, /Result 4/u);
  clickDismiss(slot);
  await waitFor(() => expect(tabs(slot)).toHaveLength(4));
  expect(slot.queryByTestId("captain-more-notes")).toBeNull();
  return slot;
}

test("an answer, a result and a decision show together, notes after the ask", async () => {
  const { slot, card } = await render([decision], [result, answer]);
  expect(tabs(slot).map(tabTitle)).toEqual([
    "Pick the cache backend",
    "Tasks reads use one index",
    "The share button shipped",
  ]);
  expect(card.getAttribute("aria-label")).toBe("Needs you, 1 item, 2 updates");
  expect(slot.getByRole("button", { name: "Redis Recommended" })).toBeDefined();
});

test("a blocker counts as waiting alongside asks", async () => {
  const { card } = await render([decision], [answer, blocker]);
  expect(card.getAttribute("aria-label")).toBe("Needs you, 2 items, 1 update");
});

test("a note shows its line, its detail, Dismiss then Jump to message, and no answer buttons", async () => {
  const { slot, card } = await render([], [answer]);
  expect(card.textContent).toContain("Tasks reads use one index");
  expect(card.querySelector("[data-detail-box]")?.textContent).toContain(
    "The Overview and the banner share",
  );
  const row = card.querySelector("[data-captain-answer-row]")!;
  expect(row.firstElementChild?.textContent).toBe("Dismiss");
  const jump = within(row as HTMLElement).getByTestId("note-jump-to-message");
  expect(jump.textContent).toBe("Jump to message");
  expect(jump.getAttribute("href")).toBe("/projects/proj_cap/threads/thr_captain#msg=42");
  expect(slot.queryByRole("button", { name: /Remind me later/u })).toBeNull();
  expect(slot.queryByRole("button", { name: /Other/u })).toBeNull();
  expect(card.getAttribute("aria-label")).toBe("Needs you, 1 update");
  // A lone note has no header: nothing above its line.
  expect(slot.queryByRole("tablist")).toBeNull();
  expect(card.textContent).not.toContain("waiting");
});

test("Dismiss keeps its place before the link arrives: a reserved slot, then the task link", async () => {
  const { card } = await render([], [note("n7", "answer", "No link yet")]);
  const row = card.querySelector("[data-captain-answer-row]")!;
  expect([...row.children].map((child) => child.textContent)).toEqual(["Dismiss", ""]);
  expect(row.lastElementChild?.hasAttribute("data-note-link-slot")).toBe(true);
  cleanup();

  const open = (await render([], [result])).slot.getByTestId("note-open-task");
  expect(open.textContent).toBe("Open BBP-12");
  expect(open.parentElement?.firstElementChild?.textContent).toBe("Dismiss");
});

test("Dismiss selects the next note, or the one before when it was last, and scrolls it into view", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"], shouldAdvanceTime: true });
  const scrolled = spyScroll();
  const { slot, card, inputsOf } = await render([decision], results(3));
  clickTab(slot, /Result 2/u);
  clickDismiss(slot);
  await waitFor(() => expect(selectedTab(slot)).toBe("Result 3"));
  expect(scrolled.at(-1)).toContain("Result 3");
  clickDismiss(slot);
  await waitFor(() => expect(selectedTab(slot)).toBe("Result 1"));
  // The last note gone, the queue falls back to its first item, the ask.
  clickDismiss(slot);
  await waitFor(() => expect(slot.queryByRole("tab")).toBeNull());
  expect(card.textContent).toContain("Pick the cache backend");
  // Each is sent once its own Undo window has passed.
  expect(inputsOf("dismiss")).toEqual([]);
  await act(() => vi.advanceTimersByTimeAsync(DISMISS_UNDO_MS + 10));
  expect(inputsOf("dismiss")).toEqual([
    { captainId: CAPTAIN, key: "note:n2" },
    { captainId: CAPTAIN, key: "note:n3" },
    { captainId: CAPTAIN, key: "note:n1" },
  ]);
});

test("with the last note dismissed, the first ask shows and its tab scrolls into view", async () => {
  const scrolled = spyScroll();
  const { slot } = await render(
    [decision, ask("a2", "Pick the queue"), ask("a3", "Pick the log")],
    [answer],
  );
  clickTab(slot, /Tasks reads/u);
  scrolled.length = 0;
  clickDismiss(slot);
  await waitFor(() => expect(selectedTab(slot)).toBe("Pick the cache backend"));
  expect(scrolled).toHaveLength(1);
  expect(scrolled[0]).toContain("Pick the cache backend");
});

test("following a note's link sees it", async () => {
  const { slot, inputsOf } = await mountUnfocused([], [answer]);
  const jump = slot.getByTestId("note-jump-to-message");
  jump.addEventListener("click", (event) => event.preventDefault());
  fireEvent.click(jump);
  await expectSeen(inputsOf, "n1");
});

test("a note shown on an unfocused window is not seen; selecting its tab sees it once", async () => {
  const { slot, inputsOf } = await mountUnfocused([decision], [answer]);
  clickTab(slot, /Tasks reads/u);
  await expectSeen(inputsOf, "n1");
  act(() => tabs(slot)[0]!.click());
  clickTab(slot, /Tasks reads/u);
  await settle();
  expect(inputsOf("seeNote")).toHaveLength(1);
});

test("an auto-selected note is not seen until the user acts: More, or focus on a focused window", async () => {
  const { card, inputsOf, hasFocus } = await mountUnfocused([], [answer]);

  // Opening the detail is reading it.
  const toggle = card.querySelector("[data-detail-box]")!.parentElement!.nextElementSibling!;
  expect(toggle.textContent).toBe("More");
  fireEvent.click(toggle);
  await waitFor(() => expect(inputsOf("seeNote")).toHaveLength(1));
  expect(toggle.textContent).toBe("Less");
  cleanup();

  // Focus on the banner while another window has focus is no sight.
  const second = await render([], [note("n5", "result", "Focused")]);
  act(() => second.card.focus());
  await settle();
  expect(second.inputsOf("seeNote")).toEqual([]);
  act(() => second.card.blur());
  hasFocus.mockReturnValue(true);
  act(() => second.card.focus());
  await expectSeen(second.inputsOf, "n5");
});

test("past three notes the rest collapse into +N more beside the counts, and Show less collapses them", async () => {
  const { slot } = await render([decision], results(5));
  expect(tabs(slot)).toHaveLength(4);
  const more = moreNotes(slot);
  expect(more.textContent).toBe("+2 more");
  // Outside the scrolling strip, so it is always in view.
  expect(slot.getByRole("tablist").contains(more)).toBe(false);
  act(() => more.click());
  expect(tabs(slot)).toHaveLength(6);
  expect(moreNotes(slot).textContent).toBe("Show less");
  act(() => moreNotes(slot).click());
  expect(tabs(slot)).toHaveLength(4);
});

test("Show less goes away, and the strip collapses again, once notes drop to the limit", async () => {
  await expandAndDropToLimit(results(4));
});

test("after dropping to the limit, the next overflow starts collapsed", async () => {
  const notes = results(4);
  const slot = await expandAndDropToLimit(notes);
  notes.push(note("n5", "result", "Result 5"));
  await slot.experimental_invalidateRpc([notesTag(CAPTAIN)]);
  await waitFor(() => expect(moreNotes(slot).textContent).toBe("+1 more"));
  expect(tabs(slot)).toHaveLength(4);
});

test.each([
  ["l", "later"],
  ["s", "skip"],
] as const)(
  "%s defers an ask (%s) but does nothing on a note: notes are dismissed, not deferred",
  async (key, action) => {
    const press = async (asks: QueueItem[], notes: NoteItem[]) => {
      const { card, inputsOf } = await render(asks, notes);
      fireEvent.focus(card);
      card.focus();
      fireEvent.keyDown(card, { key });
      await settle();
      const deferred = inputsOf("defer");
      cleanup();
      return deferred;
    };
    expect(await press([decision], [])).toEqual([{ captainId: CAPTAIN, key: "ask:a1", action }]);
    expect(await press([], [answer, result])).toEqual([]);
  },
);

test("an expired answer is not shown", async () => {
  const { slot } = await render(
    [decision],
    [note("n9", "answer", "Old answer", { since: NOW - 2 * 86_400_000 })],
  );
  expect(slot.queryByText("Old answer")).toBeNull();
  expect(slot.queryByRole("tab")).toBeNull();
});

test("the Overview's Needs you counts blockers with the asks, as the banner does", async () => {
  const notes = [answer, blocker];
  const slot = renderCaptainOverview(overview, {
    rpc: buildBannerRpc({
      asks: [decision],
      notes,
      rpc: {
        ...dismissRpc(notes),
        tasks: () => EMPTY_TASKS,
        routines: () => ({ routines: [] }),
        drive: () => EMPTY_DRIVE,
      },
    }),
  });
  const section = await slot.findByTestId("captain-overview");
  await waitFor(() => expect(section.textContent).toContain("Dev Mac is offline"));
  expect(section.textContent).toContain("Pick the cache backend");
  expect(section.textContent).not.toContain("Tasks reads use one index");
  act(() => slot.getByRole("button", { name: /Dev Mac is offline/u }).click());
  clickDismiss(slot);
  await waitFor(() =>
    expect(
      slot.inspection.rpcCalls.filter((c) => c.method === "dismiss").map((c) => c.input),
    ).toEqual([{ captainId: CAPTAIN, key: "note:n3" }]),
  );
});

test("the header holds only the tabs: no counts and no Dismiss all; the toolbar's name keeps the counts", async () => {
  const { slot, card } = await render([decision], [answer, result, blocker]);
  const tablist = await slot.findByRole("tablist");
  expect(slot.queryByTestId("captain-dismiss-all")).toBeNull();
  expect(within(card).queryByRole("button", { name: /Dismiss all/u })).toBeNull();
  expect(tablist.parentElement?.textContent).toBe(tablist.textContent);
  expect(card.textContent).not.toMatch(/waiting|updates?\b/u);
  expect(card.getAttribute("aria-label")).toBe("Needs you, 2 items, 2 updates");
});

test("note Dismiss button keeps lighten-on-hover and adds an immediate press state with no icon glimmer", async () => {
  const dismiss = (await render([], [answer])).slot.getByRole("button", { name: "Dismiss" });
  const classes =
    "banner-hover hover:text-foreground active:text-foreground active:opacity-75 active:duration-0 motion-reduce:transition-none";
  for (const cls of classes.split(" ")) expect(dismiss.className).toContain(cls);
  expect(dismiss.querySelector("[data-icon]")?.className ?? "").not.toContain("animate-");
});
