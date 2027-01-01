// @vitest-environment jsdom
import { act, cleanup, fireEvent, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, test } from "vite-plus/test";
import type { AskItem, QueueItem } from "../core/queue.ts";
import { asksTag, type CaptainTaskItem, type DriveFileItem } from "../contract/rpc.ts";
import { resetDraftCache } from "./other-drafts.ts";
import { revealSnoozed } from "./snooze.tsx";
import * as A from "../../test/app-fixtures.ts";

const { CAPTAIN, makeCrew: crew, ui: U } = A;
const { overview: tab } = await A.loadCaptainSlots();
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

test("with every open task in Needs you, Tasks says so", async () => {
  const { q, el } = await render({ asks: [decision], tasks: [askedTask] }).sec("Tasks");
  await q.findByText("Every open task is in Needs you.");
  U.hasText(el, "Tasks0");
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
