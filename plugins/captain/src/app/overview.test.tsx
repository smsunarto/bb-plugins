// @vitest-environment jsdom
import { act, cleanup, fireEvent, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, test } from "vite-plus/test";
import type { AskItem, QueueItem } from "../contract/queue.ts";
import { asksTag, crewTag, type CaptainTaskItem, type DriveFileItem } from "../contract/rpc.ts";
import { resetDraftCache } from "./other-drafts.ts";
import { revealSnoozed } from "./snooze.tsx";
import * as A from "../../test/app-fixtures.ts";

const { CAPTAIN, makeCrew: crew, ui: U } = A;
const { banner, overview: tab } = await A.loadCaptainSlots();
const useVisible = tab.useVisible as (props: { threadId: string; environment: null }) => boolean;

beforeEach(() => (window.localStorage.clear(), resetDraftCache()));
afterEach(cleanup);

const NOW = Date.now();
const ask = (o: Partial<AskItem> = {}): AskItem =>
  A.makeAsk({
    detail: "Builds re-download deps.",
    task: "BBP-43",
    since: NOW - 3 * 86_400_000,
    ...o,
  });
const decision: QueueItem = ask();
const ship: QueueItem = ask({
  id: "a2",
  askKind: "ship",
  text: "Ship the sidebar fix",
  options: ["Ship it", "Hold"],
  task: "BBP-44",
});
const task = (o: Partial<CaptainTaskItem> = {}): CaptainTaskItem =>
  A.makeTaskItem({ updatedAt: NOW - 3 * 86_400_000, ...o });
const tRow = (
  key: string,
  title: string,
  c: CaptainTaskItem["crew"],
  extra?: Partial<CaptainTaskItem>,
) => task({ key, title, crew: c, ...extra });
const reportedCrew = (role: "Implement" | "Review", threadId: string) =>
  crew("idle", role, threadId, { since: NOW - 600_000, reportedAt: NOW - 600_000 });
const file = (path: string): DriveFileItem => A.makeDriveFile(path, undefined, { modifiedAt: NOW });
const snoozed = (item: QueueItem = decision, hours = 1): QueueItem => ({
  ...item,
  snoozedUntil: NOW + hours * 3_600_000,
});

type State = {
  asks: QueueItem[];
  tasks: CaptainTaskItem[];
  /** More open tasks than were read. */
  tasksTruncated?: boolean;
  /** Every open task read, when more than the rows. */
  tasksTotal?: number;
  crewError?: string | null;
  /** Repos whose tasks could not be read. */
  unavailable?: string[];
  files: DriveFileItem[];
  /** Every file in the Drive, when more than the cards. */
  total?: number;
  truncated?: boolean;
  /** Reads that fail while set. */
  failing?: Set<string>;
  /** The crew read's rows: paused crew and health. */
  crew?: QueueItem[];
  notes?: QueueItem[];
  waiting?: Promise<{ items: QueueItem[] }>;
  resolveAsk?: (input: unknown) => unknown;
  dismiss?: () => unknown;
  continueCrew?: () => unknown;
};

function render(
  state: Partial<State> = {},
  options: Omit<Parameters<typeof A.renderCaptainOverview>[1], "rpc"> = {},
) {
  const read =
    <T,>(name: string, fn: () => T) =>
    () => {
      if (state.failing?.has(name)) throw new Error(`${name} unavailable`);
      return fn();
    };
  const slot = A.renderCaptainOverview(tab, {
    ...options,
    rpc: {
      captains: () => ({ ids: [CAPTAIN] }),
      asks: read("asks", () => ({ items: state.asks ?? [] })),
      tasks: read("tasks", () => {
        const tasks = state.tasks ?? [];
        return {
          tasks,
          total: state.tasksTotal ?? tasks.length,
          truncated: state.tasksTruncated ?? false,
          crewError: state.crewError ?? null,
          unavailable: state.unavailable ?? [],
        };
      }),
      routines: read("routines", () => ({ routines: [], serverTimezone: "UTC" })),
      drive: read("drive", () => {
        const files = state.files ?? [];
        return {
          total: state.total ?? files.length,
          truncated: state.truncated ?? false,
          files,
          folder: { hostId: "host_server", path: "/storage/thr_captain" },
        };
      }),
      resolveAsk: (arg: unknown) => state.resolveAsk?.(arg) ?? { state: "answered", warnings: [] },
      moveSteps: (arg: { at: number; mark?: { index: number; outcome: unknown } }) => ({
        progress: { at: arg.at, outcomes: [arg.mark?.index === 0 ? arg.mark.outcome : null, null] },
      }),
      dismiss: () => state.dismiss?.() ?? { dismissedAt: NOW },
      crew: read("crew", () => state.waiting ?? { items: state.crew ?? [] }),
      seeNote: () => ({ seen: 1 }),
      continueCrew: () => state.continueCrew?.() ?? { state: "continued" },
      notes: read("notes", () => ({ items: state.notes ?? [] })),
      defer: () => ({ snoozedUntil: null, skipOrder: null }),
    },
  });
  const section = (name: string) => slot.findByRole("region", { name });
  const sec = async (name: string) => {
    const el = await section(name);
    return { el, q: within(el) };
  };
  const invalidate = (...tags: string[]) => slot.behavior.experimental_invalidateRpc(tags);
  const expectRpc = (method: string, expected: unknown[]) => U.expectRpc(slot, method, expected);
  const openAsk = async (name: RegExp) => (
    await U.clickFound(slot, name),
    U.findId(slot, "captain-overview-answer")
  );
  const expectClosed = () =>
    waitFor(() => expect(U.queryId(slot, "captain-overview-answer")).toBeNull());
  return { slot, state, section, sec, invalidate, expectRpc, openAsk, expectClosed };
}

const seeded: State = {
  asks: [decision, ship],
  tasks: [
    tRow("BBP-54", "Fix the sidebar", crew("working", "Review", "thr_busy"), {
      status: "in_review",
      ready: true,
    }),
    task(),
    tRow("BBP-53", "Cache the builds", null, { status: "todo" }),
  ],
  files: [file("CAPTAIN.md"), file("CREW.md"), file("briefs/BBP-43.md")],
};

const sectionToggle = (sec: HTMLElement, name: string) =>
  within(sec).getAllByRole("button", { name: new RegExp(name, "u") })[0]!;
const tasksExpanded = async (opts?: Parameters<typeof render>[1]) =>
  U.expanded(sectionToggle(await render(seeded, opts).section("Tasks"), "Tasks"));
const openOther = (answer: HTMLElement) => (
  U.clickBtn(answer, "Other…"),
  within(answer).getByRole("textbox", { name: "Your answer" }) as HTMLInputElement
);

/** A tab whose asks and answer replies a test controls. */
const answering = (rpc: { asks: () => QueueItem[]; resolveAsk?: (input: unknown) => unknown }) =>
  render(
    {
      get asks() {
        return rpc.asks();
      },
      resolveAsk: rpc.resolveAsk,
    },
    { pluginId: null },
  );

/** Leave no ask open for the next test: the open ask outlives a remount on purpose. */
async function closeOpenAsk() {
  cleanup();
  const row = await U.findBtn(
    answering({ asks: () => [decision] }).slot,
    /Pick the cache backend/u,
  );
  if (U.expanded(row) === "true") fireEvent.click(row);
}

test("the tab shows only on a live Captain's thread", async () => {
  const Probe = ({ threadId }: { threadId: string }) => (
    <span data-testid="visible">{String(useVisible({ threadId, environment: null }))}</span>
  );
  const rpc = { captains: () => ({ ids: [CAPTAIN] }) };
  for (const [threadId, expected] of [
    [CAPTAIN, "true"],
    ["thr_other", "false"],
  ] as const) {
    const slot = A.renderCaptainSlot({ component: Probe }, { threadId }, { rpc });
    await waitFor(() => expect(U.byId(slot, "visible").textContent).toBe(expected));
    cleanup();
  }
});

test("Needs you, Tasks and Drive list their items with counts, sublines, and plugin scope", async () => {
  const { slot, section } = render(seeded);
  const root = await U.findId(slot, "captain-overview");
  expect(U.attr(root, "data-bb-plugin")).toBe("captain");
  expect(root.hasAttribute("data-bb-plugin-scope-captain")).toBe(true);

  const needs = await section("Needs you");
  await within(needs).findByText("Pick the cache backend");
  U.hasText(needs, "Needs you2", "BBP-43 · Decision", "BBP-44 · Couldn’t load", "3d");

  const tasks = await section("Tasks");
  await within(tasks).findByText("Fix the sidebar");
  U.hasText(tasks, "Tasks3", "Cache the buildsBBP-53");
  // One line a task: the status and crew state are in the row's tooltip, not under it.
  const rowTitle = (title: string) =>
    U.attr(within(tasks).getByText(title).closest("[title]"), "title");
  expect(rowTitle("Fix the sidebar")).toBe(
    "BBP-54 Fix the sidebar\nIn review · Review running\nOpens the Review thread",
  );
  expect(rowTitle("Verify Unity builds")).toBe(
    "GAME-5 Verify Unity builds\nIn progress · Implement idle\nOpens the Implement thread",
  );
  // A task without crew has no chat: its row opens the task, and says so.
  expect(rowTitle("Cache the builds")).toBe(
    `BBP-53 Cache the builds\nTodo\n${A.issueTitle("BBP-53")}`,
  );
  expect(U.attr(U.link(tasks, /^Cache the builds ?BBP-53$/u), "href")).toBe(A.issueUrl("BBP-53"));
  U.noText(tasks, "In progress");
  U.noText(tasks, "Todo");

  const drive = await section("Drive");
  await U.findBtn(drive, "Open briefs/BBP-43.md");
  U.hasText(drive, "Drive3", "BBP-43.mdbriefs");
});

test("rows and cards open their targets, and without an external target ↗ shows Info", async () => {
  const { slot } = render(seeded);
  fireEvent.click(await slot.findByRole("link", { name: /BBP-54/u }));
  for (const name of ["Open briefs/BBP-43.md", "Open the Drive folder"]) {
    await U.clickFound(slot, name);
  }
  expect(slot.inspection.navigateCalls).toEqual([
    { method: "toThread", threadId: "thr_busy", options: { split: true } },
    {
      method: "experimental_openFilePreview",
      options: {
        target: { kind: "thread-storage", threadId: CAPTAIN, path: "briefs/BBP-43.md" },
        location: null,
      },
    },
    {
      method: "experimental_openFileExternally",
      options: {
        target: { kind: "host", hostId: "host_server", path: "/storage/thr_captain" },
        location: null,
      },
    },
  ]);
  cleanup();

  const noExt = render(seeded, { external: false }).slot;
  await U.clickFound(noExt, "Show the Drive in Info");
  expect(noExt.inspection.experimental_panelCalls).toEqual([{ method: "selectTab", key: "info" }]);
});

test("a steps ask opens the same list of steps as the banner, with no Other…", async () => {
  const stepsAsk = ask({
    id: "a9",
    askKind: "access",
    text: "Set up the Convex project",
    options: [],
    steps: [
      { title: "Create a project named game-studio", action: { kind: "confirm" } },
      { title: "Pick the region", action: { kind: "choice", options: ["EU", "US"] } },
    ],
  });
  const { openAsk, expectRpc } = render({ ...seeded, asks: [stepsAsk] });
  const answer = await openAsk(/Set up the Convex project/u);
  const states = () =>
    [...answer.querySelectorAll("[data-captain-steps] li")].map((each) =>
      U.attr(each, "data-step"),
    );
  expect(states()).toEqual(["now", "todo"]);
  U.hasText(answer, "Create a project named game-studio", "Pick the region");
  expect(U.queryBtn(answer, "Other…")).toBeNull();
  U.clickBtn(answer, "Done");
  expect(states()).toEqual(["done", "now"]);
  await expectRpc("moveSteps", [
    { askId: "a9", at: 1, mark: { index: 0, outcome: { kind: "done" } } },
  ]);
});

test("an ask opens the banner's answer controls, and answering or deferring closes it", async () => {
  const { slot, openAsk, expectRpc, expectClosed } = render(seeded);
  const answer = await openAsk(/Pick the cache backend/u);
  U.hasText(answer, "Builds re-download deps.");
  U.hasText(U.btn(answer, /Redis/u), "Recommended");
  expect(U.btn(answer, "Other…")).not.toBeNull();
  U.clickBtn(answer, /SQLite/u);
  await expectRpc("resolveAsk", [{ askId: "a1", answer: "SQLite" }]);
  U.clickBtn(slot, /Pick the cache backend/u);
  await expectClosed();
  cleanup();

  const deferred = render(seeded);
  U.clickBtn(await deferred.openAsk(/Pick the cache backend/u), "Remind me later");
  await deferred.expectRpc("defer", [{ captainId: CAPTAIN, key: "ask:a1", action: "later" }]);
  await deferred.expectClosed();
});

test("sections collapse and stay collapsed for that thread, including legacy Threads key", async () => {
  const first = render(seeded);
  const toggle = sectionToggle(await first.section("Tasks"), "Tasks");
  expect(U.expanded(toggle)).toBe("true");
  fireEvent.click(toggle);
  expect(U.expanded(toggle)).toBe("false");
  expect(first.slot.queryByText("Fix the sidebar")).toBeNull();
  cleanup();

  const again = render(seeded);
  expect(U.expanded(sectionToggle(await again.section("Tasks"), "Tasks"))).toBe("false");
  await within(await again.section("Needs you")).findByText("Pick the cache backend");
  cleanup();

  // Another Captain's Overview keeps its own state.
  expect(await tasksExpanded({ threadId: "thr_other" })).toBe("true");
  cleanup();

  window.localStorage.setItem(
    `captain:overview:${CAPTAIN}`,
    JSON.stringify({ needs: false, threads: true, drive: false }),
  );
  expect(await tasksExpanded()).toBe("false");
});

test("ask and crew changes refresh Needs you and Tasks (order and crew state)", async () => {
  const review = task({ key: "BBP-43", title: "Review the cache", status: "in_review" });
  const work = task({ key: "GAME-5", title: "Verify Unity builds" });
  const { state, sec, invalidate } = render({ ...seeded, asks: [decision], tasks: [review, work] });
  const { q: needs } = await sec("Needs you");
  await needs.findByText("Pick the cache backend");
  state.asks = [decision, ship];
  await invalidate(asksTag(CAPTAIN));
  await needs.findByText("Ship the sidebar fix");
  state.asks = [ship];
  await invalidate(asksTag(CAPTAIN));
  await waitFor(() => expect(needs.queryByText("Pick the cache backend")).toBeNull());

  const { q: tasks } = await sec("Tasks");
  await tasks.findByText("Review the cache");
  const rowNames = () =>
    tasks.getAllByRole("link").map((r) => /[A-Z]+-\d+/u.exec(r.textContent!)?.[0]);
  expect(rowNames()).toEqual(["BBP-43", "GAME-5"]);
  // The server orders ready to ship first, then in review.
  state.tasks = [{ ...work, ready: true, crew: crew("working", "Implement", "thr_crew1") }, review];
  await invalidate(crewTag(CAPTAIN));
  await waitFor(() => expect(rowNames()).toEqual(["GAME-5", "BBP-43"]));
  expect(U.link(document.body, /GAME-5 ?Updating/u).title).toBe(
    "GAME-5 Verify Unity builds\nIn progress · Implement updating the change\nOpens the Implement thread",
  );
});

test("a row with crew says what it waits for, and is one link, to its thread", async () => {
  const states: [key: string, over: Partial<CaptainTaskItem>, word: string, about: string][] = [
    ["BBP-50", { crew: crew("errored", "Review", "thr_50") }, "Errored", "Review errored"],
    [
      "BBP-51",
      { crew: crew("needs-input", "Implement", "thr_51") },
      "Needs you",
      "Implement needs input",
    ],
    ["BBP-52", { crew: crew("idle", "Implement", "thr_52") }, "Idle", "Implement idle"],
    ["BBP-53", { crew: crew("working", "Implement", "thr_53") }, "Build", "Implement working"],
    ["BBP-54", { crew: crew("working", "Review", "thr_54") }, "Review", "Review running"],
    [
      "BBP-55",
      { crew: reportedCrew("Implement", "thr_55") },
      "Needs Captain",
      "Implement waiting on Captain",
    ],
    [
      "BBP-56",
      { crew: reportedCrew("Review", "thr_56"), review: "findings" },
      "Findings",
      "Review found something, waiting on Captain",
    ],
  ];
  const { slot, sec } = render({ tasks: states.map(([key, over]) => task({ key, ...over })) });
  const { el, q } = await sec("Tasks");
  await q.findAllByText("Verify Unity builds");
  for (const [key, over, word, about] of states) {
    const row = U.link(el, new RegExp(`^Verify Unity builds ?${key} ?${word}$`, "u"));
    const li = row.closest("li")!;
    expect(li.querySelectorAll("a, button"), key).toHaveLength(1);
    const opens = `Opens the ${over.crew!.role} thread`;
    expect(U.attr(row, "aria-description")).toBe(`In progress · ${about}. ${opens}`);
    expect(row.title.split("\n").at(-1)).toBe(opens);
    expect(li.outerHTML).not.toMatch(/linear/iu);
    expect(U.attr(row, "href")).toContain(over.crew!.threadId);
    fireEvent.click(row);
    expect(slot.inspection.navigateCalls.at(-1)).toEqual({
      method: "toThread",
      threadId: over.crew!.threadId,
      options: { split: true },
    });
  }
});

test("a row without crew says as much on hover as one with it, then that it opens the task", async () => {
  const bare = (key: string, over: Partial<CaptainTaskItem>) =>
    task({ key, crew: null, taskUrl: `https://linear.app/x/issue/${key}`, ...over });
  const { sec } = render({
    tasks: [
      bare("BBP-60", { report: "Tests pass" }),
      bare("BBP-61", { status: "in_review", review: "findings" }),
    ],
  });
  const { el, q } = await sec("Tasks");
  await q.findAllByText("Verify Unity builds");
  const quiet = U.link(el, /BBP-60/u);
  expect(quiet.title).toMatch(
    /^BBP-60 Verify Unity builds\nIn progress\nTests pass\nOpen BBP-60 in Linear/u,
  );
  expect(U.attr(quiet, "aria-description")).toBe("In progress");
  const found = U.link(el, /BBP-61 ?Findings/u);
  const said = "In review · Review found something, waiting on Captain";
  expect(U.attr(found, "aria-description")).toBe(said);
  expect(found.title.split("\n")[1]).toBe(said);
});

test.each([
  [
    "Tasks counts with + when a repo had more open tasks than were read",
    { tasksTruncated: true },
    "Tasks3+",
    "More in Tasks",
  ],
  [
    "Tasks counts every open task, and says how many the rows leave out",
    { tasksTotal: 140 },
    "Tasks140",
    "137 more in Tasks",
  ],
  [
    "a repo that could not be read is named above the others' tasks",
    { unavailable: ["rampage"] },
    "Tasks3",
    "Couldn't load rampage · the other repos are listed",
  ],
  [
    "a denied team clears the task list without claiming there are other results",
    { tasks: [], unavailable: ["rampage"] },
    null,
    "Couldn't load rampage",
  ],
] as [string, Partial<State>, string | null, string][])(
  "%s",
  async (_name, patch, countText, noteText) => {
    const { el, q } = await render({ ...seeded, ...patch }).sec("Tasks");
    await q.findByText(countText ? "Fix the sidebar" : noteText);
    if (countText) {
      U.hasText(el, countText);
      expect(q.getByText(noteText)).not.toBeNull();
    } else {
      expect(el.querySelector("a")).toBeNull();
    }
  },
);

test("retrying unavailable crew, failed first read, and failed refresh keep or restore rows", async () => {
  const crewView = render({
    ...seeded,
    tasks: seeded.tasks.map((i) => ({ ...i, crew: null })),
    crewError: "bb did not answer",
  });
  const { el: crewEl, q: crewQ } = await crewView.sec("Tasks");
  await crewQ.findByText("Crew unavailable · bb did not answer");
  expect(crewQ.getByText("Fix the sidebar")).not.toBeNull();
  crewView.state.crewError = null;
  crewView.state.tasks = seeded.tasks;
  U.clickBtn(crewEl, "Retry");
  await crewQ.findByText("Review");
  expect(crewQ.queryByText(/Crew unavailable/u)).toBeNull();
  cleanup();

  const failView = render({ ...seeded, failing: new Set(["tasks"]) });
  const { el: tasksEl, q: tasksQ } = await failView.sec("Tasks");
  await tasksQ.findByText(/Couldn't load · tasks unavailable/u);
  failView.state.failing = new Set();
  U.clickBtn(tasksEl, "Retry");
  await tasksQ.findByText("Fix the sidebar");
  expect(tasksQ.queryByRole("status")).toBeNull();
  cleanup();

  const refreshView = render({ ...seeded });
  const { q: needsQ } = await refreshView.sec("Needs you");
  await needsQ.findByText("Pick the cache backend");
  refreshView.state.failing = new Set(["asks"]);
  await refreshView.invalidate(asksTag(CAPTAIN));
  await needsQ.findByText(/Couldn't refresh · asks unavailable/u);
  expect(needsQ.getByText("Pick the cache backend")).not.toBeNull();
});

test("offline, each section says so instead of pulsing; browser offline labels loaded rows", async () => {
  const drive = await render(seeded, { connection: "reconnecting" }).section("Drive");
  await within(drive).findByText(/^Offline/u);
  expect(U.btn(drive, "Retry")).not.toBeNull();
  cleanup();

  const needs = await render(seeded).section("Needs you");
  await within(needs).findByText("Pick the cache backend");
  Object.defineProperty(navigator, "onLine", { configurable: true, get: () => false });
  try {
    act(() => window.dispatchEvent(new Event("offline")));
    await within(needs).findByText("Offline · showing the last loaded");
    expect(within(needs).getByText("Pick the cache backend")).not.toBeNull();
  } finally {
    // The prototype keeps the real getter; dropping the own property restores it.
    delete (navigator as { onLine?: boolean }).onLine;
    act(() => window.dispatchEvent(new Event("online")));
  }
  await waitFor(() => expect(within(needs).queryByText(/^Offline/u)).toBeNull());
});

test("Needs you excludes Later asks and folds past five calm rows while keeping ship rows visible", async () => {
  const { el, q } = await render({ ...seeded, asks: [decision, snoozed(ship)] }).sec("Needs you");
  await q.findByText("Pick the cache backend");
  U.hasText(el, "Needs you1");
  expect(q.queryByText("Ship the sidebar fix")).toBeNull();
  cleanup();

  const many = Array.from({ length: 7 }, (_, i): QueueItem =>
    ask({ id: `a${i + 10}`, text: `Decide thing ${i}`, since: NOW - (10 - i) * 60_000 }),
  );
  const { q: folded } = await render({ asks: [...many, ship] }).sec("Needs you");
  const more = await U.findId(folded, "captain-needs-more");
  expect(more.textContent).toBe("Show 3 more");
  expect(folded.getByText("Ship the sidebar fix")).toBeTruthy();
  expect(folded.queryByText("Decide thing 6")).toBeNull();
  fireEvent.click(more);
  expect(folded.getByText("Decide thing 6")).toBeTruthy();
  expect(more.textContent).toBe("Show fewer");
});

test("answering: no number shortcuts, Other… sends once, and focus stays in the panel as the ask leaves", async () => {
  const pending = A.deferred<{ state: string; warnings: unknown[] }>();
  let asks: QueueItem[] = [decision];
  const { section, invalidate, openAsk, expectRpc, expectClosed } = answering({
    asks: () => asks,
    resolveAsk: () => pending.promise,
  });
  const answer = await openAsk(/Pick the cache backend/u);
  expect(U.btn(answer, /Redis/u).hasAttribute("aria-keyshortcuts")).toBe(false);
  const box = openOther(answer);
  U.change(box, "Valkey");
  fireEvent.submit(box.closest("form")!);
  fireEvent.submit(box.closest("form") ?? document.createElement("form"));
  await expectRpc("resolveAsk", [{ askId: "a1", answer: "Valkey" }]);
  // The form is gone and focus is on the panel, not the page.
  expect(within(answer).queryByRole("textbox")).toBeNull();
  U.focused(answer);

  // The server takes it and delivers it: the ask leaves the list, and focus
  // moves to the section's toggle rather than falling to the page.
  asks = [];
  pending.resolve({ state: "answered", warnings: [] });
  await invalidate(asksTag(CAPTAIN));
  await expectClosed();
  U.focused(sectionToggle(await section("Needs you"), "Needs you"));
  await closeOpenAsk();
});

test("a refused Other… answer keeps its draft for the next try", async () => {
  const { openAsk } = answering({
    asks: () => [decision],
    resolveAsk: () => {
      throw new Error("the Captain is not running");
    },
  });
  const answer = await openAsk(/Pick the cache backend/u);
  const box = openOther(answer);
  U.change(box, "Valkey");
  fireEvent.submit(box.closest("form")!);
  await within(answer).findByText(/the Captain is not running/u);
  const again = openOther(answer);
  expect(again.value).toBe("Valkey");
  // Escape drops the draft, so no other test starts with it.
  U.key(again, "Escape");
  await closeOpenAsk();
});

test.each([
  [
    "a walk that stopped before finding a file is not an empty Drive",
    { total: 0, truncated: true },
    /^More in the Drive/u,
    "Drive0+",
    true,
  ],
  [
    "the Drive says how many files the cards leave out, with + past the walk's bound",
    { ...seeded, total: 40, truncated: true },
    /37\+ more in the Drive/u,
    "Drive40+",
    false,
  ],
] as const)("%s", async (_name, state, buttonName, countText, checkNotEmpty) => {
  const drive = await render(state).section("Drive");
  await U.findBtn(drive, buttonName);
  if (checkNotEmpty) expect(within(drive).queryByText("The Drive is empty.")).toBeNull();
  U.hasText(drive, countText);
});

test("each section has an empty state, and a hidden tab reads nothing", async () => {
  const { slot } = render();
  for (const text of [
    "Nothing needs you.",
    /No open tasks for this Captain\..*take over one made elsewhere/u,
    "The Drive is empty.",
    /Ask the Captain to set a routine/u,
  ]) {
    await slot.findByText(text);
  }
  cleanup();

  const hidden = render({}, { tabVisible: false }).slot;
  await U.settle();
  expect(hidden.inspection.rpcCalls).toEqual([]);
});

test("Routines sits between Tasks and Drive, and a failed routines read leaves the others loaded", async () => {
  const { slot, section } = render({ ...seeded, failing: new Set(["routines"]) });
  await U.findBtn(await section("Drive"), "Open briefs/BBP-43.md");
  expect(
    [...slot.container.querySelectorAll("section[data-section]")].map((n) =>
      n.getAttribute("data-section"),
    ),
  ).toEqual(["needs", "tasks", "routines", "drive"]);
  await within(await section("Routines")).findByText(/Couldn't load · routines unavailable/u);
  await within(await section("Tasks")).findByText("Fix the sidebar");
});

test("an open ask stays open when bb remounts the tab", async () => {
  await render(seeded).openAsk(/Ship the sidebar fix/u);
  cleanup();

  const { slot, expectClosed } = render(seeded);
  U.hasText(
    (await U.findId(slot, "captain-overview-answer")).closest("li")!,
    "Ship the sidebar fix",
  );
  // Close it, so no other test starts with it open.
  U.clickBtn(slot, /Ship the sidebar fix/u);
  await expectClosed();
});

test("snoozed asks and crew fold under Snoozed with wake times, Unsnooze, and Unsnooze all", async () => {
  const blocked = A.makeBlocked({
    threadId: "thr_crew9",
    title: "Approve the deploy",
    task: "BBP-9",
    since: NOW - 60_000,
    snoozedUntil: NOW + 7_200_000,
  });
  const first = render({ asks: [snoozed()], crew: [blocked] });
  const { el, q } = await first.sec("Needs you");
  await q.findByText("Nothing needs you.");
  const toggle = await U.findBtn(el, /Snoozed\s*2/u);
  expect(U.expanded(toggle)).toBe("false");
  expect(q.queryByText("Pick the cache backend")).toBeNull();
  fireEvent.click(toggle);
  const rows = q.getAllByRole("listitem");
  // The soonest back first, each saying until when.
  expect(rows.map((r) => r.textContent)).toEqual([
    expect.stringMatching(/Pick the cache backend.*BBP-43 · until/u),
    expect.stringMatching(/Implement needs you: Approve the deploy.*BBP-9 · until/u),
  ]);
  U.clickBtn(rows[0]!, /Unsnooze/u);
  await first.expectRpc("defer", [
    { captainId: CAPTAIN, key: "ask:a1", action: "later", until: null },
  ]);
  cleanup();

  const all = render({ asks: [snoozed(decision, 1), snoozed(ship, 2)] });
  const needs = await all.section("Needs you");
  const allToggle = await U.findBtn(needs, /Snoozed\s*2/u);
  // Snoozed's open state is kept per Captain across remounts, so an earlier test may have opened it.
  if (U.expanded(allToggle) === "false") fireEvent.click(allToggle);
  U.clickBtn(needs, "Unsnooze all");
  await all.expectRpc("defer", [
    { captainId: CAPTAIN, key: "ask:a1", action: "later", until: null },
    { captainId: CAPTAIN, key: "ask:a2", action: "later", until: null },
  ]);
});

test("a task's updates folded under its question are seen in one write", async () => {
  const ids = ["n1", "n2"];
  const notes = ids.map((id) => A.makeNote({ id, key: `note:${id}`, task: "BBP-43" }));
  const { slot, expectRpc } = render({ asks: [decision], notes });
  fireEvent.click((await slot.findByText(/2 related notes/u)).closest("summary")!);
  await expectRpc("seeNote", [{ captainId: CAPTAIN, noteIds: ids }]);
});

test.each([
  ["pending", false],
  ["failed", true],
])("snoozed rows and a refused Dismiss show while the crew read is %s", async (_name, failed) => {
  const crewRead = A.deferred<{ items: QueueItem[] }>();
  const state: Partial<State> = {
    ...(failed ? { failing: new Set(["crew"]) } : { waiting: crewRead.promise }),
    // Each case has its own ask: which one is open outlives a remount.
    asks: [ask({ id: failed ? "a8" : "a7", key: failed ? "ask:a8" : "ask:a7" }), snoozed(ship)],
    dismiss: () => {
      state.asks = [snoozed(ship)];
      throw new Error("it was already answered");
    },
  };
  const { sec, invalidate, openAsk } = render(state);
  const { el, q } = await sec("Needs you");
  await U.findBtn(el, /Snoozed\s*1/u);
  U.clickBtn(await openAsk(/Pick the cache backend/u), "Dismiss");
  invalidate(asksTag(CAPTAIN));
  await q.findByText(/^Couldn't dismiss .*it was already answered/u);
  await waitFor(() => expect(q.queryByRole("button", { name: /Pick the cache/u })).toBeNull());
  // No row is left to show, and the unread crew keeps the section from claiming that nothing is.
  expect(q.queryByText("Nothing needs you.")).toBeNull();
  expect(q.getByText(/^Couldn't dismiss/u)).toBeTruthy();
  await U.findBtn(el, /Snoozed\s*1/u);
  await act(async () => crewRead.resolve({ items: [] }));
});

test.each([
  ["the Later chip's reveal expands a collapsed Needs you onto the snoozed list", false],
  ["a Later chip reveal before the Overview mounts still expands a collapsed Needs you", true],
] as const)("%s", async (_name, beforeMount) => {
  if (beforeMount) {
    window.localStorage.setItem(
      `captain:overview:${CAPTAIN}`,
      JSON.stringify({ needs: true, tasks: false, routines: false, drive: false }),
    );
    act(() => revealSnoozed(CAPTAIN));
  }
  const needs = await render({ asks: [snoozed()] }).section("Needs you");
  const header = sectionToggle(needs, "Needs you");
  if (!beforeMount) {
    if (U.expanded(header) === "true") fireEvent.click(header);
    expect(U.expanded(header)).toBe("false");
    act(() => revealSnoozed(CAPTAIN));
  }
  await waitFor(() => expect(U.expanded(header)).toBe("true"));
  if (!beforeMount) {
    expect(U.expanded(await U.findBtn(needs, /Snoozed\s*1/u))).toBe("true");
    expect(within(needs).getByText("Pick the cache backend")).toBeTruthy();
  }
});

test("the banner's Other… draft shows in the Overview's Other…, live", async () => {
  const { slot: bar } = A.renderCaptainBanner(banner, { asks: [decision] });
  await U.findId(bar, "captain-needs-you");
  const barBox = openOther(bar.container);
  U.change(barBox, "Redis, but");
  const answer = await answering({ asks: () => [decision] }).openAsk(/Pick the cache backend/u);
  // A draft opens Other… in place, on the banner's words.
  const box = within(answer).getByRole("textbox", { name: "Your answer" }) as HTMLInputElement;
  expect(box.value).toBe("Redis, but");
  U.change(box, "Redis, but shared");
  expect(barBox.value).toBe("Redis, but shared");
  U.key(box, "Escape");
  await closeOpenAsk();
});

test("an option's detail shows under its label, and a plan ask shows its plan and sends feedback", async () => {
  const answer = await answering({
    asks: () => [{ ...decision, optionDetails: ["Shared by every builder", null] }],
  }).openAsk(/Pick the cache backend/u);
  const redis = U.btn(answer, /Redis/u);
  U.hasText(redis, "Shared by every builder");
  expect(redis.getAttribute("aria-description")).toContain("Shared by every builder");
  await closeOpenAsk();

  const plan = ask({
    id: "a9",
    askKind: "plan",
    text: "Approve the plan for plan asks",
    detail: "1. Add the kind.\n2. Render the banner.",
    options: ["Approve", "Request changes", "Hold"],
  });
  const planView = answering({ asks: () => [plan] });
  const planAnswer = await planView.openAsk(/Approve the plan for plan asks/u);
  U.hasText(planAnswer, "Render the banner.");
  U.noBtns(planAnswer, "Other…");
  expect(within(planAnswer).queryByText("Recommended")).toBeNull();
  U.clickBtn(planAnswer, "Request changes");
  const box = within(planAnswer).getByRole("textbox", { name: "What should change in the plan" });
  U.change(box, "Render first.");
  U.key(box, "Enter", { ctrlKey: true });
  await planView.expectRpc("resolveAsk", [
    { askId: "a9", answer: "Request changes", feedback: "Render first." },
  ]);
  await closeOpenAsk();
});

test("a working crew row ticks its elapsed time; reported waits on Captain unless ready to ship", async () => {
  const tasksSection = await render({
    tasks: [
      tRow(
        "BBP-60",
        "Port the build",
        crew("working", "Implement", "thr_w", { since: Date.now() - 65_000 }),
      ),
      tRow("BBP-61", "Fix the flake", reportedCrew("Implement", "thr_r")),
    ],
  }).section("Tasks");
  const clock = await waitFor(() => {
    const found = tasksSection.querySelector("[data-captain-elapsed]");
    if (!found) throw new Error("no elapsed time");
    return found;
  });
  expect(clock.textContent).toMatch(/^1m 0\ds$/u);
  const before = clock.textContent;
  await waitFor(() => expect(clock.textContent).not.toBe(before), { timeout: 2_500 });
  U.hasText(U.link(tasksSection, /BBP-61 ?Needs Captain/u).closest("li")!, "10m");
  const group = (name: string) => within(tasksSection).getByRole("region", { name });
  U.hasText(group("Working"), "Port the build");
  U.hasText(group("With the Captain"), "Fix the flake");
  cleanup();

  const readySection = await render({
    tasks: [
      tRow("BBP-62", "Ship the share button", reportedCrew("Review", "thr_s"), {
        ready: true,
        status: "in_review",
      }),
    ],
  }).section("Tasks");
  const ready = await within(readySection).findByRole("link", {
    name: /^Ship the share button ?BBP-62$/u,
  });
  expect(U.attr(ready, "aria-description")).toBe("Ready to ship. Opens the Review thread");
  U.noText(readySection, "Captain", "10m");
});

test("a pending crew read cannot claim an empty queue", async () => {
  const hold = A.deferred<{ items: QueueItem[] }>();
  const { el, q } = await render({ waiting: hold.promise }).sec("Needs you");
  expect(q.queryByText("Nothing needs you.")).toBeNull();
  expect(q.queryByText("0")).toBeNull();
  hold.resolve({ items: [] });
  await q.findByText("Nothing needs you.");
  U.hasText(el, "0");
});
test.each(["crew", "notes"])("a failed %s read withholds zero until retry", async (source) => {
  const failing = new Set([source]);
  const { el, q } = await render({ failing }).sec("Needs you");
  await q.findByText(new RegExp(source + " unavailable"));
  expect(q.queryByText("Nothing needs you.")).toBeNull();
  expect(q.queryByText("0")).toBeNull();
  failing.clear();
  U.clickBtn(el, "Retry");
  await q.findByText("Nothing needs you.");
});
test.each(["pending", "failed"])(
  "available decisions and blocker notes stay usable with crew %s",
  async (state) => {
    const { q } = await render({
      asks: [decision],
      notes: [A.makeNote({ noteKind: "blocker", text: "Missing approval" })],
      ...(state === "pending"
        ? { waiting: A.deferred<{ items: QueueItem[] }>().promise }
        : { failing: new Set(["crew"]) }),
    }).sec("Needs you");
    await q.findByText("Pick the cache backend");
    await q.findByText("Missing approval");
    if (state === "failed") await q.findByText(/crew unavailable/u);
  },
);

const CREW_OF: Record<string, CaptainTaskItem["crew"]> = {
  working: crew("working", "Implement", "thr_1", { since: NOW - 60_000 }),
  paused: crew("needs-input", "Implement", "thr_2"),
  reported: reportedCrew("Review", "thr_3"),
  errored: crew("errored", "Implement", "thr_4"),
  stopped: crew("stopped", "Implement", "thr_5"),
};
/** One task for each way a task can stand, and the group it belongs in. */
const PLACES: [group: string, key: string, over: Partial<CaptainTaskItem>][] = [
  ["Working", "BBP-1", { crew: CREW_OF["working"] }],
  ["Working", "BBP-2", { crew: CREW_OF["paused"] }],
  ["With the Captain", "BBP-3", { crew: CREW_OF["reported"] }],
  ["With the Captain", "BBP-4", { crew: CREW_OF["errored"] }],
  ["With the Captain", "BBP-5", { crew: null, status: "in_review" }],
  ["Ready to ship", "BBP-6", { crew: null, status: "in_review", ready: true }],
  ["Stopped", "BBP-7", { crew: CREW_OF["stopped"] }],
  ["Not started", "BBP-8", { crew: null, status: "todo" }],
  ["Not started", "BBP-9", { crew: null, status: "backlog" }],
  ["Parked follow-ups", "BBP-10", { crew: null, status: "backlog", parked: true }],
];
const GROUPS = [...new Set(PLACES.map(([group]) => group))];
const places = PLACES.map(([, key, over]) => task({ key, title: `Task ${key}`, ...over }));
const askedTask = task({ key: "BBP-43", title: "Task BBP-43", crew: null, status: "in_progress" });
const inGroups = (section: HTMLElement) =>
  within(section)
    .getAllByRole("region")
    .map((el) => {
      const links = within(el).queryAllByRole("link");
      const keys = links.map((link) => /BBP-\d+/u.exec(link.textContent ?? "")?.[0]);
      return [U.attr(el, "aria-label")].concat(keys as string[]);
    });

test("every task is in one place, Needs you included, and an answered one moves to its group", async () => {
  const { state, sec, invalidate } = render({ asks: [decision], tasks: [...places, askedTask] });
  const { el, q } = await sec("Tasks");
  await q.findByText("Task BBP-1");
  U.hasText((await sec("Needs you")).el, "Needs you1");
  U.hasText(el, `Tasks${places.length}`);
  expect(q.queryByText("Task BBP-43")).toBeNull();
  // Parked follow-ups start folded: their count shows, their rows do not.
  U.hasText(U.btn(el, /Parked follow-ups/u), "1");
  expect(U.expanded(U.btn(el, /Parked follow-ups/u))).toBe("false");
  fireEvent.click(U.btn(el, /Parked follow-ups/u));
  expect(inGroups(el)).toEqual(
    GROUPS.map((group) =>
      [group].concat(PLACES.filter(([g]) => g === group).map(([, key]) => key)),
    ),
  );

  state.asks = [];
  await invalidate(asksTag(CAPTAIN));
  await q.findByText("Task BBP-43");
  U.hasText(el, `Tasks${places.length + 1}`);
  expect(inGroups(el)[1]).toEqual(["With the Captain", "BBP-3", "BBP-4", "BBP-5", "BBP-43"]);
});

test("empty groups are not drawn, and a folded one stays folded across a remount", async () => {
  const seed = { tasks: places.filter((each) => ["BBP-1", "BBP-10"].includes(each.key)) };
  const first = (await render(seed).sec("Tasks")).el;
  await U.findBtn(first, /^Working/u);
  expect(inGroups(first).map(([name]) => name)).toEqual(["Working", "Parked follow-ups"]);
  fireEvent.click(U.btn(first, /^Working/u));
  fireEvent.click(U.btn(first, /^Parked/u));
  cleanup();
  const again = (await render(seed).sec("Tasks")).el;
  expect(U.expanded(await U.findBtn(again, /^Working/u))).toBe("false");
  expect(U.expanded(U.btn(again, /^Parked/u))).toBe("true");
});

test("with every open task in Needs you, Tasks says so", async () => {
  const { q, el } = await render({ asks: [decision], tasks: [askedTask] }).sec("Tasks");
  await q.findByText("Every open task is in Needs you.");
  U.hasText(el, "Tasks0");
});

test("with more tasks than are listed, Tasks says only that", async () => {
  const { q } = await render({ asks: [decision], tasks: [askedTask], tasksTotal: 140 }).sec(
    "Tasks",
  );
  await q.findByText("139 more in Tasks");
  expect(q.queryByText("Every open task is in Needs you.")).toBeNull();
});

test("a row's report shows on hover, and its thread opens beside the Captain", async () => {
  const { slot, sec } = render({
    tasks: [
      task({
        key: "BBP-7",
        title: "Scale",
        crew: CREW_OF["stopped"],
        report: "Blocked: Pick a unit",
      }),
    ],
  });
  const { el } = await sec("Tasks");
  const row = await waitFor(() => U.link(el, /^Scale ?BBP-7$/u));
  expect(row.title).toBe(
    "BBP-7 Scale\nIn progress · Implement stopped until you continue it\nBlocked: Pick a unit\nOpens the Implement thread",
  );
  fireEvent.click(row);
  U.toThread(slot, "thr_5", { split: true });
});

test("Continue on a stopped row sends once, and a refusal says why and can be tried again", async () => {
  let refuse = true;
  const { sec, expectRpc } = render({
    tasks: [task({ key: "BBP-7", crew: CREW_OF["stopped"] })],
    continueCrew: () => {
      if (refuse) throw new Error("the machine is offline");
      return { state: "continued" };
    },
  });
  const { el, q } = await sec("Tasks");
  const press = () => fireEvent.click(U.btn(el, "Continue BBP-7's Implement thread"));
  await U.findBtn(el, "Continue BBP-7's Implement thread");
  press();
  press();
  await q.findByText("Couldn’t continue: the machine is offline");
  await expectRpc("continueCrew", [{ threadId: "thr_5" }]);
  refuse = false;
  press();
  await expectRpc("continueCrew", [{ threadId: "thr_5" }, { threadId: "thr_5" }]);
  expect(q.queryByText(/Couldn’t continue/u)).toBeNull();
});

test.each([
  ["already", null],
  ["queued", "Queued: it continues as soon as the thread can run"],
])("a Continue answered %s can be pressed again", async (state, says) => {
  const { sec, expectRpc } = render({
    tasks: [task({ key: "BBP-7", crew: CREW_OF["stopped"] })],
    continueCrew: () => ({ state }),
  });
  const { el, q } = await sec("Tasks");
  const press = async () =>
    fireEvent.click(await U.findBtn(el, "Continue BBP-7's Implement thread"));
  await press();
  await expectRpc("continueCrew", [{ threadId: "thr_5" }]);
  await waitFor(() =>
    expect(U.btn(el, "Continue BBP-7's Implement thread").textContent).toBe("Continue"),
  );
  if (says !== null) await q.findByText(says);
  await press();
  await expectRpc("continueCrew", [{ threadId: "thr_5" }, { threadId: "thr_5" }]);
});
