// @vitest-environment jsdom
import { act, configure, cleanup, fireEvent, waitFor } from "@testing-library/react";
import { afterEach, expect, test, vi } from "vitest";
import { type NoteItem, type NoteKind, type QueueItem } from "../contract/queue.ts";
import { notesTag } from "../contract/rpc.ts";
import * as A from "../../test/app-fixtures.ts";

const { CAPTAIN, ui: U } = A;
const { banner, overview } = await A.loadCaptainSlots();
const { clearPreviewCache } = await import("./report-preview.tsx");

afterEach(() => {
  A.cleanupBannerTest();
  clearPreviewCache();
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

test("evidence previews are requested on mount and show missing files", async () => {
  const evidence = [{ token: "one", id: "file" }];
  const reportPreview = vi.fn(() => {
    throw new Error("expired");
  });
  const { slot, inputsOf } = A.renderCaptainBanner(banner, {
    notes: [{ ...result, evidence }],
    rpc: { ...A.previewRpc, reportPreview },
  });
  await slot.findByText("Retry");
  expect(reportPreview).toHaveBeenCalledTimes(1);
  // The server refused the read itself, so it keeps its own record of why.
  expect(inputsOf("reportPreviewResult")).toEqual([]);
});

test("note previews open a gallery inline", async () => {
  await A.checkPreview(
    A.renderCaptainBanner(banner, {
      notes: [{ ...result, evidence: A.previewRefs }],
      rpc: A.previewRpc,
    }),
  );
});
test("local 404 and image decode errors report the exact failed file", async () => {
  const evidence = [{ token: "decode", id: "file" }];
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
  const retry = await slot.findByRole("button", { name: "Retry evidence 1 of 1" });
  expect(local).toHaveBeenCalledTimes(1);
  const failure = (reason: string) => ({
    captainId: CAPTAIN,
    ...evidence[0],
    loaded: false,
    reason,
  });
  expect(inputsOf("reportPreviewResult")).toEqual([failure("HTTP 404")]);
  fireEvent.click(retry);
  fireEvent.error(await slot.findByRole("img", { name: "Report evidence 1 of 1" }));
  await waitFor(() =>
    expect(inputsOf("reportPreviewResult")).toEqual([
      failure("HTTP 404"),
      failure("decode failed"),
    ]),
  );
});

test.each([false, true])(
  "a rejected health update leaves the loaded preview intact (expanded=%s)",
  async (next) => {
    const healthRefs = A.previewRefs.map((ref) => ({ ...ref, token: ref.token + String(next) }));
    const pending = A.deferred<null>();
    const { slot, inputsOf } = A.renderCaptainBanner(banner, {
      notes: [{ ...result, evidence: healthRefs }],
      rpc: { ...A.previewRpc, reportPreviewResult: () => pending.promise },
    });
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
  await waitFor(() => expect(inputsOf("reportPreview")).toHaveLength(1));
  expect(U.byId(card, "note-jump-to-message")).toBeTruthy();
  fireEvent.click(summary);
  await waitFor(() => expect(U.queryId(card, "note-jump-to-message")).toBeNull());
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

test("gallery limits requests, skips failed tiles, and restores focus", async () => {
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
  U.clickBtn(slot, /^Redis/u);
  await waitFor(() => expect(inputsOf("resolveAsk")).toMatchObject([{ answer: "Redis" }]));
});

test("unmount discards outstanding evidence and stops the queue", async () => {
  const pending = A.deferred<typeof A.previewImage>();
  const evidence = Array.from({ length: 4 }, (_, i) => ({ token: "one", id: "file" + i }));
  const { slot, inputsOf } = A.renderCaptainBanner(banner, {
    notes: [{ ...result, evidence }],
    rpc: { ...A.previewRpc, reportPreview: () => pending.promise },
  });
  await waitFor(() => expect(inputsOf("reportPreview")).toHaveLength(3));
  slot.unmount();
  await act(async () => {
    pending.reject(new Error("offline"));
    await pending.promise.catch(() => undefined);
  });
  expect(inputsOf("reportPreview")).toHaveLength(3);
  expect(inputsOf("reportPreviewResult")).toEqual([]);
});

test("StrictMode starts once and a remount reuses successfully decoded evidence", async () => {
  const options = {
    notes: [{ ...result, evidence: [{ token: "strict", id: "photo" }] }],
    rpc: A.previewRpc,
  };
  configure({ reactStrictMode: true });
  try {
    const first = A.renderCaptainBanner(banner, options);
    fireEvent.load(await first.slot.findByAltText("Report evidence 1 of 1"));
    expect(first.inputsOf("reportPreview")).toHaveLength(1);
    first.slot.unmount();
    const second = A.renderCaptainBanner(banner, options);
    await second.slot.findByAltText("Report evidence 1 of 1");
    expect(second.inputsOf("reportPreview")).toEqual([]);
  } finally {
    configure({ reactStrictMode: false });
  }
});

test("collapsing related notes aborts the local download", async () => {
  const local = vi.spyOn(globalThis, "fetch").mockImplementation(() => new Promise(() => {}));
  const { slot } = A.renderCaptainBanner(banner, {
    asks: [{ ...decision, task: "BBP-12" }],
    notes: [{ ...answer, task: "BBP-12", evidence: [{ token: "local", id: "photo" }] }],
    rpc: { ...A.previewRpc, reportPreview: () => ({ ...A.previewImage, base64: null }) },
  });
  const summary = await slot.findByText(/related note/u);
  expect(local).not.toHaveBeenCalled();
  fireEvent.click(summary);
  await waitFor(() => expect(local).toHaveBeenCalledTimes(1));
  const signal = local.mock.calls[0]![1]!.signal!;
  expect(signal.aborted).toBe(false);
  fireEvent.click(summary);
  await waitFor(() => expect(signal.aborted).toBe(true));
});
test.each([false, true])("return to closed related notes, explicit close %s", async (close) => {
  const { slot, inputsOf } = A.renderCaptainBanner(banner, {
    asks: [{ ...decision, task: "BBP-12" }],
    notes: [
      { ...answer, task: "BBP-12", evidence: [{ token: "pending", id: "file" }] },
      { ...result, task: "BBP-99" },
    ],
    rpc: { ...A.previewRpc, reportPreview: () => new Promise(() => {}) },
  });
  const summary = await slot.findByText(/related note/u);
  fireEvent.click(summary);
  await waitFor(() => expect(inputsOf("reportPreview")).toHaveLength(1));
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
  expect(inputsOf("reportPreview")).toHaveLength(1);
  fireEvent.click(restored);
  await waitFor(() => expect(inputsOf("reportPreview")).toHaveLength(2));
});

const files = (token: string, count = 3) =>
  Array.from({ length: count }, (_, i) => ({ token, id: "file" + i }));

test.each([1, 2])("shared files load once across %i simultaneous grids", async (count) => {
  const evidence = files("same");
  const pending = A.deferred<typeof A.previewImage>();
  const { slot, inputsOf } = A.renderCaptainBanner(banner, {
    asks: [{ ...decision, task: "BBP-12" }],
    notes: [
      { ...answer, task: "BBP-12", evidence },
      { ...result, evidence },
    ].slice(0, count),
    rpc: { ...A.previewRpc, reportPreview: () => pending.promise },
  });
  fireEvent.click(await slot.findByText(/related note/u));
  await waitFor(() => expect(inputsOf("reportPreview").length).toBeGreaterThanOrEqual(3));
  await U.settle(20);
  expect(inputsOf("reportPreview")).toHaveLength(3);
  pending.resolve(A.previewImage);
  await waitFor(() => expect(slot.getAllByAltText(/^Report evidence/u)).toHaveLength(count * 3));
  slot.getAllByAltText(/^Report evidence/u).forEach((img) => fireEvent.load(img));
  expect(
    slot.getAllByLabelText(/^Open evidence/u).every((el) => !el.hasAttribute("disabled")),
  ).toBe(true);
  expect(inputsOf("reportPreview")).toHaveLength(3);
});

test("distinct grids share three slots and refill one slot per completion", async () => {
  const requests = Array.from({ length: 6 }, () => A.deferred<typeof A.previewImage>());
  let next = 0;
  const { slot, inputsOf } = A.renderCaptainBanner(banner, {
    asks: [{ ...decision, task: "BBP-12" }],
    notes: [
      { ...answer, task: "BBP-12", evidence: files("first") },
      { ...result, evidence: files("second") },
    ],
    rpc: { ...A.previewRpc, reportPreview: () => requests[next++]!.promise },
  });
  fireEvent.click(await slot.findByText(/related note/u));
  await waitFor(() => expect(inputsOf("reportPreview")).toHaveLength(3));
  for (const [i, request] of requests.entries()) {
    request.resolve(A.previewImage);
    await waitFor(() => expect(inputsOf("reportPreview")).toHaveLength(Math.min(6, 4 + i)));
    // Requests refill individually, but each grid reveals its three tiles together.
    await waitFor(() =>
      expect(slot.queryAllByAltText(/^Report evidence/u)).toHaveLength(Math.floor((i + 1) / 3) * 3),
    );
  }
});

test("only the last subscriber aborts downloads and releases slots for waiting grids", async () => {
  const local = vi.spyOn(globalThis, "fetch").mockImplementation(() => new Promise(() => {}));
  const mount = (token: string) =>
    A.renderCaptainBanner(banner, {
      notes: [{ ...result, evidence: files(token) }],
      rpc: { ...A.previewRpc, reportPreview: () => ({ ...A.previewImage, base64: null }) },
    });
  const first = mount("shared");
  await waitFor(() => expect(local).toHaveBeenCalledTimes(3));
  const signals = local.mock.calls.map((call) => call[1]!.signal!);
  const second = mount("shared");
  const waiting = mount("other");
  await U.findId(second.slot, "captain-needs-you");
  await U.findId(waiting.slot, "captain-needs-you");
  await U.settle(25);
  first.slot.unmount();
  await U.settle(25);
  expect(signals.every((signal) => !signal.aborted)).toBe(true);
  expect(second.inputsOf("reportPreview")).toEqual([]);
  expect(waiting.inputsOf("reportPreview")).toEqual([]);
  second.slot.unmount();
  await waitFor(() => expect(local).toHaveBeenCalledTimes(6));
  expect(signals.every((signal) => signal.aborted)).toBe(true);
  expect(waiting.inputsOf("reportPreview")).toHaveLength(3);
});
test.each([false, true])(
  "related note returns closed after refusal with cached image %s",
  async (ready) => {
    const request = A.deferred<never>();
    const { slot, inputsOf } = A.renderCaptainBanner(banner, {
      asks: [{ ...decision, task: "BBP-12" }],
      notes: [{ ...answer, task: "BBP-12", evidence: [{ token: "pending", id: "file" }] }],
      rpc: {
        dismiss: () => request.promise,
        ...A.previewRpc,
        reportPreview: () => (ready ? A.previewImage : new Promise(() => {})),
      },
    });
    const summary = await slot.findByText(/related note/u);
    fireEvent.click(summary);
    await waitFor(() => expect(inputsOf("reportPreview")).toHaveLength(1));
    if (ready) fireEvent.load(await slot.findByAltText("Report evidence 1 of 1"));
    const dismiss = Array.from(summary.closest("details")!.querySelectorAll("button")).find(
      (b) => b.textContent === "Dismiss",
    )!;
    fireEvent.click(dismiss);
    await waitFor(() => expect(slot.queryByText(/related note/u)).toBeNull());
    request.reject(new Error("Still open"));
    const restored = await slot.findByText(/related note/u);
    await U.settle(40);
    expect(restored.closest("details")!.open).toBe(false);
    expect(inputsOf("reportPreview")).toHaveLength(1);
    expect(restored.closest("details")!.querySelector("img")).toBeNull();
    fireEvent.click(restored);
    if (ready) await slot.findByAltText("Report evidence 1 of 1");
    await waitFor(() => expect(inputsOf("reportPreview")).toHaveLength(ready ? 1 : 2));
  },
);
test.each([true, false])("adjacent switch with initial settled %s", async (settled) => {
  const pending = A.deferred<typeof A.previewImage>();
  let outstanding = 0;
  const { slot, inputsOf } = A.renderCaptainBanner(banner, {
    notes: [
      { ...answer, task: "BBP-12", evidence: files("a") },
      { ...result, task: "BBP-99", evidence: files("b") },
    ],
    rpc: {
      ...A.previewRpc,
      reportPreview: async () => {
        outstanding++;
        try {
          return await pending.promise;
        } finally {
          outstanding--;
        }
      },
    },
  });
  await waitFor(() => expect(inputsOf("reportPreview")).toHaveLength(3));
  if (settled) {
    pending.resolve(A.previewImage);
    await U.settle(40);
  }
  U.clickBtn(slot, "Next item");
  await U.settle(40);
  expect(outstanding).toBeLessThanOrEqual(3);
  pending.resolve(A.previewImage);
  await waitFor(() => expect(inputsOf("reportPreview")).toHaveLength(6));
});

test("abandoned RPCs release one slot per settlement without updating the new card", async () => {
  const pending = Array.from({ length: 6 }, () => A.deferred<typeof A.previewImage>());
  let next = 0;
  const { slot, inputsOf } = A.renderCaptainBanner(banner, {
    notes: [
      { ...answer, task: "BBP-12", evidence: files("a") },
      { ...result, task: "BBP-99", evidence: files("b") },
    ],
    rpc: { ...A.previewRpc, reportPreview: () => pending[next++]!.promise },
  });
  await waitFor(() => expect(inputsOf("reportPreview")).toHaveLength(3));
  U.clickBtn(slot, "Next item");
  await U.settle(40);
  expect(inputsOf("reportPreview")).toHaveLength(3);
  for (const i of [0, 1, 2]) {
    if (i === 1) pending[i]!.reject(new Error("offline"));
    else pending[i]!.resolve(A.previewImage);
    await waitFor(() => expect(inputsOf("reportPreview")).toHaveLength(4 + i));
    expect(slot.queryByAltText(/^Report evidence/u)).toBeNull();
    expect(inputsOf("reportPreviewResult")).toEqual([]);
  }
  pending.slice(3).forEach((request) => request.resolve(A.previewImage));
  await waitFor(() => expect(slot.getAllByAltText(/^Report evidence/u)).toHaveLength(3));
});

test("cache reset isolates a fresh queue from abandoned RPCs with the same keys", async () => {
  const mount = (pending: Promise<typeof A.previewImage>) =>
    A.renderCaptainBanner(banner, {
      notes: [{ ...result, evidence: files("reset", 4) }],
      rpc: { ...A.previewRpc, reportPreview: () => pending },
    });
  const old = A.deferred<typeof A.previewImage>();
  const first = mount(old.promise);
  await waitFor(() => expect(first.inputsOf("reportPreview")).toHaveLength(3));
  first.slot.unmount();
  clearPreviewCache();
  const fresh = A.deferred<typeof A.previewImage>();
  const second = mount(fresh.promise);
  await waitFor(() => expect(second.inputsOf("reportPreview")).toHaveLength(3));
  old.resolve(A.previewImage);
  await U.settle(40);
  expect(second.inputsOf("reportPreview")).toHaveLength(3);
  expect(second.slot.queryByAltText(/^Report evidence/u)).toBeNull();
  fresh.resolve(A.previewImage);
  await waitFor(() => expect(second.slot.getAllByAltText(/^Report evidence/u)).toHaveLength(4));
});
test("file chips only link local evidence and never send a failed image outcome", async () => {
  const url = "/api/v1/plugins/captain/http/evidence?captainId=c&token=t&id=one";
  const evidence = ["one", "two", "three"].map((id) => ({ token: "t", id }));
  const { slot, inputsOf } = A.renderCaptainBanner(banner, {
    notes: [{ ...result, evidence }],
    rpc: {
      ...A.previewRpc,
      reportPreview: ({ id }: { id: string }) => ({
        kind: "file",
        fileName: id + ".json",
        mime: "application/json",
        size: id === "two" ? null : 4096,
        url: id === "one" ? url : id === "two" ? null : "https://uploads.linear.app/file",
        reason: id === "two" ? "unavailable" : "not-image",
      }),
    },
  });
  expect((await slot.findByText("one.json")).closest("a")?.getAttribute("href")).toBe(url);
  for (const file of ["two.json", "three.json"])
    expect((await slot.findByText(file)).closest("a")).toBeNull();
  expect(inputsOf("reportPreviewResult")).toEqual([]);
});

test("cold mixed evidence appears in one batch without skeletons or reshuffling cached rows", async () => {
  const evidence = ["text", "json", "image"].map((id) => ({ token: "mixed", id }));
  const text = A.deferred<unknown>();
  const file = {
    kind: "file",
    url: null,
    size: null,
    reason: "unavailable",
    mime: "text/plain",
    fileName: "world-18-evidence.txt",
  };
  const mount = (refs: typeof evidence) =>
    A.renderCaptainBanner(banner, {
      notes: [{ ...result, evidence: refs }],
      rpc: {
        ...A.previewRpc,
        reportPreview: ({ id }: { id: string }) =>
          id === "text"
            ? text.promise
            : id === "json"
              ? { ...file, fileName: "world-18-final-pr.json", mime: "application/json" }
              : A.previewImage,
      },
    });
  const { slot, inputsOf } = mount(evidence);
  await waitFor(() => expect(inputsOf("reportPreview")).toHaveLength(3));
  await U.settle(30);
  expect(document.querySelector("[data-captain-skeleton]")).toBeNull();
  expect(slot.queryByText("world-18-final-pr.json")).toBeNull();
  expect(slot.queryByAltText(/Report evidence/u)).toBeNull();
  text.resolve(file);
  const label = await slot.findByText(file.fileName);
  const image = await slot.findByAltText(/Report evidence/u);
  expect(label.parentElement?.parentElement).not.toBe(image.parentElement?.parentElement);
  expect(document.querySelector("[data-captain-skeleton]")).toBeNull();
  fireEvent.load(image);
  expect(await slot.findByText("world-18-final-pr.json")).toBeTruthy();
  slot.unmount();
  const late = A.deferred<typeof file>();
  const warm = A.renderCaptainBanner(banner, {
    notes: [{ ...result, evidence: [{ token: "mixed", id: "new" }, ...evidence] }],
    rpc: { ...A.previewRpc, reportPreview: () => late.promise },
  });
  const row = (await warm.slot.findByText(file.fileName)).parentElement?.parentElement;
  late.resolve({ ...file, fileName: "late.txt" });
  await warm.slot.findByText("late.txt");
  expect(warm.slot.getByText(file.fileName).parentElement?.parentElement).toBe(row);
});
