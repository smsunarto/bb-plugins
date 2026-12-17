// @vitest-environment jsdom
import { act, cleanup, fireEvent, waitFor } from "@testing-library/react";
import { afterEach, expect, test, vi } from "vitest";
import {
  DISMISS_UNDO_MS,
  type NoteItem,
  type NoteKind,
  type QueueItem,
} from "../contract/queue.ts";
import { notesTag } from "../contract/rpc.ts";
import * as A from "../../test/app-fixtures.ts";

const { CAPTAIN, ui: U } = A;
const { banner, overview } = await A.loadCaptainSlots();

/** Record the text of every element scrolled into view until the test ends. */
function spyScroll(): string[] {
  const scrolled: string[] = [];
  vi.spyOn(Element.prototype, "scrollIntoView").mockImplementation(function (this: Element) {
    scrolled.push(this.textContent ?? "");
  });
  return scrolled;
}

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

/** A tab's title, without its age. */
const tabTitle = (tab: HTMLElement | undefined) =>
  tab?.querySelector("[data-tab-title]")?.textContent;
const tabs = (slot: Slot) => slot.getAllByRole("tab");
const clickTab = (slot: Slot, name: RegExp) => act(() => slot.getByRole("tab", { name }).click());
const selectedTab = (slot: Slot) =>
  tabTitle(tabs(slot).find((t) => U.attr(t, "aria-selected") === "true"));
const clickDismiss = (slot: Parameters<typeof U.btn>[0]) =>
  act(() => U.btn(slot, /^Dismiss(?! all)/u).click());
const moreNotes = (slot: Slot) => U.byId(slot, "captain-more-notes");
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
  expect(tabs(slot).map(tabTitle)).toEqual([
    "Pick the cache backend",
    "Tasks reads use one index",
    "The share button shipped",
  ]);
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
  expect([jump.textContent, U.attr(jump, "href")]).toEqual([
    "Jump to message",
    "/projects/proj_cap/threads/thr_captain#msg=42",
  ]);
  U.noBtns(slot, /Remind me later/u, /Other/u);
  expect(U.attr(card, "aria-label")).toBe("Needs you, 1 update");
  // A lone note has no header: nothing above its line.
  expect(slot.queryByRole("tablist")).toBeNull();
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
  U.hasText(card, "Pick the cache backend");
  // Each is sent once its own Undo window has passed.
  expect(inputsOf("dismiss")).toEqual([]);
  await U.tick(DISMISS_UNDO_MS + 10);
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
  const jump = U.byId(slot, "note-jump-to-message");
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

test("Show less goes away when notes drop to the limit, and the next overflow starts collapsed", async () => {
  const notes = results(4);
  const { slot } = await render([decision], notes);
  act(() => moreNotes(slot).click());
  expect(tabs(slot)).toHaveLength(5);
  clickTab(slot, /Result 4/u);
  clickDismiss(slot);
  await waitFor(() => expect(tabs(slot)).toHaveLength(4));
  expect(U.queryId(slot, "captain-more-notes")).toBeNull();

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
      U.key(card, key);
      await U.settle(20);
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
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"], shouldAdvanceTime: true });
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
  await U.tick(DISMISS_UNDO_MS + 10);
  await U.expectRpc(slot, "dismiss", [{ captainId: CAPTAIN, key: "note:n3" }]);
});

test("the header holds only the tabs: no counts and no Dismiss all; the toolbar's name keeps the counts", async () => {
  const { slot, card } = await render([decision], [answer, result, blocker]);
  const tablist = await slot.findByRole("tablist");
  expect(U.queryId(slot, "captain-dismiss-all")).toBeNull();
  U.noBtns(card, /Dismiss all/u);
  expect(tablist.parentElement?.textContent).toBe(tablist.textContent);
  U.noText(card, /waiting|updates?\b/u);
  expect(U.attr(card, "aria-label")).toBe("Needs you, 2 items, 2 updates");
});

test("evidence previews are requested only on click and show missing files", async () => {
  const evidence = [{ token: "one", id: "file" }];
  const reportPreview = vi.fn(() => {
    throw new Error("expired");
  });
  const { slot, inputsOf } = A.renderCaptainBanner(banner, {
    notes: [{ ...result, evidence }],
    rpc: { ...A.previewRpc, reportPreview },
  });
  const button = await slot.findByRole("button", { name: "Preview evidence" });
  expect(reportPreview).not.toHaveBeenCalled();
  fireEvent.click(button);
  await slot.findByText(/Preview unavailable/u);
  expect(reportPreview).toHaveBeenCalledTimes(1);
  expect(inputsOf("reportPreviewResult")).toEqual([
    { captainId: CAPTAIN, ...evidence[0], loaded: false },
  ]);
});

test("note previews open a gallery and reuse hidden images", async () => {
  await A.checkPreview(
    A.renderCaptainBanner(banner, {
      notes: [{ ...result, evidence: A.previewRefs }],
      rpc: A.previewRpc,
    }),
  );
});
test("local 404 and image decode errors report the exact failed file", async () => {
  const evidence = [A.previewRefs[0]!];
  const local = vi
    .spyOn(globalThis, "fetch")
    .mockResolvedValue(new Response(null, { status: 404 }));
  const { slot, inputsOf } = A.renderCaptainBanner(banner, {
    notes: [{ ...result, evidence }],
    rpc: {
      ...A.previewRpc,
      reportPreview: vi
        .fn()
        .mockReturnValueOnce({ ...A.previewImage, base64: null })
        .mockReturnValue(A.previewImage),
    },
  });
  fireEvent.click(await slot.findByRole("button", { name: "Preview evidence" }));
  const retry = await slot.findByRole("button", { name: "Retry evidence 1 of 1" });
  expect(local).toHaveBeenCalledTimes(1);
  const failure = { captainId: CAPTAIN, ...evidence[0], loaded: false };
  expect(inputsOf("reportPreviewResult")).toEqual([failure]);
  fireEvent.click(retry);
  fireEvent.error(await slot.findByRole("img", { name: "Report evidence 1 of 1" }));
  await waitFor(() => expect(inputsOf("reportPreviewResult")).toEqual([failure, failure]));
});

test.each([false, true])(
  "a rejected health update leaves the loaded preview intact (expanded=%s)",
  async (next) => {
    const pending = A.deferred<null>();
    const { slot, inputsOf } = A.renderCaptainBanner(banner, {
      notes: [{ ...result, evidence: A.previewRefs }],
      rpc: { ...A.previewRpc, reportPreviewResult: () => pending.promise },
    });
    fireEvent.click(await slot.findByRole("button", { name: "Preview evidence (2)" }));
    const image = await slot.findByRole("img", { name: "Report evidence 1 of 2" });
    fireEvent.load(image);
    await waitFor(() => expect(inputsOf("reportPreviewResult")).toHaveLength(1));
    if (next) fireEvent.click(slot.getByRole("button", { name: "Open evidence 1 of 2" }));
    await act(async () => {
      pending.reject(new Error("offline"));
      await pending.promise.catch(() => undefined);
    });
    expect(slot.queryByText(/Preview unavailable/u)).toBeNull();
    expect(slot.getAllByRole("img", { name: "Report evidence 1 of 2" })).toHaveLength(next ? 2 : 1);
    fireEvent.click(slot.getByRole("button", { name: "Hide preview" }));
    expect(slot.getByRole("button", { name: "Preview evidence (2)" })).toBeTruthy();
    expect(inputsOf("reportPreviewResult")).toHaveLength(1);
  },
);

test("opening grouped notes records seen once and preserves detail, jump and evidence", async () => {
  const { slot, inputsOf, card } = await render(
    [{ ...decision, task: "BBP-12" }],
    [{ ...answer, task: "BBP-12", evidence: [{ token: "one", id: "file" }] }],
  );
  const summary = await slot.findByText(/related note/u);
  U.noText(card, "Tasks reads use one index");
  expect(U.queryId(card, "note-jump-to-message")).toBeNull();
  expect(inputsOf("seeNote")).toEqual([]);
  fireEvent.click(summary);
  await expectSeen(inputsOf, "n1");
  U.hasText(card, "Tasks reads use one index");
  expect(await slot.findByRole("button", { name: "Preview evidence" })).toBeTruthy();
  expect(U.byId(card, "note-jump-to-message")).toBeTruthy();
  fireEvent.click(summary);
  expect(U.byId(card, "note-jump-to-message")).toBeTruthy();
  fireEvent.click(summary);
  await expectSeen(inputsOf, "n1");
});

// The SDK test lightbox renders only an image. Exercise its callbacks across a portal.
vi.mock(import("@get-bb/plugin-sdk/app"), async (original) => {
  const { createPortal } = await import("react-dom");
  return {
    ...(await original()),
    experimental_ImageLightbox: (props) =>
      createPortal(
        <dialog open aria-label={props.title}>
          <img src={props.imageSrc ?? undefined} alt={props.imageAlt} />
          {props.hasMultipleImages && (
            <>
              <button type="button" onClick={props.onPrevious} disabled={props.previousDisabled}>
                Previous
              </button>
              <button type="button" onClick={props.onNext} disabled={props.nextDisabled}>
                Next
              </button>
            </>
          )}
          <button type="button" onClick={props.onClose}>
            Close
          </button>
        </dialog>,
        document.body,
      ),
  };
});

test("gallery limits requests, skips failed tiles, isolates keys and restores focus", async () => {
  const first = A.deferred<typeof A.previewImage>();
  const evidence = Array.from({ length: 5 }, (_, i) => ({ id: "file" + i, token: "token" + i }));
  const reportPreview = vi
    .fn()
    .mockReturnValueOnce(first.promise)
    .mockReturnValueOnce(first.promise)
    .mockReturnValueOnce(first.promise)
    .mockReturnValue(A.previewImage);
  const { slot, inputsOf } = A.renderCaptainBanner(banner, {
    asks: [{ ...decision, task: "BBP-12" }],
    notes: [{ ...answer, task: "BBP-12", evidence }],
    rpc: { ...A.previewRpc, reportPreview },
  });
  fireEvent.click(await slot.findByText(/related note/u));
  fireEvent.click(await slot.findByText("Preview evidence (5)"));
  await waitFor(() => expect(reportPreview).toHaveBeenCalledTimes(3));
  first.resolve(A.previewImage);
  fireEvent.load(await slot.findByAltText("Report evidence 1 of 5"));
  fireEvent.error(await slot.findByAltText("Report evidence 2 of 5"));
  fireEvent.load(await slot.findByAltText("Report evidence 5 of 5"));
  const opener = slot.getByLabelText("Open evidence 1 of 5");
  fireEvent.click(opener);
  const dialog = slot.getByRole("dialog");
  const next = slot.getByRole("button", { name: "Next" });
  act(() => next.focus());
  expect(document.activeElement).toBe(next);
  for (const key of ["1", "l", "s", "o", "ArrowRight", "Escape"]) {
    const event = new KeyboardEvent("keydown", { key, bubbles: true });
    const stop = vi.spyOn(event, "stopPropagation");
    fireEvent(next, event);
    expect(stop).toHaveBeenCalledTimes(key.length === 1 ? 1 : 0);
  }
  await U.settle();
  expect(inputsOf("resolveAsk")).toEqual([]);
  expect(inputsOf("defer")).toEqual([]);
  fireEvent.click(next);
  expect(dialog.getAttribute("aria-label")).toBe("Evidence 5 of 5");
  fireEvent.click(slot.getByText("Previous"));
  expect(dialog.getAttribute("aria-label")).toBe("Evidence 1 of 5");
  fireEvent.click(slot.getByText("Close"));
  await waitFor(() => expect(document.activeElement).toBe(opener));
  fireEvent.click(slot.getByLabelText("Retry evidence 2 of 5"));
  fireEvent.load(await slot.findByAltText("Report evidence 2 of 5"));
  expect(reportPreview).toHaveBeenCalledTimes(6);
  expect(slot.getByLabelText("Open evidence 1 of 5")).toBe(opener);
  act(() => opener.focus());
  U.key(opener, "1");
  await waitFor(() => expect(inputsOf("resolveAsk")).toMatchObject([{ answer: "Redis" }]));
});

test("unmount discards outstanding evidence and stops the queue", async () => {
  const pending = A.deferred<typeof A.previewImage>();
  const evidence = Array.from({ length: 4 }, (_, i) => ({ token: "one", id: "file" + i }));
  const { slot, inputsOf } = A.renderCaptainBanner(banner, {
    notes: [{ ...result, evidence }],
    rpc: { ...A.previewRpc, reportPreview: () => pending.promise },
  });
  fireEvent.click(await slot.findByText("Preview evidence (4)"));
  await waitFor(() => expect(inputsOf("reportPreview")).toHaveLength(3));
  slot.unmount();
  await act(async () => {
    pending.reject(new Error("offline"));
    await pending.promise.catch(() => undefined);
  });
  expect(inputsOf("reportPreview")).toHaveLength(3);
  expect(inputsOf("reportPreviewResult")).toEqual([]);
});
