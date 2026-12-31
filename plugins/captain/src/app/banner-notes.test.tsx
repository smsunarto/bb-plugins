// @vitest-environment jsdom
import { act, cleanup, fireEvent, waitFor, within } from "@testing-library/react";
import { afterEach, expect, test, vi } from "vite-plus/test";
import type { NoteItem, NoteKind, QueueItem } from "../contract/queue.ts";
import { notesTag } from "../contract/rpc.ts";
import * as A from "../../test/app-fixtures.ts";

const { CAPTAIN, ui: U } = A;
const { banner, overview } = await A.loadCaptainSlots();

afterEach(() => {
  A.cleanupBannerTest();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const NOW = Date.now();
const decision: QueueItem = A.makeAsk({
  detail: "Builds re-download deps.",
  since: NOW - 40 * 60_000,
});
const note = (id: string, noteKind: NoteKind, text: string, extra: Partial<NoteItem> = {}) =>
  A.makeNote({ id, noteKind, text, since: extra.since ?? NOW - 5 * 60_000, ...extra });

const answer = note("n1", "answer", "Tasks reads use one index", {
  detail: "The Overview and the banner share **one** crew read.",
  messageSeq: 42,
});
const result = note("n2", "result", "The share button shipped", { task: "BBP-12" });
const blocker = note("n3", "blocker", "Dev Mac is offline", {
  detail: "Its lid is closed.",
  since: NOW - 60 * 60_000,
});
const MESSAGE = "/projects/proj_cap/threads/thr_captain#msg=42";
const SEEN_N1 = [{ captainId: CAPTAIN, noteIds: ["n1"] }];

const dismissRpc = (notes: NoteItem[]) => ({
  dismiss: ({ key }: { key: string }) => {
    const i = notes.findIndex((each) => each.key === key);
    if (i !== -1) notes.splice(i, 1);
    return { dismissedAt: NOW };
  },
});

async function render(asks: QueueItem[], notes: NoteItem[]) {
  const view = A.renderCaptainBanner(banner, {
    asks,
    notes: () => [...notes],
    rpc: dismissRpc(notes) as never,
  });
  return { ...view, card: await U.findId(view.slot, "captain-needs-you") };
}
type View = Awaited<ReturnType<typeof render>>;

const tabs = ({ slot }: View) => slot.getAllByRole("tab").map((tab) => tab.textContent);
const rows = ({ card }: View) =>
  [...card.querySelectorAll("[data-captain-item]")].map((row) => U.attr(row, "data-captain-item"));
const showUpdates = ({ slot }: View) => U.pickTab(slot, /^Updates/u);
/** The notes read again, after the server's list changed. */
const refresh = ({ slot }: View) => slot.experimental_invalidateRpc([notesTag(CAPTAIN)]);

test("a question and a blocker need the user; an answer and a result are updates", async () => {
  const view = await render([decision], [result, answer, blocker]);
  expect(tabs(view)).toEqual(["Needs you2", "Updates2"]);
  expect(U.attr(view.card, "aria-label")).toBe("Captain: 2 needs you, 2 updates");
  expect(rows(view)).toEqual([decision.key, blocker.key]);
  showUpdates(view);
  expect(rows(view)).toEqual([answer.key, result.key]);
  // Neither opens by itself. Each has a Dismiss of its own, and no one press clears them all.
  expect(U.openKey()).toBeNull();
  expect(within(view.card).getAllByRole("button", { name: /Dismiss/u })).toEqual(
    [answer, result].map(({ key }) => U.dismissBtn(key)),
  );
});

test("an opened update shows its text and only the link to its message", async () => {
  const view = await render([], [answer]);
  U.noText(view.card, "The Overview and the banner share");
  U.toggleRow(answer.key);
  const row = U.row(answer.key);
  U.hasText(row, "Tasks reads use one index", "The Overview and the banner share");
  expect(U.answerNames(row)).toEqual(["Open message", "Dismiss"]);
  expect(U.attr(U.byId(row, "note-jump-to-message"), "href")).toBe(MESSAGE);
  U.noBtns(row, /Remind me later/u, /Other/u);
});

test("until its message is known an update links its task, and one with neither has Dismiss alone", async () => {
  const view = await render([], [result, note("n7", "answer", "No link yet")]);
  U.toggleRow(result.key);
  expect(U.answerNames()).toEqual(["Open BBP-12", "Dismiss"]);
  expect(U.byId(view.slot, "note-open-task")).toBeDefined();
  U.toggleRow("note:n7");
  expect(U.openKey()).toBe("note:n7");
  expect(U.answerNames()).toEqual(["Dismiss"]);
});

test("a blocker takes Dismiss, and the question left alone then opens by itself", async () => {
  const blockers = [{ ...blocker, messageSeq: 42 }, note("n4", "blocker", "Expo is signed out")];
  const view = await render([decision], [...blockers]);
  U.toggleRow(blocker.key);
  expect(U.answerNames()).toEqual(["Open message", "Dismiss"]);
  U.dismiss(blocker.key);
  await waitFor(() => expect(rows(view)).toEqual([decision.key, "note:n4"]));
  // Two are left, so nothing opens on its own.
  expect(U.openKey()).toBeNull();
  U.toggleRow("note:n4");
  U.dismiss("note:n4");
  await waitFor(() => expect(U.openKey()).toBe(decision.key));
  expect(view.inputsOf("dismiss")).toEqual([
    { captainId: CAPTAIN, key: "note:n3" },
    { captainId: CAPTAIN, key: "note:n4" },
  ]);
  // A blocker waits for the user to act, so opening it starts no countdown.
  expect(view.inputsOf("seeNote")).toEqual([]);
});

test("an update is seen once, when its row is opened", async () => {
  const view = await render([decision], [answer]);
  showUpdates(view);
  vi.spyOn(document, "hasFocus").mockReturnValue(true);
  act(() => view.card.focus());
  await U.settle(20);
  expect(view.inputsOf("seeNote")).toEqual([]);
  U.toggleRow(answer.key);
  await U.rpcInputs(view.inputsOf, "seeNote", SEEN_N1);
  // Closed, opened again and followed, it is still seen once.
  U.toggleRow(answer.key);
  expect(U.openKey()).toBeNull();
  U.toggleRow(answer.key);
  const link = U.byId(view.card, "note-jump-to-message");
  link.addEventListener("click", (event) => event.preventDefault());
  fireEvent.click(link);
  await U.settle(20);
  expect(view.inputsOf("seeNote")).toEqual(SEEN_N1);
});

/** An update left open by the last visit, so it is on show with no press of the user's. */
async function renderLeftOpen() {
  window.sessionStorage.setItem(`captain.banner.selected.${CAPTAIN}`, answer.key);
  const view = await render([], [answer]);
  expect(U.openKey()).toBe(answer.key);
  act(() => view.card.focus());
  await U.settle(20);
  expect(view.inputsOf("seeNote")).toEqual([]);
  return view;
}

test("an update still open from before is seen when its link is followed", async () => {
  const { card, inputsOf } = await renderLeftOpen();
  const link = U.byId(card, "note-jump-to-message");
  link.addEventListener("click", (event) => event.preventDefault());
  fireEvent.click(link);
  await U.rpcInputs(inputsOf, "seeNote", SEEN_N1);
});

test("an update still open from before is seen when its long text is opened whole", async () => {
  const sizes = A.mockResizeObserver();
  vi.spyOn(HTMLElement.prototype, "scrollHeight", "get").mockReturnValue(900);
  const { card, inputsOf } = await renderLeftOpen();
  sizes.notify();
  U.clickBtn(card, "Show more");
  await U.rpcInputs(inputsOf, "seeNote", SEEN_N1);
  expect(U.expanded(U.btn(card, "Show less"))).toBe("true");
});

test.each([
  ["Dismiss", () => U.dismiss(decision.key), "dismiss"],
  ["Remind me later", () => U.pickLater(U.row(decision.key), /^In 1 hour/u), "defer"],
] as const)(
  "%s on the last question shows the updates, and marks none seen",
  async (_name, press, method) => {
    const asks = [decision];
    const view = A.renderCaptainBanner(banner, {
      asks: () => [...asks],
      notes: [answer],
      rpc: {
        dismiss: () => (asks.pop(), { dismissedAt: NOW }),
        defer: () => (asks.pop(), { snoozedUntil: null, skipOrder: null }),
      },
    });
    const card = await U.findId(view.slot, "captain-needs-you");
    press();
    await waitFor(() => expect(tabs({ ...view, card })).toEqual(["Updates1"]));
    expect(rows({ ...view, card })).toEqual([answer.key]);
    expect(U.openKey()).toBeNull();
    await U.settle(20);
    expect(view.inputsOf(method)).toHaveLength(1);
    expect(view.inputsOf("seeNote")).toEqual([]);
  },
);

test("the update being read is still on show after the pane mounts again", async () => {
  const first = await render([decision], [answer]);
  showUpdates(first);
  U.toggleRow(answer.key);
  first.slot.unmount();
  const again = await render([decision], [answer]);
  expect(U.openKey()).toBe(answer.key);
  U.hasText(U.row(answer.key), "The Overview and the banner share");
  // The question is a tab away.
  expect(tabs(again)).toEqual(["Needs you1", "Updates1"]);
});

test("a new update joins the list and leaves the open one open", async () => {
  const notes = Array.from({ length: 5 }, (_, i) =>
    note(`n${i + 1}`, "result", `Result ${i + 1}`, { since: NOW - (30 - i) * 60_000 }),
  );
  const view = await render([decision], notes);
  showUpdates(view);
  U.toggleRow("note:n5");
  notes.push(note("n6", "result", "Result 6"));
  await refresh(view);
  await waitFor(() => expect(tabs(view)).toEqual(["Needs you1", "Updates6"]));
  expect(rows(view)).toEqual([1, 2, 3, 4, 5, 6].map((n) => `note:n${n}`));
  expect(U.openKey()).toBe("note:n5");
});

test("an expired answer is not listed", async () => {
  const old = note("n9", "answer", "Old answer", { since: NOW - 2 * 86_400_000 });
  const view = await render([decision], [old]);
  expect(tabs(view)).toEqual(["Needs you1"]);
  U.noText(view.card, "Old answer");
});

test("the Overview's Needs you counts blockers with the asks, as the banner does", async () => {
  const notes = [answer, blocker];
  const slot = A.renderCaptainOverview(overview, {
    rpc: {
      ...A.buildBannerRpc({}),
      ...A.EMPTY_OVERVIEW_RPC,
      asks: () => ({ items: [decision] }),
      notes: () => ({ items: [...notes] }),
      ...dismissRpc(notes),
    } as never,
  });
  const section = await U.findId(slot, "captain-overview");
  await waitFor(() => U.hasText(section, "Dev Mac is offline"));
  U.hasText(section, "Pick the cache backend");
  U.noText(section, "Tasks reads use one index");
  U.clickBtn(slot, /Dev Mac is offline/u);
  // Its link is not known yet: Dismiss already stands where it will stay.
  const row = U.byId(slot, "captain-overview-answer").querySelector("[data-captain-answer-row]")!;
  expect([...row.children].map((child) => child.textContent)).toEqual(["Dismiss", ""]);
  expect(row.lastElementChild?.hasAttribute("data-note-link-slot")).toBe(true);
  U.clickBtn(slot, /^Dismiss/u);
  await U.expectRpc(slot, "dismiss", [{ captainId: CAPTAIN, key: "note:n3" }]);
});

const TASK = "BBP-12";
const asked: QueueItem = { ...decision, task: TASK };
const related = { ...blocker, task: TASK, messageSeq: 42 };
const summaryIn = (key: string) => U.row(key).querySelector("details > summary")!;
const noRelatedText = () => expect(U.row(asked.key).textContent).not.toContain(related.detail);

test("a blocker on a question's task folds under it, with its text, images and link", async () => {
  const { card, inputsOf } = await render([asked], [{ ...related, detail: A.itemImage("1") }]);
  const summary = summaryIn(asked.key);
  U.hasText(summary, "1 related note");
  expect(U.attr(card, "aria-label")).toBe("Captain: 1 needs you");
  U.noText(card, related.text);
  expect(U.queryId(card, "note-jump-to-message")).toBeNull();
  fireEvent.click(summary);
  await waitFor(() => U.hasText(card, related.text));
  expect(card.querySelector("img")?.alt).toBe("Shot 1");
  expect(U.attr(U.byId(card, "note-jump-to-message"), "href")).toBe(MESSAGE);
  fireEvent.click(summary);
  await waitFor(() => expect(U.queryId(card, "note-jump-to-message")).toBeNull());
  expect(inputsOf("seeNote")).toEqual([]);
});

test.each([
  ["question", asked, "2 options"],
  ["paused crew thread", A.makeBlocked({ task: TASK }), "Approval"],
] as const)("a closed %s says that a blocker is folded into it", async (_name, item, fact) => {
  const other = { ...decision, id: "a2", key: "ask:a2", task: "BBP-99" } as QueueItem;
  const render = (notes: NoteItem[]) =>
    A.renderCaptainBanner(banner, {
      asks: item.kind === "ask" ? [item, other] : [other],
      crew: item.kind === "blocked" ? [item] : [],
      notes,
    }).slot;
  await U.findId(render([]), "captain-needs-you");
  U.hasText(U.row(item.key), fact);
  cleanup();

  const slot = render([related]);
  await U.findId(slot, "captain-needs-you");
  expect(U.openKey()).toBeNull();
  U.noText(U.row(item.key), fact);
  const said = within(U.row(item.key)).getByText("Blocker");
  U.tokens(said, "text-warning-text");
  // Only the row it is folded into says so.
  U.noText(U.row(other.key), "Blocker");
});

test("in the Overview, opening a question's related answer marks it seen once", async () => {
  const slot = A.renderCaptainOverview(overview, {
    rpc: {
      ...A.buildBannerRpc({}),
      ...A.EMPTY_OVERVIEW_RPC,
      asks: () => ({ items: [asked] }),
      notes: () => ({ items: [{ ...answer, task: TASK }] }),
    } as never,
  });
  const summary = await slot.findByText(/related note/u);
  expect(U.inputsOf(slot, "seeNote")).toEqual([]);
  fireEvent.click(summary);
  await U.expectRpc(slot, "seeNote", SEEN_N1);
  await waitFor(() => expect(U.queryId(slot, "note-jump-to-message")).not.toBeNull());
  fireEvent.click(summary);
  await waitFor(() => expect(U.queryId(slot, "note-jump-to-message")).toBeNull());
  fireEvent.click(summary);
  await waitFor(() => expect(U.queryId(slot, "note-jump-to-message")).not.toBeNull());
  expect(U.inputsOf(slot, "seeNote")).toEqual(SEEN_N1);
});

test.each([
  ["left open", false],
  ["closed first", true],
] as const)(
  "related notes %s are closed when their question is opened again",
  async (_name, close) => {
    const other = { ...decision, id: "a2", key: "ask:a2", task: "BBP-99" } as QueueItem;
    const { card } = await render([asked, other], [related]);
    U.toggleRow(asked.key);
    fireEvent.click(summaryIn(asked.key));
    await waitFor(() => U.hasText(card, related.detail));
    if (close) {
      fireEvent.click(summaryIn(asked.key));
      await waitFor(noRelatedText);
    }
    U.toggleRow(other.key);
    U.noText(card, "related note");
    U.toggleRow(asked.key);
    await U.settle(30);
    expect(summaryIn(asked.key).closest("details")!.open).toBe(false);
    noRelatedText();
    fireEvent.click(summaryIn(asked.key));
    await waitFor(() => U.hasText(card, related.detail));
  },
);

test("a related note comes back closed when its Dismiss is refused, with the reason", async () => {
  const request = A.deferred<never>();
  const { slot } = A.renderCaptainBanner(banner, {
    asks: [asked],
    notes: [related],
    rpc: { dismiss: () => request.promise },
  });
  const card = await U.findId(slot, "captain-needs-you");
  fireEvent.click(summaryIn(asked.key));
  await waitFor(() => U.hasText(card, related.detail));
  fireEvent.click(
    [...summaryIn(asked.key).closest("details")!.querySelectorAll("button")].find(
      (button) => button.textContent === "Dismiss",
    )!,
  );
  await waitFor(() => U.noText(card, "related note"));
  request.reject(new Error("Still open"));
  await waitFor(() => U.hasText(card, "related note", "Still open"));
  await U.settle(40);
  expect(summaryIn(asked.key).closest("details")!.open).toBe(false);
  noRelatedText();
  fireEvent.click(summaryIn(asked.key));
  await waitFor(() => U.hasText(card, related.detail));
});
