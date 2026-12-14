// @vitest-environment jsdom
import { act, cleanup, fireEvent, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, test } from "vitest";
import { renderSlot } from "@get-bb/plugin-sdk/testing/app";
import type { AskItem, QueueItem } from "../contract/queue.ts";
import {
  asksTag,
  captainContract,
  crewTag,
  type CaptainTaskItem,
  type DriveFileItem,
} from "../contract/rpc.ts";
import { resetDraftCache } from "./other-drafts.ts";
import { revealSnoozed } from "./snooze.tsx";
import {
  CAPTAIN,
  deferred,
  loadCaptainSlots,
  makeAsk,
  makeBlocked,
  makeDriveFile,
  makeTaskItem,
  renderCaptainBanner,
  renderCaptainOverview,
} from "../../test/app-fixtures.ts";

const { banner, overview: tab } = await loadCaptainSlots();
const useVisible = tab.useVisible as (props: { threadId: string; environment: null }) => boolean;

beforeEach(() => {
  window.localStorage.clear();
  resetDraftCache();
});
afterEach(cleanup);

const NOW = Date.now();
const ask = (overrides: Partial<AskItem> = {}): AskItem =>
  makeAsk({
    detail: "Builds re-download deps.",
    task: "BBP-43",
    since: NOW - 3 * 86_400_000,
    ...overrides,
  });
const decision: QueueItem = ask();
const ship: QueueItem = ask({
  id: "a2",
  askKind: "ship",
  text: "Ship the sidebar fix",
  options: ["Ship it", "Hold"],
  task: "BBP-44",
});
const task = (overrides: Partial<CaptainTaskItem> = {}): CaptainTaskItem =>
  makeTaskItem({ updatedAt: NOW - 3 * 86_400_000, ...overrides });
const crew = (
  state: NonNullable<CaptainTaskItem["crew"]>["state"],
  role: "Implement" | "Review" = "Implement",
  extra: Partial<NonNullable<CaptainTaskItem["crew"]>> = {},
) => ({ threadId: "thr_c", role, state, ...extra });
const reportedCrew = (role: "Implement" | "Review", threadId: string) =>
  crew("idle", role, { threadId, since: NOW - 600_000, reportedAt: NOW - 600_000 });
const file = (path: string): DriveFileItem => makeDriveFile(path, undefined, { modifiedAt: NOW });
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
  resolveAsk?: (input: unknown) => unknown;
};

function render(
  state: Partial<State> = {},
  options: Omit<Parameters<typeof renderCaptainOverview>[1], "rpc"> = {},
) {
  const read =
    <T,>(name: string, fn: () => T) =>
    () => {
      if (state.failing?.has(name)) throw new Error(`${name} unavailable`);
      return fn();
    };
  const slot = renderCaptainOverview(tab, {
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
        progress: {
          at: arg.at,
          outcomes: [arg.mark?.index === 0 ? arg.mark.outcome : null, null],
        },
      }),
      crew: () => ({ items: state.crew ?? [] }),
      defer: () => ({ snoozedUntil: null, skipOrder: null }),
    },
  });
  const section = (name: string) => slot.findByRole("region", { name });
  const invalidate = (...tags: string[]) => slot.behavior.experimental_invalidateRpc(tags);
  const expectRpc = (method: string, expected: unknown[]) =>
    waitFor(() =>
      expect(
        slot.inspection.rpcCalls.filter((c) => c.method === method).map((c) => c.input),
      ).toEqual(expected),
    );
  const openAsk = async (name: RegExp) => {
    fireEvent.click(await slot.findByRole("button", { name }));
    return slot.findByTestId("captain-overview-answer");
  };
  const expectClosed = () =>
    waitFor(() => expect(slot.queryByTestId("captain-overview-answer")).toBeNull());
  return { slot, state, section, invalidate, expectRpc, openAsk, expectClosed };
}

const seeded: State = {
  asks: [decision, ship],
  tasks: [
    task({
      key: "BBP-44",
      title: "Fix the sidebar",
      status: "in_review",
      ready: true,
      crew: crew("working", "Review", { threadId: "thr_busy" }),
    }),
    task(),
    task({ key: "BBP-43", title: "Cache the builds", status: "todo", crew: null }),
  ],
  files: [file("CAPTAIN.md"), file("CREW.md"), file("briefs/BBP-43.md")],
};

const btn = (root: HTMLElement, name: string | RegExp) =>
  within(root).getByRole("button", { name });
const findBtn = (root: HTMLElement, name: string | RegExp) =>
  within(root).findByRole("button", { name });
const clickBtn = (root: HTMLElement, name: string | RegExp) => fireEvent.click(btn(root, name));
const expanded = (el: Element) => el.getAttribute("aria-expanded");
const sectionToggle = (sec: HTMLElement, name: string) =>
  within(sec).getAllByRole("button", { name: new RegExp(name, "u") })[0]!;
const tasksExpanded = async (opts?: Parameters<typeof render>[1]) =>
  expanded(sectionToggle(await render(seeded, opts).section("Tasks"), "Tasks"));
const type = (el: Element, value: string) => fireEvent.change(el, { target: { value } });

function openOther(answer: HTMLElement) {
  clickBtn(answer, "Other…");
  return within(answer).getByRole("textbox", { name: "Your answer" }) as HTMLInputElement;
}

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
  const row = await answering({ asks: () => [decision] }).slot.findByRole("button", {
    name: /Pick the cache backend/u,
  });
  if (expanded(row) === "true") fireEvent.click(row);
}

test("the tab shows only on a live Captain's thread", async () => {
  const Probe = ({ threadId }: { threadId: string }) => (
    <span data-testid="visible">{String(useVisible({ threadId, environment: null }))}</span>
  );
  const rpc = { captains: () => ({ ids: [CAPTAIN] }) } as never;
  for (const [threadId, expected] of [
    [CAPTAIN, "true"],
    ["thr_other", "false"],
  ] as const) {
    const slot = renderSlot({ component: Probe } as never, { threadId } as never, {
      experimental_rpcContract: captainContract,
      rpc,
    });
    await waitFor(() => expect(slot.getByTestId("visible").textContent).toBe(expected));
    cleanup();
  }
});

test("Needs you, Tasks and Drive list their items with counts and sublines", async () => {
  const { section } = render(seeded);
  const needs = await section("Needs you");
  await within(needs).findByText("Pick the cache backend");
  for (const text of ["Needs you2", "BBP-43 · Decision", "BBP-44 · Ready to ship", "3d"])
    expect(needs.textContent).toContain(text);

  const tasks = await section("Tasks");
  await within(tasks).findByText("Fix the sidebar");
  expect(tasks.textContent).toContain("Tasks3");
  // One line a task: the status and crew state are in the row's tooltip, not under it.
  const rowTitle = (key: string) =>
    within(tasks)
      .getByRole("link", { name: new RegExp(`^${key} `, "u") })
      .getAttribute("title");
  expect(rowTitle("BBP-44")).toBe("BBP-44 Fix the sidebar\nReady to ship · Review working");
  expect(rowTitle("GAME-5")).toBe("GAME-5 Verify Unity builds\nIn progress · Implement idle");
  expect(rowTitle("BBP-43")).toBe("BBP-43 Cache the builds\nTodo");
  expect(tasks.textContent).not.toContain("Ready to ship");
  expect(tasks.textContent).not.toContain("In progress");
  expect(tasks.textContent).toContain("BBP-43 Cache the builds");

  const drive = await section("Drive");
  await findBtn(drive, "Open briefs/BBP-43.md");
  expect(drive.textContent).toContain("Drive3");
  expect(drive.textContent).toContain("BBP-43.mdbriefs");
});

test("a task opens in Tasks, and its crew thread from the row's link", async () => {
  const { slot } = render(seeded);
  const row = await slot.findByRole("link", { name: /BBP-44 Fix the sidebar/u });
  expect(row.getAttribute("href")).toBe("/plugins/scott-tasks/tasks/task/BBP-44");
  // A task without crew has no thread link.
  expect(slot.queryByRole("button", { name: /BBP-43's/u })).toBeNull();
});

test("rows and cards open their targets", async () => {
  const { slot } = render(seeded);
  fireEvent.click(
    await slot.findByRole("button", { name: "Open BBP-44's Review thread, working" }),
  );
  fireEvent.click(await slot.findByRole("button", { name: "Open briefs/BBP-43.md" }));
  fireEvent.click(await slot.findByRole("button", { name: "Open the Drive folder" }));
  expect(slot.inspection.navigateCalls).toEqual([
    { method: "toThread", threadId: "thr_busy" },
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
});

test("a steps ask opens the same stepper as the banner, with no Other…", async () => {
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
  expect(answer.textContent).toContain("Step 1 of 2");
  expect(within(answer).queryByRole("button", { name: "Other…" })).toBeNull();
  clickBtn(answer, "Done");
  await expectRpc("moveSteps", [
    { askId: "a9", at: 0, mark: { index: 0, outcome: { kind: "done" } } },
  ]);
});

test("without an external file target, ↗ shows bb's Info tab instead", async () => {
  const { slot } = render(seeded, { external: false });
  fireEvent.click(await slot.findByRole("button", { name: "Show the Drive in Info" }));
  expect(slot.inspection.experimental_panelCalls).toEqual([{ method: "selectTab", key: "info" }]);
});

test("an ask opens the banner's answer controls, and answering sends it", async () => {
  const { slot, openAsk, expectRpc, expectClosed } = render(seeded);
  const answer = await openAsk(/Pick the cache backend/u);
  expect(answer.textContent).toContain("Builds re-download deps.");
  expect(btn(answer, /Redis/u).textContent).toContain("Recommended");
  expect(btn(answer, "Other…")).not.toBeNull();
  clickBtn(answer, /SQLite/u);
  await expectRpc("resolveAsk", [{ askId: "a1", answer: "SQLite" }]);
  fireEvent.click(slot.getByRole("button", { name: /Pick the cache backend/u }));
  await expectClosed();
});

test("Remind me later defers an ask and closes its answer panel", async () => {
  const { openAsk, expectRpc, expectClosed } = render(seeded);
  clickBtn(await openAsk(/Pick the cache backend/u), "Remind me later");
  await expectRpc("defer", [{ captainId: CAPTAIN, key: "ask:a1", action: "later" }]);
  await expectClosed();
});

test("sections collapse and stay collapsed for that thread", async () => {
  const first = render(seeded);
  const toggle = sectionToggle(await first.section("Tasks"), "Tasks");
  expect(expanded(toggle)).toBe("true");
  fireEvent.click(toggle);
  expect(expanded(toggle)).toBe("false");
  expect(first.slot.queryByText("Fix the sidebar")).toBeNull();
  cleanup();

  const again = render(seeded);
  expect(expanded(sectionToggle(await again.section("Tasks"), "Tasks"))).toBe("false");
  await within(await again.section("Needs you")).findByText("Pick the cache backend");
  cleanup();

  // Another Captain's Overview keeps its own state.
  expect(await tasksExpanded({ threadId: "thr_other" })).toBe("true");
});

test("a Threads section collapsed before Tasks replaced it stays collapsed", async () => {
  window.localStorage.setItem(
    `captain:overview:${CAPTAIN}`,
    JSON.stringify({ needs: false, threads: true, drive: false }),
  );
  expect(await tasksExpanded()).toBe("false");
});

test("an ask or a crew change refreshes its section", async () => {
  const { state, section, invalidate } = render({ ...seeded, asks: [decision], tasks: [task()] });
  const needs = await section("Needs you");
  await within(needs).findByText("Pick the cache backend");

  state.asks = [decision, ship];
  await invalidate(asksTag(CAPTAIN));
  await within(needs).findByText("Ship the sidebar fix");

  state.asks = [ship];
  await invalidate(asksTag(CAPTAIN));
  await waitFor(() => expect(within(needs).queryByText("Pick the cache backend")).toBeNull());
});

test("a crew change refreshes the tasks: their order and their crew's state", async () => {
  const review = task({ key: "BBP-43", title: "Review the cache", status: "in_review" });
  const work = task({ key: "GAME-5", title: "Verify Unity builds" });
  const { state, section, invalidate } = render({ ...seeded, tasks: [review, work] });
  const tasks = await section("Tasks");
  await within(tasks).findByText("Review the cache");
  const rowNames = () =>
    within(tasks)
      .getAllByRole("link")
      .map((r) => r.textContent?.slice(0, 6));
  expect(rowNames()).toEqual(["BBP-43", "GAME-5"]);

  // The server orders ready to ship first, then in review.
  state.tasks = [
    { ...work, ready: true, crew: crew("working", "Implement", { threadId: "thr_crew1" }) },
    review,
  ];
  await invalidate(crewTag(CAPTAIN));
  await waitFor(() => expect(rowNames()).toEqual(["GAME-5", "BBP-43"]));
  expect(
    within(tasks)
      .getByRole("link", { name: /^GAME-5 /u })
      .getAttribute("title"),
  ).toBe("GAME-5 Verify Unity builds\nReady to ship · Implement working");
});

test("a crew that errored or needs input names its state", async () => {
  const { slot } = render({
    ...seeded,
    tasks: [
      task({ key: "BBP-50", crew: crew("errored", "Review", { threadId: "thr_err" }) }),
      task({ key: "BBP-51", crew: crew("needs-input", "Implement", { threadId: "thr_ask" }) }),
      task({ key: "BBP-52" }),
    ],
  });
  expect(
    await slot.findByRole("button", { name: "Open BBP-50's Review thread, errored" }),
  ).toBeTruthy();
  expect(
    slot.getByRole("button", { name: "Open BBP-51's Implement thread, needs input" }),
  ).toBeTruthy();
  expect(slot.getByRole("button", { name: "Open BBP-52's Implement thread, idle" })).toBeTruthy();
});

test("a task's status is the link's description and the crew button's tooltip, not the row's name", async () => {
  const { slot } = render({
    ...seeded,
    tasks: [task({ key: "BBP-50", crew: crew("errored", "Review", { threadId: "thr_err" }) })],
  });
  const tooltip = "BBP-50 Verify Unity builds\nIn progress · Review errored";
  const link = await slot.findByRole("link", { name: "BBP-50 Verify Unity builds" });
  expect(link.getAttribute("title")).toBe(tooltip);
  const button = slot.getByRole("button", { name: "Open BBP-50's Review thread, errored" });
  // Button takes no title; hovering it shows the nearest ancestor's.
  expect(button.closest("[title]")?.getAttribute("title")).toBe(tooltip);
  const row = link.closest("li")!;
  expect(row.hasAttribute("title")).toBe(false);
  expect(row.contains(button.closest("[title]"))).toBe(true);
});

test("a denied team clears the task list without claiming there are other results", async () => {
  const tasks = await render({ ...seeded, tasks: [], unavailable: ["rampage"] }).section("Tasks");
  await within(tasks).findByText("Couldn't load rampage");
  expect(tasks.querySelector("a")).toBeNull();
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
] as [string, Partial<State>, string, string][])(
  "%s",
  async (_name, patch, countText, noteText) => {
    const tasks = await render({ ...seeded, ...patch }).section("Tasks");
    await within(tasks).findByText("Fix the sidebar");
    expect(tasks.textContent).toContain(countText);
    expect(within(tasks).getByText(noteText)).not.toBeNull();
  },
);

test("retrying unavailable crew keeps the tasks listed and restores crew links", async () => {
  const { state, section } = render({
    ...seeded,
    tasks: seeded.tasks.map((item) => ({ ...item, crew: null })),
    crewError: "bb did not answer",
  });
  const tasks = await section("Tasks");
  await within(tasks).findByText("Crew unavailable · bb did not answer");
  expect(within(tasks).getByText("Fix the sidebar")).not.toBeNull();
  state.crewError = null;
  state.tasks = seeded.tasks;
  clickBtn(tasks, "Retry");
  await findBtn(tasks, "Open BBP-44's Review thread, working");
  expect(within(tasks).queryByText(/Crew unavailable/u)).toBeNull();
});

test("a failed first read says so with Retry, and Retry loads it", async () => {
  const { state, section } = render({ ...seeded, failing: new Set(["tasks"]) });
  const tasks = await section("Tasks");
  await within(tasks).findByText(/Couldn't load · tasks unavailable/u);
  state.failing = new Set();
  clickBtn(tasks, "Retry");
  await within(tasks).findByText("Fix the sidebar");
  expect(within(tasks).queryByRole("status")).toBeNull();
});

test("a failed refresh keeps the loaded rows, labelled as not refreshed", async () => {
  const { state, section, invalidate } = render({ ...seeded });
  const needs = await section("Needs you");
  await within(needs).findByText("Pick the cache backend");
  state.failing = new Set(["asks"]);
  await invalidate(asksTag(CAPTAIN));
  await within(needs).findByText(/Couldn't refresh · asks unavailable/u);
  expect(within(needs).getByText("Pick the cache backend")).not.toBeNull();
});

test("offline, each section says so instead of pulsing", async () => {
  const drive = await render(seeded, { connection: "reconnecting" }).section("Drive");
  await within(drive).findByText(/^Offline/u);
  expect(btn(drive, "Retry")).not.toBeNull();
});

test("the browser going offline labels loaded rows before bb's socket notices", async () => {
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

test("Needs you counts and lists the banner's queue: an ask under Later is left out", async () => {
  const needs = await render({ ...seeded, asks: [decision, snoozed(ship)] }).section("Needs you");
  await within(needs).findByText("Pick the cache backend");
  expect(needs.textContent).toContain("Needs you1");
  expect(within(needs).queryByText("Ship the sidebar fix")).toBeNull();
});

test("answering: no number shortcuts, Other… sends once, and focus stays in the panel as the ask leaves", async () => {
  const pending = deferred<{ state: string; warnings: unknown[] }>();
  let asks: QueueItem[] = [decision];
  const { section, invalidate, openAsk, expectRpc, expectClosed } = answering({
    asks: () => asks,
    resolveAsk: () => pending.promise,
  });
  const answer = await openAsk(/Pick the cache backend/u);
  expect(btn(answer, /Redis/u).hasAttribute("aria-keyshortcuts")).toBe(false);
  const box = openOther(answer);
  type(box, "Valkey");
  fireEvent.submit(box.closest("form")!);
  fireEvent.submit(box.closest("form") ?? document.createElement("form"));
  await expectRpc("resolveAsk", [{ askId: "a1", answer: "Valkey" }]);
  // The form is gone and focus is on the panel, not the page.
  expect(within(answer).queryByRole("textbox")).toBeNull();
  expect(document.activeElement).toBe(answer);

  // The server takes it and delivers it: the ask leaves the list, and focus
  // moves to the section's toggle rather than falling to the page.
  asks = [];
  pending.resolve({ state: "answered", warnings: [] });
  await invalidate(asksTag(CAPTAIN));
  await expectClosed();
  expect(document.activeElement).toBe(sectionToggle(await section("Needs you"), "Needs you"));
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
  type(box, "Valkey");
  fireEvent.submit(box.closest("form")!);
  await within(answer).findByText(/the Captain is not running/u);
  const again = openOther(answer);
  expect(again.value).toBe("Valkey");
  // Escape drops the draft, so no other test starts with it.
  fireEvent.keyDown(again, { key: "Escape" });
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
  await findBtn(drive, buttonName);
  if (checkNotEmpty) expect(within(drive).queryByText("The Drive is empty.")).toBeNull();
  expect(drive.textContent).toContain(countText);
});

test("each section has an empty state", async () => {
  const { slot } = render();
  await slot.findByText("Nothing needs you.");
  await slot.findByText(/No open tasks for this Captain\..*take over one made elsewhere/u);
  await slot.findByText("The Drive is empty.");
  await slot.findByText(/Ask the Captain to set a routine/u);
});

test("Routines sits between Tasks and Drive, and a failed routines read leaves the others loaded", async () => {
  const { slot, section } = render({ ...seeded, failing: new Set(["routines"]) });
  await findBtn(await section("Drive"), "Open briefs/BBP-43.md");
  const order = [...slot.container.querySelectorAll("section[data-section]")].map((node) =>
    node.getAttribute("data-section"),
  );
  expect(order).toEqual(["needs", "tasks", "routines", "drive"]);
  await within(await section("Routines")).findByText(/Couldn't load · routines unavailable/u);
  await within(await section("Tasks")).findByText("Fix the sidebar");
});

test("a hidden tab reads nothing", async () => {
  const { slot } = render({}, { tabVisible: false });
  await new Promise((settle) => setTimeout(settle, 30));
  expect(slot.inspection.rpcCalls).toEqual([]);
});

test("the root carries the plugin-scope attribute beside its plugin label", async () => {
  const root = await render(seeded).slot.findByTestId("captain-overview");
  expect(root.getAttribute("data-bb-plugin")).toBe("captain");
  expect(root.hasAttribute("data-bb-plugin-scope-captain")).toBe(true);
});

test("an open ask stays open when bb remounts the tab", async () => {
  await render(seeded).openAsk(/Ship the sidebar fix/u);
  cleanup();

  const { slot, expectClosed } = render(seeded);
  const answer = await slot.findByTestId("captain-overview-answer");
  expect(answer.closest("li")?.textContent).toContain("Ship the sidebar fix");
  // Close it, so no other test starts with it open.
  fireEvent.click(slot.getByRole("button", { name: /Ship the sidebar fix/u }));
  await expectClosed();
});

test("snoozed asks and crew fold under Snoozed, each with its wake time and Unsnooze", async () => {
  const blocked = makeBlocked({
    threadId: "thr_crew9",
    title: "Approve the deploy",
    task: "BBP-9",
    since: NOW - 60_000,
    snoozedUntil: NOW + 7_200_000,
  });
  const { section, expectRpc } = render({ asks: [snoozed()], crew: [blocked] });
  const needs = await section("Needs you");
  await within(needs).findByText("Nothing needs you.");
  const toggle = await findBtn(needs, /Snoozed\s*2/u);
  expect(expanded(toggle)).toBe("false");
  expect(within(needs).queryByText("Pick the cache backend")).toBeNull();
  act(() => toggle.click());
  const rows = within(needs).getAllByRole("listitem");
  // The soonest back first, each saying until when.
  expect(rows.map((row) => row.textContent)).toEqual([
    expect.stringMatching(/Pick the cache backend.*BBP-43 · until/u),
    expect.stringMatching(/Implement needs you: Approve the deploy.*BBP-9 · until/u),
  ]);
  act(() => btn(rows[0]!, /Unsnooze/u).click());
  await expectRpc("defer", [{ captainId: CAPTAIN, key: "ask:a1", action: "later", until: null }]);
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
    if (expanded(header) === "true") fireEvent.click(header);
    expect(expanded(header)).toBe("false");
    act(() => revealSnoozed(CAPTAIN));
  }
  await waitFor(() => expect(expanded(header)).toBe("true"));
  if (!beforeMount) {
    expect(expanded(await findBtn(needs, /Snoozed\s*1/u))).toBe("true");
    expect(within(needs).getByText("Pick the cache backend")).toBeTruthy();
  }
});

test("Unsnooze all brings every snoozed item back", async () => {
  const { section, expectRpc } = render({ asks: [snoozed(decision, 1), snoozed(ship, 2)] });
  const needs = await section("Needs you");
  const toggle = await findBtn(needs, /Snoozed\s*2/u);
  // Snoozed's open state is kept per Captain across remounts, so an earlier test may have opened it.
  if (expanded(toggle) === "false") act(() => toggle.click());
  act(() => btn(needs, "Unsnooze all").click());
  await expectRpc("defer", [
    { captainId: CAPTAIN, key: "ask:a1", action: "later", until: null },
    { captainId: CAPTAIN, key: "ask:a2", action: "later", until: null },
  ]);
});

test("the banner's Other… draft shows in the Overview's Other…, live", async () => {
  const { slot: bar } = renderCaptainBanner(banner, { asks: [decision] });
  await bar.findByTestId("captain-needs-you");
  const barBox = openOther(bar.container);
  type(barBox, "Redis, but");
  const answer = await answering({ asks: () => [decision] }).openAsk(/Pick the cache backend/u);
  // A draft opens Other… in place, on the banner's words.
  const box = within(answer).getByRole("textbox", { name: "Your answer" }) as HTMLInputElement;
  expect(box.value).toBe("Redis, but");
  type(box, "Redis, but shared");
  expect(barBox.value).toBe("Redis, but shared");
  fireEvent.keyDown(box, { key: "Escape" });
  await closeOpenAsk();
});

test("past five calm rows Needs you folds behind Show N more; ship rows never fold", async () => {
  const many = Array.from({ length: 7 }, (_, index): QueueItem =>
    ask({
      id: `a${index + 10}`,
      text: `Decide thing ${index}`,
      since: NOW - (10 - index) * 60_000,
    }),
  );
  const needs = await render({ asks: [...many, ship] }).section("Needs you");
  const more = await within(needs).findByTestId("captain-needs-more");
  expect(more.textContent).toBe("Show 3 more");
  expect(within(needs).getByText("Ship the sidebar fix")).toBeTruthy();
  expect(within(needs).queryByText("Decide thing 6")).toBeNull();
  act(() => more.click());
  expect(within(needs).getByText("Decide thing 6")).toBeTruthy();
  expect(more.textContent).toBe("Show fewer");
});

test("an option's detail shows under its label in the Overview", async () => {
  const detailed: QueueItem = { ...decision, optionDetails: ["Shared by every builder", null] };
  const answer = await answering({ asks: () => [detailed] }).openAsk(/Pick the cache backend/u);
  const redis = btn(answer, /Redis/u);
  expect(redis.textContent).toContain("Shared by every builder");
  expect(redis.getAttribute("aria-description")).toContain("Shared by every builder");
  await closeOpenAsk();
});

test("a working crew row ticks its elapsed time; a crew that reported says it waits on the Captain", async () => {
  const working = task({
    key: "BBP-60",
    title: "Port the build",
    crew: crew("working", "Implement", { threadId: "thr_w", since: Date.now() - 65_000 }),
  });
  const reported = task({
    key: "BBP-61",
    title: "Fix the flake",
    crew: reportedCrew("Implement", "thr_r"),
  });
  const tasksSection = await render({ tasks: [working, reported] }).section("Tasks");
  const clock = await waitFor(() => {
    const found = tasksSection.querySelector("[data-captain-elapsed]");
    if (found === null) throw new Error("no elapsed time");
    return found;
  });
  expect(clock.textContent).toMatch(/^1m 0\ds$/u);
  const before = clock.textContent;
  await waitFor(() => expect(clock.textContent).not.toBe(before), { timeout: 2_500 });
  expect(
    btn(tasksSection, "Open BBP-61's Implement thread, waiting on Captain").className,
  ).toContain("text-timeline-accent");
  expect(tasksSection.textContent).toContain("10m ago");
});

test("a ready task whose crew reported waits on ship, not on the Captain", async () => {
  const ready = task({
    key: "BBP-62",
    title: "Ship the share button",
    ready: true,
    status: "in_review",
    crew: reportedCrew("Review", "thr_s"),
  });
  const tasksSection = await render({ tasks: [ready] }).section("Tasks");
  const crewButton = await findBtn(tasksSection, "Open BBP-62's Review thread, idle");
  expect(crewButton.className).not.toContain("text-timeline-accent");
  expect(tasksSection.textContent).not.toContain("waiting on Captain");
  expect(tasksSection.textContent).not.toContain("ago");
});

test("a plan ask shows its plan with Approve, Request changes and Hold, and sends feedback", async () => {
  const plan = ask({
    id: "a9",
    askKind: "plan",
    text: "Approve the plan for plan asks",
    detail: "1. Add the kind.\n2. Render the banner.",
    options: ["Approve", "Request changes", "Hold"],
  });
  const { openAsk, expectRpc } = answering({ asks: () => [plan] });
  const answer = await openAsk(/Approve the plan for plan asks/u);
  expect(answer.textContent).toContain("Render the banner.");
  expect(within(answer).queryByRole("button", { name: "Other…" })).toBeNull();
  expect(within(answer).queryByText("Recommended")).toBeNull();
  clickBtn(answer, "Request changes");
  const box = within(answer).getByRole("textbox", { name: "What should change in the plan" });
  type(box, "Render first.");
  fireEvent.keyDown(box, { key: "Enter", ctrlKey: true });
  await expectRpc("resolveAsk", [
    { askId: "a9", answer: "Request changes", feedback: "Render first." },
  ]);
  await closeOpenAsk();
});
