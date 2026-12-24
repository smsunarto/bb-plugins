// @vitest-environment jsdom
import { act, cleanup, fireEvent, waitFor } from "@testing-library/react";
import { afterEach, expect, test, vi } from "vitest";
import { type NoteItem, type NoteKind, type QueueItem } from "../contract/queue.ts";
import { notesTag } from "../contract/rpc.ts";
import * as A from "../../test/app-fixtures.ts";

const { CAPTAIN, ui: U } = A;
const { banner, overview } = await A.loadCaptainSlots();

afterEach(() => {
  A.cleanupBannerTest();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const NOW = Date.now();
const decision: QueueItem = A.makeAsk({
  detail: "Builds re-download deps.",
  since: NOW - 40 * 60_000,
});
const ask = (id: string, text: string): QueueItem => ({ ...decision, key: `ask:${id}`, id, text });
const note = (id: string, noteKind: NoteKind, text: string, extra: Partial<NoteItem> = {}) =>
  A.makeNote({ id, noteKind, text, since: extra.since ?? NOW - 5 * 60_000, ...extra });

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
  const res = A.renderCaptainBanner(banner, { asks, notes, rpc: dismissRpc(notes) as never });
  return { ...res, card: await U.findId(res.slot, "captain-needs-you") };
}
type Slot = Awaited<ReturnType<typeof render>>["slot"];

const selectedTitle = (slot: Slot) =>
  slot.container.querySelector("[data-captain-title]")?.textContent;
const stepTo = (slot: Slot, name: RegExp) => {
  for (let n = 0; n < 6 && !name.test(selectedTitle(slot) ?? ""); n++)
    act(() => U.btn(slot, "Next item").click());
  expect(selectedTitle(slot)).toMatch(name);
};
const clickDismiss = (slot: Parameters<typeof U.btn>[0]) =>
  act(() => U.btn(slot, /^Dismiss(?! all)/u).click());
const expectSeen = (inputsOf: (method: string) => unknown[], noteId: string) =>
  U.rpcInputs(inputsOf, "seeNote", [{ captainId: CAPTAIN, noteId }]);

async function mountUnfocused(asks: QueueItem[], notes: NoteItem[]) {
  const hasFocus = vi.spyOn(document, "hasFocus").mockReturnValue(false);
  const res = await render(asks, notes);
  await U.settle(20);
  expect(res.inputsOf("seeNote")).toEqual([]);
  return { ...res, hasFocus };
}

test("an answer, a result and a decision show together, notes after the ask", async () => {
  const { slot, card } = await render([decision], [result, answer]);
  U.hasText(card, "1 / 3");
  expect(selectedTitle(slot)).toBe("Pick the cache backend");
  expect(U.attr(card, "aria-label")).toBe("Needs you, 1 item, 2 updates");
  expect(U.btn(slot, "Redis Recommended")).toBeDefined();
});

test("a blocker counts as waiting alongside asks", async () => {
  const { card } = await render([decision], [answer, blocker]);
  expect(U.attr(card, "aria-label")).toBe("Needs you, 2 items, 1 update");
});

test("a note shows its line, its detail, Dismiss then Jump to message, and no answer buttons", async () => {
  const { slot, card } = await render([], [answer]);
  U.hasText(card, "Tasks reads use one index");
  U.hasText(card.querySelector("[data-detail-box]")!, "The Overview and the banner share");
  const row = card.querySelector<HTMLElement>("[data-captain-answer-row]")!;
  expect(row.firstElementChild?.textContent).toBe("Dismiss");
  const jump = U.byId(row, "note-jump-to-message");
  expect(new Set(jump.classList)).toEqual(
    new Set([...row.firstElementChild!.classList, "no-underline"]),
  );
  expect([jump.textContent, U.attr(jump, "href")]).toEqual([
    "Jump to message",
    "/projects/proj_cap/threads/thr_captain#msg=42",
  ]);
  U.noBtns(slot, /Remind me later/u, /Other/u);
  expect(U.attr(card, "aria-label")).toBe("Needs you, 1 update");
  // A lone note has no header: nothing above its line.
  expect(slot.queryByRole("button", { name: "Next item" })).toBeNull();
  U.noText(card, "waiting");
});

test("Dismiss keeps its place before the link arrives: a reserved slot, then the task link", async () => {
  const { card } = await render([], [note("n7", "answer", "No link yet")]);
  const row = card.querySelector("[data-captain-answer-row]")!;
  expect([...row.children].map((child) => child.textContent)).toEqual(["Dismiss", ""]);
  expect(row.lastElementChild?.hasAttribute("data-note-link-slot")).toBe(true);
  cleanup();

  const open = U.byId((await render([], [result])).slot, "note-open-task");
  expect(open.textContent).toBe("Open BBP-12");
  expect(open.parentElement?.firstElementChild?.textContent).toBe("Dismiss");
});

test("Dismiss selects the next note, or the one before when it was last,", async () => {
  const { slot, card, inputsOf } = await render([decision], results(3));
  stepTo(slot, /Result 2/u);
  clickDismiss(slot);
  await waitFor(() => expect(selectedTitle(slot)).toBe("Result 3"));
  clickDismiss(slot);
  await waitFor(() => expect(selectedTitle(slot)).toBe("Result 1"));
  // The last note gone, the queue falls back to its first item, the ask.
  clickDismiss(slot);
  await waitFor(() => expect(slot.queryByRole("button", { name: "Previous item" })).toBeNull());
  U.hasText(card, "Pick the cache backend");
  expect(inputsOf("dismiss")).toEqual([
    { captainId: CAPTAIN, key: "note:n2" },
    { captainId: CAPTAIN, key: "note:n3" },
    { captainId: CAPTAIN, key: "note:n1" },
  ]);
});

test("with the last note dismissed, the first ask shows", async () => {
  const { slot } = await render(
    [decision, ask("a2", "Pick the queue"), ask("a3", "Pick the log")],
    [answer],
  );
  stepTo(slot, /Tasks reads/u);
  clickDismiss(slot);
  await waitFor(() => expect(selectedTitle(slot)).toBe("Pick the cache backend"));
});

test("following a note's link sees it", async () => {
  const { slot, inputsOf } = await mountUnfocused([], [answer]);
  const jump = U.byId(slot, "note-jump-to-message");
  jump.addEventListener("click", (event) => event.preventDefault());
  fireEvent.click(jump);
  await expectSeen(inputsOf, "n1");
});

test("a note shown on an unfocused window is not seen; stepping onto it sees it once", async () => {
  const { slot, inputsOf } = await mountUnfocused([decision], [answer]);
  stepTo(slot, /Tasks reads/u);
  await expectSeen(inputsOf, "n1");
  stepTo(slot, /Pick the cache/u);
  stepTo(slot, /Tasks reads/u);
  await U.settle(20);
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
  await U.settle(20);
  expect(second.inputsOf("seeNote")).toEqual([]);
  act(() => second.card.blur());
  hasFocus.mockReturnValue(true);
  act(() => second.card.focus());
  await expectSeen(second.inputsOf, "n5");
});

test("all updates stay reachable with a single pair of steppers through dismissal and refresh", async () => {
  const notes = results(5);
  const { slot, card } = await render([decision], notes);
  U.hasText(card, "1 / 6");
  stepTo(slot, /Result 5/u);
  clickDismiss(slot);
  await waitFor(() => U.hasText(card, "5 / 5"));
  notes.push(note("n6", "result", "Result 6"));
  await slot.experimental_invalidateRpc([notesTag(CAPTAIN)]);
  await waitFor(() => U.hasText(card, "5 / 6"));
});

test("an expired answer is not shown", async () => {
  const { slot } = await render(
    [decision],
    [note("n9", "answer", "Old answer", { since: NOW - 2 * 86_400_000 })],
  );
  expect(slot.queryByText("Old answer")).toBeNull();
  expect(slot.queryByRole("button", { name: "Previous item" })).toBeNull();
});

test("the Overview's Needs you counts blockers with the asks, as the banner does", async () => {
  const notes = [answer, blocker];
  const slot = A.renderCaptainOverview(overview, {
    rpc: A.buildBannerRpc({
      asks: [decision],
      notes,
      rpc: {
        ...dismissRpc(notes),
        tasks: () => A.EMPTY_TASKS,
        routines: () => ({ routines: [] }),
        drive: () => A.EMPTY_DRIVE,
      },
    }),
  });
  const section = await U.findId(slot, "captain-overview");
  await waitFor(() => U.hasText(section, "Dev Mac is offline"));
  U.hasText(section, "Pick the cache backend");
  U.noText(section, "Tasks reads use one index");
  act(() => U.btn(slot, /Dev Mac is offline/u).click());
  clickDismiss(slot);
  expect(U.undoNode()).toBeNull();
  await U.expectRpc(slot, "dismiss", [{ captainId: CAPTAIN, key: "note:n3" }]);
});

test("the header shows progress and the toolbar names the counts", async () => {
  const { slot, card } = await render([decision], [answer, result, blocker]);
  const tablist = await slot.findByText("1 / 4");
  expect(U.queryId(slot, "captain-dismiss-all")).toBeNull();
  U.noBtns(card, /Dismiss all/u);
  expect(tablist.parentElement?.hasAttribute("data-captain-navigation")).toBe(true);
  U.noText(card, /waiting|updates?\b/u);
  expect(U.attr(card, "aria-label")).toBe("Needs you, 2 items, 2 updates");
});

test("opening grouped notes records seen once and preserves detail, jump and images", async () => {
  const { slot, inputsOf, card } = await render(
    [{ ...decision, task: "BBP-12" }],
    [{ ...answer, task: "BBP-12", detail: A.itemImage("1") }],
  );
  const summary = await slot.findByText(/related note/u);
  U.noText(card, "Tasks reads use one index");
  expect(U.queryId(card, "note-jump-to-message")).toBeNull();
  expect(inputsOf("seeNote")).toEqual([]);
  fireEvent.click(summary);
  await expectSeen(inputsOf, "n1");
  U.hasText(card, "Tasks reads use one index");
  expect(await slot.findByAltText("Shot 1")).toBeTruthy();
  expect(U.byId(card, "note-jump-to-message")).toBeTruthy();
  fireEvent.click(summary);
  await waitFor(() => expect(U.queryId(card, "note-jump-to-message")).toBeNull());
  fireEvent.click(summary);
  await expectSeen(inputsOf, "n1");
});

test.each([false, true])("return to closed related notes, explicit close %s", async (close) => {
  const { slot } = A.renderCaptainBanner(banner, {
    asks: [{ ...decision, task: "BBP-12" }],
    notes: [
      { ...answer, task: "BBP-12" },
      { ...result, task: "BBP-99" },
    ],
  });
  const summary = await slot.findByText(/related note/u);
  fireEvent.click(summary);
  await slot.findByText(answer.detail);
  if (close) {
    fireEvent.click(summary);
    await waitFor(() =>
      expect(slot.container.querySelector('[data-testid="note-jump-to-message"]')).toBeNull(),
    );
    await U.settle(25);
  }
  U.clickBtn(slot, "Next item");
  expect(slot.queryByText(/related note/u)).toBeNull();
  U.clickBtn(slot, "Previous item");
  const restored = await slot.findByText(/related note/u);
  await U.settle(30);
  expect(restored.closest("details")!.open).toBe(false);
  expect(slot.queryByText(answer.detail)).toBeNull();
  fireEvent.click(restored);
  await slot.findByText(answer.detail);
});

test("a related note returns closed after its Dismiss is refused", async () => {
  const request = A.deferred<never>();
  const { slot } = A.renderCaptainBanner(banner, {
    asks: [{ ...decision, task: "BBP-12" }],
    notes: [{ ...answer, task: "BBP-12" }],
    rpc: { dismiss: () => request.promise },
  });
  const summary = await slot.findByText(/related note/u);
  fireEvent.click(summary);
  await slot.findByText(answer.detail);
  const dismiss = Array.from(summary.closest("details")!.querySelectorAll("button")).find(
    (b) => b.textContent === "Dismiss",
  )!;
  fireEvent.click(dismiss);
  await waitFor(() => expect(slot.queryByText(/related note/u)).toBeNull());
  request.reject(new Error("Still open"));
  const restored = await slot.findByText(/related note/u);
  await U.settle(40);
  expect(restored.closest("details")!.open).toBe(false);
  expect(slot.queryByText(answer.detail)).toBeNull();
  fireEvent.click(restored);
  await slot.findByText(answer.detail);
});
