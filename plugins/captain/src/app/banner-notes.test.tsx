// @vitest-environment jsdom
import { act, cleanup, fireEvent, waitFor, within } from "@testing-library/react";
import { afterEach, expect, test, vi } from "vitest";
import { loadPluginApp, renderSlot } from "@get-bb/plugin-sdk/testing/app";
import { noteExpiresAt, type NoteItem, type NoteKind, type QueueItem } from "../contract/queue.ts";
import { captainContract } from "../contract/rpc.ts";

const app = await loadPluginApp(() => import("./app.tsx"));
const banner = app.composerCustomizations.find((each) => each.id === "needs-you")!.banners![0]!;
const overview = app.tabs.find((each) => each.id === "overview")!;

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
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
const blocker = note("n3", "blocker", "Dev Mac is offline", { since: NOW - 60 * 60_000 });

/** Notes `n1`…`n<count>` as results, oldest first. */
const results = (count: number) =>
  Array.from({ length: count }, (_, index) =>
    note(`n${index + 1}`, "result", `Result ${index + 1}`, {
      since: NOW - (30 - index) * 60_000,
    }),
  );

function rpcFor(asks: QueueItem[], notes: NoteItem[], calls: { method: string; input: unknown }[]) {
  const log =
    <T,>(method: string, result: (input: never) => T) =>
    (input: never) => {
      calls.push({ method, input });
      return result(input);
    };
  const tasks = {
    tasks: [],
    total: 0,
    truncated: false,
    crewError: null,
    unavailable: [],
    owners: "ready" as const,
  };
  return {
    captains: log("captains", () => ({ ids: [CAPTAIN] })),
    asks: log("asks", () => ({ items: asks })),
    crew: log("crew", () => ({ items: [] })),
    notes: log("notes", () => ({ items: notes })),
    activeTasks: log("activeTasks", () => tasks),
    tasks: log("tasks", () => tasks),
    routines: log("routines", () => ({ routines: [] })),
    drive: log("drive", () => ({ total: 0, truncated: false, files: [], folder: null })),
    dismissNote: log("dismissNote", () => ({ dismissedAt: NOW })),
    seeNote: log("seeNote", () => ({ seenAt: NOW })),
    defer: log("defer", () => ({ snoozedUntil: null, skipOrder: null })),
    resolveAsk: log("resolveAsk", () => ({ state: "answered", warnings: [] })),
    shipReview: log("shipReview", () => ({ summary: null, unavailableReason: "none" })),
  };
}

function render(asks: QueueItem[], notes: NoteItem[]) {
  const calls: { method: string; input: unknown }[] = [];
  const slot = renderSlot(banner as never, {} as never, {
    experimental_rpcContract: captainContract,
    composer: { scope: { kind: "thread", threadId: CAPTAIN } },
    experimental_panel: { openTab: () => true },
    rpc: rpcFor(asks, notes, calls) as never,
  });
  return {
    slot,
    of: (method: string) => calls.filter((call) => call.method === method).map((c) => c.input),
  };
}

/** A tab's title, without its age. */
const tabTitle = (tab: HTMLElement) => tab.querySelector("[title]")?.getAttribute("title");
const tabTexts = (slot: ReturnType<typeof render>["slot"]) =>
  slot.getAllByRole("tab").map(tabTitle);
const selectedTab = (slot: ReturnType<typeof render>["slot"]) => {
  const tab = slot
    .getAllByRole("tab")
    .find((each) => each.getAttribute("aria-selected") === "true");
  return tab === undefined ? undefined : tabTitle(tab);
};

test("an answer, a result and a decision show together, notes after the ask", async () => {
  const { slot } = render([decision], [result, answer]);
  await slot.findAllByRole("tab");
  expect(tabTexts(slot)).toEqual([
    "Pick the cache backend",
    "Tasks reads use one index",
    "The share button shipped",
  ]);
  const card = slot.getByTestId("captain-needs-you");
  expect(card.textContent).toContain("1waiting");
  expect(card.textContent).toContain("2updates");
  expect(card.getAttribute("aria-label")).toBe("Needs you, 1 item, 2 updates");
  expect(slot.getByRole("button", { name: "Redis Recommended" })).toBeDefined();
});

test("a blocker counts as waiting and gets the warning icon; answers stay muted", async () => {
  const { slot } = render([decision], [answer, blocker]);
  const card = await slot.findByTestId("captain-needs-you");
  expect(card.textContent).toContain("2waiting");
  expect(card.textContent).toContain("1update");
  expect(card.getAttribute("aria-label")).toBe("Needs you, 2 items, 1 update");
  const panelIcon = () => slot.getByRole("tabpanel").firstElementChild!.getAttribute("class");
  act(() => slot.getByRole("tab", { name: /Dev Mac is offline/u }).click());
  expect(panelIcon()).toContain("text-warning-text");
  act(() => slot.getByRole("tab", { name: /Tasks reads use one index/u }).click());
  expect(panelIcon()).toContain("text-muted-foreground");
});

test("a note shows its line, its detail, Dismiss then Jump to message, and no answer buttons", async () => {
  const { slot } = render([], [answer]);
  const card = await slot.findByTestId("captain-needs-you");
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
  expect(card.textContent).toContain("1update");
  expect(card.textContent).not.toContain("waiting");
});

test("Dismiss keeps its place before the link arrives: a reserved slot, then the task link", async () => {
  const bare = render([], [note("n7", "answer", "No link yet")]);
  const row = (await bare.slot.findByTestId("captain-needs-you")).querySelector(
    "[data-captain-answer-row]",
  )!;
  expect([...row.children].map((child) => child.textContent)).toEqual(["Dismiss", ""]);
  expect(row.lastElementChild?.hasAttribute("data-note-link-slot")).toBe(true);
  cleanup();

  const withTask = render([], [result]);
  const open = await withTask.slot.findByTestId("note-open-task");
  expect(open.textContent).toBe("Open BBP-12");
  expect(open.parentElement?.firstElementChild?.textContent).toBe("Dismiss");
});

test("Dismiss selects the next note, or the one before when it was last, and scrolls it into view", async () => {
  const scrolled: string[] = [];
  Element.prototype.scrollIntoView = function (this: Element) {
    scrolled.push(this.textContent ?? "");
  };
  const { slot, of } = render([decision], results(3));
  await slot.findAllByRole("tab");
  act(() => slot.getByRole("tab", { name: /Result 2/u }).click());
  act(() => slot.getByRole("button", { name: /Dismiss/u }).click());
  await waitFor(() => expect(selectedTab(slot)).toBe("Result 3"));
  expect(scrolled.at(-1)).toContain("Result 3");
  act(() => slot.getByRole("button", { name: /Dismiss/u }).click());
  await waitFor(() => expect(selectedTab(slot)).toBe("Result 1"));
  // The last note gone, the queue falls back to its first item, the ask.
  act(() => slot.getByRole("button", { name: /Dismiss/u }).click());
  await waitFor(() => expect(slot.queryByRole("tab")).toBeNull());
  expect(slot.getByTestId("captain-needs-you").textContent).toContain("Pick the cache backend");
  expect(of("dismissNote")).toEqual([
    { captainId: CAPTAIN, noteId: "n2" },
    { captainId: CAPTAIN, noteId: "n3" },
    { captainId: CAPTAIN, noteId: "n1" },
  ]);
});

test("a note shown on an unfocused window is not seen; selecting its tab sees it once", async () => {
  vi.spyOn(document, "hasFocus").mockReturnValue(false);
  const { slot, of } = render([decision], [answer]);
  await slot.findAllByRole("tab");
  await new Promise((settle) => setTimeout(settle, 20));
  expect(of("seeNote")).toEqual([]);
  const noteTab = slot.getByRole("tab", { name: /Tasks reads/u });
  act(() => noteTab.click());
  await waitFor(() => expect(of("seeNote")).toEqual([{ captainId: CAPTAIN, noteId: "n1" }]));
  act(() => slot.getAllByRole("tab")[0]!.click());
  act(() => noteTab.click());
  await new Promise((settle) => setTimeout(settle, 20));
  expect(of("seeNote")).toHaveLength(1);
});

test("an auto-selected note is not seen until the user acts: More, or focus on a focused window", async () => {
  const hasFocus = vi.spyOn(document, "hasFocus").mockReturnValue(false);
  const { slot, of } = render([], [answer]);
  const card = await slot.findByTestId("captain-needs-you");
  await new Promise((settle) => setTimeout(settle, 20));
  expect(of("seeNote")).toEqual([]);

  // Opening the detail is reading it.
  const toggle = card.querySelector("[data-detail-box]")!.parentElement!.nextElementSibling!;
  expect(toggle.textContent).toBe("More");
  fireEvent.click(toggle);
  await waitFor(() => expect(of("seeNote")).toHaveLength(1));
  cleanup();

  hasFocus.mockReturnValue(true);
  const second = render([], [note("n5", "result", "Focused")]);
  const frame = await second.slot.findByTestId("captain-needs-you");
  expect(second.of("seeNote")).toEqual([]);
  act(() => frame.focus());
  await waitFor(() => expect(second.of("seeNote")).toEqual([{ captainId: CAPTAIN, noteId: "n5" }]));
});

test("past three notes the rest collapse into +N more beside the counts, and Show less collapses them", async () => {
  const { slot } = render([decision], results(5));
  await slot.findAllByRole("tab");
  expect(slot.getAllByRole("tab")).toHaveLength(4);
  const more = slot.getByTestId("captain-more-notes");
  expect(more.textContent).toBe("+2 more");
  // Outside the scrolling strip, so it is always in view.
  expect(slot.getByRole("tablist").contains(more)).toBe(false);
  act(() => more.click());
  expect(slot.getAllByRole("tab")).toHaveLength(6);
  expect(slot.getByTestId("captain-more-notes").textContent).toBe("Show less");
  act(() => slot.getByTestId("captain-more-notes").click());
  expect(slot.getAllByRole("tab")).toHaveLength(4);
});

test("Show less goes away, and the strip collapses again, once notes drop to the limit", async () => {
  const { slot } = render([decision], results(4));
  await slot.findAllByRole("tab");
  act(() => slot.getByTestId("captain-more-notes").click());
  expect(slot.getAllByRole("tab")).toHaveLength(5);
  act(() => slot.getByRole("tab", { name: /Result 4/u }).click());
  act(() => slot.getByRole("button", { name: /Dismiss/u }).click());
  await waitFor(() => expect(slot.getAllByRole("tab")).toHaveLength(4));
  expect(slot.queryByTestId("captain-more-notes")).toBeNull();
});

test("L and S defer an ask but do nothing on a note: notes are dismissed, not deferred", async () => {
  const keys = async (slot: ReturnType<typeof render>["slot"]) => {
    const card = await slot.findByTestId("captain-needs-you");
    fireEvent.focus(card);
    card.focus();
    fireEvent.keyDown(card, { key: "l" });
    await new Promise((settle) => setTimeout(settle, 20));
  };
  const onAsk = render([decision], []);
  await keys(onAsk.slot);
  expect(onAsk.of("defer")).toEqual([{ captainId: CAPTAIN, key: "ask:a1", action: "later" }]);
  cleanup();

  const onNote = render([], [answer, result]);
  await keys(onNote.slot);
  const card = onNote.slot.getByTestId("captain-needs-you");
  fireEvent.keyDown(card, { key: "s" });
  await new Promise((settle) => setTimeout(settle, 20));
  expect(onNote.of("defer")).toEqual([]);
});

test("an expired answer is not shown", async () => {
  const old = note("n9", "answer", "Old answer", { since: NOW - 2 * 86_400_000 });
  const { slot } = render([decision], [old]);
  await slot.findByTestId("captain-needs-you");
  expect(slot.queryByText("Old answer")).toBeNull();
  expect(slot.queryByRole("tab")).toBeNull();
});

test("the Overview's Needs you counts blockers with the asks, as the banner does", async () => {
  const calls: { method: string; input: unknown }[] = [];
  const slot = renderSlot(overview as never, { threadId: CAPTAIN, environment: null } as never, {
    experimental_rpcContract: captainContract,
    pluginId: "captain",
    rpc: rpcFor([decision], [answer, blocker], calls) as never,
  });
  const section = await slot.findByTestId("captain-overview");
  await waitFor(() => expect(section.textContent).toContain("Dev Mac is offline"));
  expect(section.textContent).toContain("Pick the cache backend");
  expect(section.textContent).not.toContain("Tasks reads use one index");
  act(() => slot.getByRole("button", { name: /Dev Mac is offline/u }).click());
  act(() => slot.getByRole("button", { name: /Dismiss/u }).click());
  await waitFor(() =>
    expect(calls.filter((call) => call.method === "dismissNote").map((c) => c.input)).toEqual([
      { captainId: CAPTAIN, noteId: "n3" },
    ]),
  );
});
