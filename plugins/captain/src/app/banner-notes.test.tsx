// @vitest-environment jsdom
import { act, cleanup, fireEvent, waitFor } from "@testing-library/react";
import { afterEach, expect, test } from "vitest";
import { loadPluginApp, renderSlot } from "@get-bb/plugin-sdk/testing/app";
import { noteExpiresAt, type NoteItem, type NoteKind, type QueueItem } from "../contract/queue.ts";
import { captainContract } from "../contract/rpc.ts";

const app = await loadPluginApp(() => import("./app.tsx"));
const banner = app.composerCustomizations.find((each) => each.id === "needs-you")!.banners![0]!;

afterEach(() => {
  cleanup();
  window.localStorage.clear();
});

const CAPTAIN = "thr_captain";
const NOW = Date.now();

const decision: QueueItem = {
  kind: "ask",
  key: "ask:a1",
  id: "a1",
  askKind: "decision",
  text: "Pick the cache backend",
  detail: "Builds re-download deps.",
  options: ["Redis", "SQLite"],
  task: "PLUG-8",
  since: NOW - 40 * 60_000,
  answer: null,
  snoozedUntil: null,
  skipOrder: null,
};

function note(id: string, kind: NoteKind, text: string, extra: Partial<NoteItem> = {}): NoteItem {
  const since = extra.since ?? NOW - 5 * 60_000;
  return {
    kind: "note",
    key: `note:${id}`,
    id,
    noteKind: kind,
    text,
    detail: "",
    task: null,
    since,
    messageSeq: null,
    captainProjectId: "proj_cap",
    seenAt: null,
    expiresAt: noteExpiresAt(kind, since, null),
    snoozedUntil: null,
    skipOrder: null,
    ...extra,
  };
}

const answer = note("n1", "answer", "Tasks reads use one index", {
  detail: "The Overview and the banner share **one** crew read.",
  messageSeq: 42,
});
const result = note("n2", "result", "The share button shipped", { task: "BBP-12" });

function render(asks: QueueItem[], notes: NoteItem[]) {
  const calls: { method: string; input: unknown }[] = [];
  const log =
    <T,>(method: string, result: (input: never) => T) =>
    (input: never) => {
      calls.push({ method, input });
      return result(input);
    };
  const slot = renderSlot(banner as never, {} as never, {
    experimental_rpcContract: captainContract,
    composer: { scope: { kind: "thread", threadId: CAPTAIN } },
    experimental_panel: { openTab: () => true },
    rpc: {
      captains: log("captains", () => ({ ids: [CAPTAIN] })),
      asks: log("asks", () => ({ items: asks })),
      crew: log("crew", () => ({ items: [] })),
      notes: log("notes", () => ({ items: notes })),
      activeTasks: log("activeTasks", () => ({
        tasks: [],
        total: 0,
        truncated: false,
        crewError: null,
        unavailable: [],
        owners: "ready" as const,
      })),
      dismissNote: log("dismissNote", () => ({ dismissedAt: NOW })),
      seeNote: log("seeNote", () => ({ seenAt: NOW })),
      defer: log("defer", () => ({ snoozedUntil: null, skipOrder: null })),
      resolveAsk: log("resolveAsk", () => ({ state: "answered", warnings: [] })),
      shipReview: log("shipReview", () => ({ summary: null, unavailableReason: "none" })),
    } as never,
  });
  return { slot, of: (method: string) => calls.filter((call) => call.method === method) };
}

test("an answer, a result and a decision show together, notes after the ask", async () => {
  const { slot } = render([decision], [result, answer]);
  const tabs = await slot.findAllByRole("tab");
  expect(tabs.map((tab) => tab.textContent?.replace(/\d+m$/u, ""))).toEqual([
    "Pick the cache backend",
    "Tasks reads use one index",
    "The share button shipped",
  ]);
  const card = slot.getByTestId("captain-needs-you");
  expect(card.textContent).toContain("1waiting");
  expect(card.textContent).toContain("2updates");
  // The decision is on show first, with its buttons.
  expect(slot.getByRole("button", { name: "Redis Recommended" })).toBeDefined();
});

test("a note shows its line, its detail, Jump to message and Dismiss, and no answer buttons", async () => {
  const { slot } = render([], [answer]);
  const card = await slot.findByTestId("captain-needs-you");
  expect(card.textContent).toContain("Tasks reads use one index");
  expect(card.textContent).toContain("share");
  const jump = slot.getByTestId("note-jump-to-message");
  expect(jump.textContent).toBe("Jump to message");
  expect(jump.getAttribute("href")).toBe("/projects/proj_cap/threads/thr_captain#msg=42");
  expect(slot.getByRole("button", { name: /Dismiss/u })).toBeDefined();
  expect(slot.queryByRole("button", { name: /Remind me later/u })).toBeNull();
  expect(slot.queryByRole("button", { name: /Other/u })).toBeNull();
  expect(card.textContent).toContain("1update");
  expect(card.textContent).not.toContain("waiting");
});

test("a note with no message yet links to its task instead", async () => {
  const { slot } = render([], [result]);
  const open = await slot.findByTestId("note-open-task");
  expect(open.textContent).toBe("Open BBP-12");
  expect(slot.queryByTestId("note-jump-to-message")).toBeNull();
});

test("Dismiss sends dismissNote and the note leaves at once", async () => {
  const { slot, of } = render([decision], [answer]);
  const tabs = await slot.findAllByRole("tab");
  act(() => tabs[1]!.click());
  act(() => slot.getByRole("button", { name: /Dismiss/u }).click());
  await waitFor(() =>
    expect(of("dismissNote").map(({ input }) => input)).toEqual([
      { captainId: CAPTAIN, noteId: "n1" },
    ]),
  );
  await waitFor(() => expect(slot.queryByRole("tab")).toBeNull());
  expect(slot.getByTestId("captain-needs-you").textContent).toContain("Pick the cache backend");
});

test("opening a note tells the server once that the user saw it", async () => {
  const { slot, of } = render([decision], [answer]);
  const tabs = await slot.findAllByRole("tab");
  expect(of("seeNote")).toEqual([]);
  act(() => tabs[1]!.click());
  await waitFor(() =>
    expect(of("seeNote").map(({ input }) => input)).toEqual([{ captainId: CAPTAIN, noteId: "n1" }]),
  );
  act(() => tabs[0]!.click());
  act(() => tabs[1]!.click());
  await new Promise((settle) => setTimeout(settle, 20));
  expect(of("seeNote")).toHaveLength(1);
});

test("past three notes the rest collapse into +N more, which shows them", async () => {
  const notes = [1, 2, 3, 4, 5].map((n) =>
    note(`n${n}`, "result", `Result ${n}`, { since: NOW - (10 - n) * 60_000 }),
  );
  const { slot } = render([decision], notes);
  const tabs = await slot.findAllByRole("tab");
  expect(tabs).toHaveLength(4);
  const more = slot.getByTestId("captain-more-notes");
  expect(more.textContent).toBe("+2 more");
  act(() => more.click());
  expect(slot.getAllByRole("tab")).toHaveLength(6);
  expect(slot.queryByTestId("captain-more-notes")).toBeNull();
});

test("L and S do nothing on a note: notes are dismissed, not deferred", async () => {
  const { slot, of } = render([], [answer, result]);
  const card = await slot.findByTestId("captain-needs-you");
  card.focus();
  fireEvent.keyDown(card, { key: "l" });
  fireEvent.keyDown(card, { key: "s" });
  await new Promise((settle) => setTimeout(settle, 20));
  expect(of("defer")).toEqual([]);
});

test("an expired answer is not shown", async () => {
  const old = note("n9", "answer", "Old answer", { since: NOW - 2 * 86_400_000 });
  const { slot } = render([decision], [old]);
  await slot.findByTestId("captain-needs-you");
  expect(slot.queryByText("Old answer")).toBeNull();
  expect(slot.queryByRole("tab")).toBeNull();
});
