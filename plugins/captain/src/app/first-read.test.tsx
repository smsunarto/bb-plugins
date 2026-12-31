// @vitest-environment jsdom
/**
 * What each page and dialog shows while a value is read for the first time: a shimmer in its place,
 * never an error, "Offline", an empty state, a zero, or a wrong button. Every test holds a read
 * open. The ids in the names are the rows of the loading scan (BBP-208).
 */
import { getResolvedHeaderBar, resetHeaderBarRegistry } from "@bb-plugins/header-bar";
import { act, cleanup, fireEvent, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, test, vi } from "vite-plus/test";
import type { QueueItem } from "../contract/queue.ts";
import { CAPTAINS_TAG, crewTag, type CaptainTaskItem, type RoutineRow } from "../contract/rpc.ts";
import { openAdopt, type AdoptData } from "./adopt.tsx";
import * as A from "../../test/app-fixtures.ts";

// bb's Markdown before its code has loaded: an empty busy box that takes the class it is given.
const markdown = vi.hoisted(() => ({ loaded: false }));
vi.mock(import("@get-bb/plugin-sdk/app"), async (original) => ({
  ...(await original()),
  Markdown: (({ content, className }: { content: string; className?: string }) =>
    markdown.loaded ? (
      <div className={className}>{content}</div>
    ) : (
      <div aria-busy="true" className={className} />
    )) as never,
}));

const { CAPTAIN, ui: U } = A;
const slots = await A.loadCaptainSlots();
const planTab = slots.app.tabs.find(({ id }) => id === "plan")!;
const never = () => new Promise<never>(() => {});
const SHIMMER = ".animate-pulse";
const shimmers = (root: ParentNode) => root.querySelectorAll(SHIMMER).length;
const WRONG = /offline|couldn't|retry|nothing needs|no open tasks|drive is empty|warming|error/iu;

beforeEach(() => {
  localStorage.clear();
  markdown.loaded = false;
});
afterEach(() => {
  const cancel = [...document.querySelectorAll("button")].find((b) => b.textContent === "Cancel");
  if (cancel) act(() => fireEvent.click(cancel));
  cleanup();
  resetHeaderBarRegistry();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

type Rpc = Record<string, (...args: never[]) => unknown>;
type Overview = Parameters<typeof A.renderCaptainOverview>[1];
function overview(rpc: Rpc = {}, options: Omit<Overview, "rpc"> = {}) {
  const slot = A.renderCaptainOverview(slots.overview, {
    ...options,
    rpc: { ...A.EMPTY_OVERVIEW_RPC, routinePresets: () => ({ presets: [] }), ...rpc },
  });
  const section = (name: string) => slot.findByRole("region", { name });
  return { slot, section };
}
const tasksOf = (tasks: CaptainTaskItem[], extra: object = {}) => ({
  ...A.EMPTY_TASKS,
  tasks,
  total: tasks.length,
  ...extra,
});
const heading = (section: HTMLElement) =>
  section.querySelector<HTMLElement>("[data-overview-toggle]")!;
const status = (root: ParentNode) =>
  root.querySelector("[data-captain-loading-status]")?.textContent;

const planPage = (rpc: Rpc) =>
  A.renderCaptainSlot(
    planTab,
    { threadId: CAPTAIN, environment: null, params: { askId: "a3" } },
    { pluginId: "captain", rpc },
  );

const { useVisible } = slots.overview as unknown as {
  useVisible: (props: { threadId: string; environment: null }) => boolean;
};
function visibility(threadId: string, rpc: Rpc) {
  const Probe = () => <i>{String(useVisible({ threadId, environment: null }))}</i>;
  return A.renderCaptainSlot({ component: Probe }, {}, { pluginId: "captain", rpc });
}

/** Reads the Captain list once, as the sidebar's thread menus do on every page. */
async function sidebarSaw(ids: string[]) {
  const input = { threadIds: [], experimental_threads: [] };
  const Sidebar = () => <i>{slots.adoptAction.useData!(input) ? "read" : "unread"}</i>;
  const slot = A.renderCaptainSlot(
    { component: Sidebar },
    {},
    { pluginId: "captain", rpc: { captains: () => ({ ids }) } },
  );
  await slot.findByText("read");
  slot.unmount();
}

test("captain-1: a Captain's tab is there from the first frame, and goes only once the list says so", async () => {
  await sidebarSaw([CAPTAIN]);
  expect(visibility(CAPTAIN, { captains: never }).container.textContent).toBe("true");
  cleanup();
  expect(visibility("thr_other", { captains: never }).container.textContent).toBe("false");
  cleanup();
  const list = A.deferred<{ ids: string[] }>();
  const gone = visibility(CAPTAIN, { captains: () => list.promise });
  expect(gone.container.textContent).toBe("true");
  list.resolve({ ids: ["thr_other"] });
  await gone.findByText("false");
});

test("captain-1: a tab shown from memory shows no refusal before the list is read", async () => {
  const refuse = () => {
    throw new Error("thr_captain is not a live Captain");
  };
  const reads = { asks: refuse, notes: refuse, crew: refuse, tasks: refuse, drive: refuse };
  const list = A.deferred<{ ids: string[] }>();
  const { slot, section } = overview({
    ...reads,
    routines: refuse,
    captains: () => list.promise,
  });
  await waitFor(() => expect(U.inputsOf(slot, "drive")).toHaveLength(1));
  await U.settle(20);
  U.noText(slot.container, WRONG);
  expect(shimmers(slot.container)).toBeGreaterThan(8);
  list.resolve({ ids: [CAPTAIN] });
  await within(await section("Drive")).findByText(/Couldn't load · thr_captain is not/u);
  await within(await section("Tasks")).findByText(/Couldn't load/u);
  cleanup();

  const plans = A.deferred<{ ids: string[] }>();
  const plan = planPage({ asks: refuse, captains: () => plans.promise });
  await waitFor(() => expect(U.inputsOf(plan, "asks")).toHaveLength(1));
  await U.settle(20);
  expect(plan.queryByRole("alert")).toBeNull();
  expect(shimmers(plan.container)).toBe(3);
  plans.resolve({ ids: [CAPTAIN] });
  await plan.findByRole("alert");
});

test("captain-2: a page still making its first connection is loading, not offline", async () => {
  const held = { asks: never, notes: never, crew: never, tasks: never, drive: never };
  const { slot, section } = overview({ ...held, routines: never }, { connection: "connecting" });
  for (const name of ["Needs you", "Tasks", "Routines", "Drive"]) {
    const el = await section(name);
    // One in the count's place, and the rows or cards under it.
    expect(shimmers(heading(el))).toBe(1);
    expect(shimmers(el)).toBeGreaterThan(2);
  }
  U.noText(slot.container, WRONG);
  // Said once for the page, and only while it loads.
  await waitFor(() => expect(status(slot.container)).toBe("Loading the Overview…"));
  expect(slot.container.querySelectorAll("[data-captain-loading-status]")).toHaveLength(1);
  cleanup();

  const loaded = overview({}, { connection: "connecting" });
  await loaded.slot.findByText("Nothing needs you.");
  await waitFor(() => expect(status(loaded.slot.container)).toBe(""));
  U.noText(loaded.slot.container, /offline/iu);
  expect(shimmers(loaded.slot.container)).toBe(0);
});

test("a section keeps the height it last loaded at, so nothing under it moves on the next visit", async () => {
  const sizes = A.mockResizeObserver();
  const first = overview();
  await first.slot.findByText("Nothing needs you.");
  const needs = await first.section("Needs you");
  const measured = [...sizes.subs.values()].flat().filter((el) => needs.contains(el));
  expect(measured).toHaveLength(1);
  // Zero while the tab is hidden: not a height to keep.
  sizes.notify(() => ({ contentRect: { height: 0 } as DOMRect }));
  const drive = await first.section("Drive");
  sizes.notify((el) => ({
    contentRect: { height: needs.contains(el) ? 162 : drive.contains(el) ? 2_000 : 0 } as DOMRect,
  }));
  // Measured once: a row opened later does not count.
  sizes.notify((el) => ({ contentRect: { height: needs.contains(el) ? 400 : 0 } as DOMRect }));
  cleanup();

  const next = overview({ asks: never, notes: never, crew: never, tasks: never, drive: never });
  const held = async (name: string) =>
    (await next.section(name)).querySelector<HTMLElement>("[aria-busy]")!;
  expect((await held("Needs you")).style.minHeight).toBe("162px");
  expect((await held("Needs you")).children).toHaveLength(2);
  // A long section does not leave a page of blank space.
  expect((await held("Drive")).style.minHeight).toBe("640px");
  expect((await held("Tasks")).style.minHeight).toBe("");
  cleanup();

  // Nor does a taller one that is already stored.
  const [key] = Object.entries(localStorage).find(([, value]) => value.includes("640"))!;
  // What is no height is left out.
  localStorage.setItem(key, JSON.stringify({ drive: 5_000, tasks: "90", needs: 0, routines: -8 }));
  const later = overview({
    asks: never,
    notes: never,
    crew: never,
    tasks: never,
    routines: never,
    drive: never,
  });
  const minHeight = async (name: string) =>
    (await later.section(name)).querySelector<HTMLElement>("[aria-busy]")!.style.minHeight;
  expect(await minHeight("Drive")).toBe("640px");
  for (const name of ["Tasks", "Needs you", "Routines"]) expect(await minHeight(name)).toBe("");
});

test("a repo that failed leaves no word that every task is in Needs you", async () => {
  const task = A.makeTaskItem({ key: "BBP-1", title: "Asked about", crew: null, status: "todo" });
  const ask = A.makeAsk({ task: "BBP-1" });
  let extra: object = {};
  const { slot, section } = overview({
    asks: () => ({ items: [ask] }),
    tasks: () => tasksOf([task], extra),
  });
  const tasks = await section("Tasks");
  await within(tasks).findByText("Every open task is in Needs you.");
  extra = { unavailable: ["bb-plugins"] };
  await slot.behavior.experimental_invalidateRpc([crewTag(CAPTAIN)]);
  await within(tasks).findByText(/Couldn't load bb-plugins/u);
  U.noText(tasks, "Every open task");
});

test("captain-4: tasks the Tasks plugin is still loading shimmer, and come in by themselves", async () => {
  let answer: object = tasksOf([], { loading: true });
  const { slot, section } = overview({ tasks: () => answer });
  const tasks = await section("Tasks");
  await slot.findByText("Nothing needs you.");
  await waitFor(() => expect(U.inputsOf(slot, "tasks")).toHaveLength(1));
  U.noText(tasks, WRONG);
  U.noText(heading(tasks), "0");
  expect(shimmers(tasks)).toBe(7);

  // One repo is in, another still loads: its rows show, with one more place under them.
  const one = A.makeTaskItem({ key: "BBP-1", title: "First repo", crew: null, status: "todo" });
  answer = tasksOf([one], { loading: true });
  await slot.behavior.experimental_invalidateRpc([crewTag(CAPTAIN)]);
  await within(tasks).findByText("First repo");
  expect(shimmers(heading(tasks))).toBe(1);
  expect(shimmers(tasks)).toBe(3);

  answer = tasksOf([one, A.makeTaskItem({ key: "BBP-2", title: "Second repo", crew: null })]);
  await slot.behavior.experimental_invalidateRpc([crewTag(CAPTAIN)]);
  await within(tasks).findByText("Second repo");
  U.hasText(heading(tasks), "2");
  expect(shimmers(tasks)).toBe(0);

  // Tasks starts again behind the page: the rows stay.
  answer = tasksOf([], { loading: true });
  await slot.behavior.experimental_invalidateRpc([crewTag(CAPTAIN)]);
  await waitFor(() => expect(U.inputsOf(slot, "tasks")).toHaveLength(4));
  await U.settle(20);
  U.hasText(tasks, "First repo", "Second repo");
  expect(shimmers(tasks)).toBe(0);
  cleanup();

  // A failed refresh of a partial list is a failure, with nothing left loading.
  const partial = tasksOf([one], { loading: true });
  let fail = false;
  const broken = overview({
    tasks: () => {
      if (fail) throw new Error("Tasks is offline");
      return partial;
    },
  });
  const other = await broken.section("Tasks");
  await within(other).findByText("First repo");
  fail = true;
  await broken.slot.behavior.experimental_invalidateRpc([crewTag(CAPTAIN)]);
  await within(other).findByText(/Couldn't refresh/u);
  U.hasText(other, "First repo");
  expect(shimmers(other)).toBe(0);
  expect(heading(other).textContent).not.toMatch(/\d/u);
  cleanup();

  // A problem with the crew is about rows on screen, and a repo that failed says so at once.
  let listing: object = tasksOf([], { loading: true, crewError: "bb is still loading its tasks" });
  const mixed = overview({ tasks: () => listing });
  const third = await mixed.section("Tasks");
  await mixed.slot.findByText("Nothing needs you.");
  await waitFor(() => expect(U.inputsOf(mixed.slot, "tasks")).toHaveLength(1));
  await U.settle(20);
  U.noText(third, WRONG);
  U.noText(third, /crew/iu);
  listing = tasksOf([], { loading: true, unavailable: ["game-studio"] });
  await mixed.slot.behavior.experimental_invalidateRpc([crewTag(CAPTAIN)]);
  await within(third).findByText("Couldn't load game-studio");
  U.noText(third, /no open tasks/iu);
  expect(shimmers(third)).toBe(3);
});

test("captain-4: Retry after a first load that failed shows the shimmer again, not the old error", async () => {
  let answer: () => object = () => tasksOf([], { loading: true });
  const { slot, section } = overview({ tasks: () => answer() });
  const tasks = await section("Tasks");
  await waitFor(() => expect(U.inputsOf(slot, "tasks")).toHaveLength(1));
  answer = () => {
    throw new Error("Tasks is offline");
  };
  await slot.behavior.experimental_invalidateRpc([crewTag(CAPTAIN)]);
  await within(tasks).findByText(/Tasks is offline/u);
  expect(shimmers(tasks)).toBe(0);
  answer = never as never;
  fireEvent.click(within(tasks).getByRole("button", { name: "Retry" }));
  await waitFor(() => expect(shimmers(tasks)).toBeGreaterThan(0));
  U.noText(tasks, WRONG);
});

test("captain-4: tasks on screen stay when Needs you is read again after a failure", async () => {
  const again = A.deferred<{ items: QueueItem[] }>();
  let reads = 0;
  const mine = A.makeTaskItem({ key: "BBP-1", title: "On screen" });
  const { slot, section } = overview({
    tasks: () => tasksOf([mine]),
    crew: () => {
      if (++reads === 1) throw new Error("bb did not list the crew");
      return again.promise;
    },
  });
  const tasks = await section("Tasks");
  const row = await within(tasks).findByText("On screen");
  act(() =>
    U.clickBtn(slot.container.querySelector<HTMLElement>('[data-section="needs"]')!, "Retry"),
  );
  await waitFor(() => expect(reads).toBe(2));
  await U.settle(20);
  expect(tasks.contains(row)).toBe(true);
  U.hasText(heading(tasks), "1");
  expect(shimmers(tasks)).toBe(0);
  again.resolve({ items: [] });
  await slot.findByText("Nothing needs you.");
  expect(tasks.contains(row)).toBe(true);
});

test("captain-4: Tasks does not say all is in Needs you while a repo still loads", async () => {
  const mine = A.makeTaskItem({ key: "PLUG-8", title: "Waits for you" });
  let answer = tasksOf([mine], { loading: true });
  const { slot, section } = overview({
    asks: () => ({ items: [A.makeAsk()] }),
    tasks: () => answer,
  });
  const tasks = await section("Tasks");
  await slot.findByText("Pick the cache backend");
  await waitFor(() => expect(shimmers(tasks)).toBe(3));
  U.noText(tasks, /every open task/iu);
  answer = tasksOf([mine]);
  await slot.behavior.experimental_invalidateRpc([crewTag(CAPTAIN)]);
  await within(tasks).findByText("Every open task is in Needs you.");
});

test("captain-7: a Captain's child not read yet gets one place in the menu, not an Adopt that turns grey", () => {
  const item = (o: Partial<AdoptData>) =>
    slots.adoptAction.item({
      thread: { id: "thr_side", projectId: "p", parentThreadId: CAPTAIN, archivedAt: null },
      data: { captains: new Set([CAPTAIN]), crewOf: {}, crewFailed: false, ...o },
    } as never);
  expect(item({})).toMatchObject({ disabled: true, detail: "Loading…" });
  expect(item({ crewOf: { thr_side: CAPTAIN } })).toMatchObject({ disabled: true });
  // A failed read is not a load, and the dialog says what is wrong.
  expect(item({ crewFailed: true })?.disabled).toBeUndefined();
});

const adoptOptions = {
  thread: { id: "thr_side", title: "Fix the flicker", projectId: "proj_plugins" },
  captains: [
    {
      id: CAPTAIN,
      name: "Plugins",
      repos: [{ key: "BBP", name: "bb-plugins", bbProjectId: "proj_plugins" }],
      tasks: [],
      blockers: [],
    },
  ],
  roles: [{ value: "implement", label: "Implement" }],
  tasksError: null,
  current: null,
};
function adoptDialog(rpc: Rpc) {
  const slot = A.renderCaptainSlot(
    slots.adoptOverlay,
    {},
    { pluginId: "captain", rpc: { captains: () => ({ ids: [CAPTAIN] }), ...rpc } },
  );
  act(() => openAdopt("thr_side"));
  return slot;
}

test("captain-8: the Adopt dialog reads again while tasks load, on a page that shows, and a form in use stays", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval"] });
  try {
    let answer: object = { ...adoptOptions, loading: true };
    const slot = adoptDialog({ adoptOptions: () => answer });
    const reads = () => U.inputsOf(slot, "adoptOptions").length;
    await act(async () => void (await vi.advanceTimersByTimeAsync(20)));
    expect(reads()).toBe(1);
    expect(U.queryId(slot, "captain-adopt-loading")).not.toBeNull();
    expect(slot.queryByLabelText("Task")).toBeNull();
    U.noText(document.body, WRONG);

    const hidden = vi.spyOn(document, "hidden", "get").mockReturnValue(true);
    await act(async () => void (await vi.advanceTimersByTimeAsync(2_300)));
    expect(reads()).toBe(1);
    hidden.mockRestore();
    answer = adoptOptions;
    await act(async () => void (await vi.advanceTimersByTimeAsync(2_300)));
    expect(reads()).toBe(2);
    U.setField(slot, "Title", (slot.getByLabelText("Title"), "Typed by the user"));
    await act(async () => void (await vi.advanceTimersByTimeAsync(2_300)));
    expect(reads()).toBe(2);

    answer = { ...adoptOptions, loading: true };
    await slot.behavior.experimental_invalidateRpc([CAPTAINS_TAG]);
    await act(async () => void (await vi.advanceTimersByTimeAsync(20)));
    expect(reads()).toBe(3);
    expect(U.field(slot, "Title").value).toBe("Typed by the user");
  } finally {
    vi.useRealTimers();
  }
});

test("captain-8: the Adopt dialog stops reading again at an error, until Retry", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval"] });
  try {
    let answer: () => object = () => ({ ...adoptOptions, loading: true });
    const slot = adoptDialog({ adoptOptions: () => answer() });
    const reads = () => U.inputsOf(slot, "adoptOptions").length;
    await act(async () => void (await vi.advanceTimersByTimeAsync(20)));
    expect(reads()).toBe(1);
    answer = () => {
      throw new Error("bb is restarting");
    };
    await act(async () => void (await vi.advanceTimersByTimeAsync(2_300)));
    expect(slot.getByText("bb is restarting")).toBeTruthy();
    const failed = reads();
    await act(async () => void (await vi.advanceTimersByTimeAsync(2_300)));
    expect(reads()).toBe(failed);
    const again = A.deferred<object>();
    answer = () => again.promise;
    fireEvent.click(slot.getByRole("button", { name: "Retry" }));
    await act(async () => void (await vi.advanceTimersByTimeAsync(20)));
    expect(reads()).toBe(failed + 1);
    expect(slot.queryByText("bb is restarting")).toBeNull();
    expect(U.queryId(slot, "captain-adopt-loading")).not.toBeNull();
    await act(async () => {
      again.resolve({ ...adoptOptions, loading: true });
      await vi.advanceTimersByTimeAsync(20);
    });
    answer = () => adoptOptions;
    await act(async () => void (await vi.advanceTimersByTimeAsync(2_300)));
    expect(slot.getByLabelText("Task")).toBeTruthy();
  } finally {
    vi.useRealTimers();
  }
});

test("captain-21: the Adopt dialog's placeholder has a place for each field of its form", async () => {
  const slot = adoptDialog({ adoptOptions: never });
  const fields = (await U.findId(slot, "captain-adopt-loading")).children;
  // Task, Title, Role, what to do with it, then the buttons.
  expect(fields).toHaveLength(5);
  expect([...fields].map((field) => shimmers(field))).toEqual([2, 2, 2, 3, 2]);
  await waitFor(() => expect(status(document)).toBe("Loading…"));
  act(() => U.clickBtn(document.body, "Close"));
  cleanup();

  const two = adoptDialog({ adoptOptions: never, captains: () => ({ ids: [CAPTAIN, "thr_b"] }) });
  await waitFor(() => expect(U.byId(two, "captain-adopt-loading").children).toHaveLength(6));
  act(() => U.clickBtn(document.body, "Close"));
});

const thread = (id: string, parentThreadId: string | null) => ({
  id,
  parentThreadId,
  displayTitle: id,
});
function header(threadId: string, parent: string | null, rpc: Rpc) {
  return A.renderCaptainSlot(
    slots.headerRow,
    { threadId, projectId: "proj_plugins", environment: null },
    {
      pluginId: "captain",
      experimental_panel: { openTab: () => true },
      experimental_panelTabs: { open: false, selectedKey: null, tabs: [] },
      sidebarThreads: { threads: [thread(threadId, parent)] } as never,
      rpc: { captains: () => ({ ids: [CAPTAIN] }), crewOf: never, crewRoster: never, ...rpc },
    },
  );
}
const lineage = (threadId: string) => getResolvedHeaderBar(threadId).slots.lineage?.testId;

test("captain-14: a crew thread never opened here holds its bar while its Captain is read", async () => {
  header("thr_crew", CAPTAIN, {});
  await waitFor(() => expect(lineage("thr_crew")).toBe("captain-hb-loading"));
  cleanup();
  // Before the Captain list is read too, once this browser has seen the Captain.
  await sidebarSaw([CAPTAIN]);
  header("thr_crew2", CAPTAIN, { captains: never });
  expect(lineage("thr_crew2")).toBe("captain-hb-loading");
  // So is a Captain's own bar, which has no parent to go by.
  header(CAPTAIN, null, { captains: never });
  expect(lineage(CAPTAIN)).toBe("captain-hb-loading");
  // Any other child keeps the bar it has.
  const other = header("thr_child", "thr_parent", {});
  await waitFor(() => expect(U.inputsOf(other, "crewOf")).toHaveLength(1));
  expect(getResolvedHeaderBar("thr_child").isEmpty).toBe(true);
});

const PLAN = A.makeAsk({
  id: "a3",
  askKind: "plan",
  text: "Approve the plan",
  detail: "## Steps\n\nAdd the kind.\n\nRender it.",
  options: ["Approve", "Request changes", "Hold"],
});
const reserve = (root: ParentNode) => root.querySelector("[data-plan-reserve]")!;

test("captain-15: text whose Markdown is still loading shimmers line by line in the Plan tab and the Overview", async () => {
  const slot = planPage(A.buildBannerRpc({ asks: [PLAN] }) as never);
  await slot.findByRole("heading", { name: PLAN.text });
  expect(shimmers(reserve(slot.container))).toBe(3);
  expect(reserve(slot.container).previousElementSibling?.className).toContain("aria-busy:hidden");
  cleanup();

  const { slot: page } = overview({
    asks: () => ({ items: [A.makeAsk({ detail: "One.\n\nTwo." })] }),
  });
  await U.clickFound(page, /Pick the cache backend/u);
  expect(shimmers(reserve(page.container))).toBe(2);
});

test("captain-15, captain-26: the banner keeps the place of its text and images, and never shimmers", async () => {
  const asks = [A.makeAsk({ detail: `Before\n\n${A.itemImage("1", "one")}` })];
  const { slot } = A.renderCaptainBanner(slots.banner, { asks, rpc: A.imageRpc });
  await slot.findByAltText("one");
  expect(reserve(slot.container).querySelector("[data-text]")).toHaveProperty(
    "dataset.text",
    "Before",
  );
  expect(shimmers(slot.container)).toBe(0);
});

test("captain-26: an image in the Overview shimmers in its box until it loads", async () => {
  markdown.loaded = true;
  const { slot } = overview({
    asks: () => ({ items: [A.makeAsk({ id: "a7", detail: A.itemImage("1", "one") })] }),
    ...A.imageRpc,
  });
  await U.clickFound(slot, /Pick the cache backend/u);
  const image = await slot.findByAltText("one");
  const box = image.closest<HTMLElement>("[data-captain-image]")!;
  expect(shimmers(box)).toBe(1);
  fireEvent.load(image);
  expect(shimmers(box)).toBe(0);
});

test("captain-16: Needs you gives no count while crew is still read, and new items come under the first", async () => {
  const crew = A.deferred<{ items: QueueItem[] }>();
  const { section } = overview({
    asks: () => ({ items: [A.makeAsk()] }),
    crew: () => crew.promise,
  });
  const needs = await section("Needs you");
  const first = await within(needs).findByText("Pick the cache backend");
  U.noText(heading(needs), "1");
  expect(shimmers(heading(needs))).toBe(1);
  U.follows(first, needs.querySelector<HTMLElement>("[aria-busy]")!);
  crew.resolve({ items: [A.makeBlocked()] });
  await waitFor(() => U.hasText(heading(needs), "2"));
  expect(shimmers(needs)).toBe(0);
});

test("captain-17: Tasks waits for Needs you, so no task shows there and then moves", async () => {
  const asks = A.deferred<{ items: QueueItem[] }>();
  const mine = A.makeTaskItem({ key: "PLUG-8", title: "Waits for you" });
  const other = A.makeTaskItem({ key: "PLUG-9", title: "Runs on" });
  const { slot, section } = overview({
    asks: () => asks.promise,
    tasks: () => tasksOf([mine, other]),
  });
  const tasks = await section("Tasks");
  await waitFor(() => expect(U.inputsOf(slot, "tasks")).toHaveLength(1));
  await U.settle(20);
  U.noText(tasks, "Waits for you");
  expect(shimmers(tasks)).toBe(7);
  asks.resolve({ items: [A.makeAsk()] });
  await within(tasks).findByText("Runs on");
  U.noText(tasks, "Waits for you");
  U.hasText(heading(tasks), "1");
  cleanup();

  // A Needs you read that failed will not say more: the tasks show.
  const failed = overview({
    tasks: () => tasksOf([other]),
    crew: () => {
      throw new Error("crew unavailable");
    },
  });
  await within(await failed.section("Tasks")).findByText("Runs on");
});

test("captain-18: the routine presets hold their cards' place, and a failed read draws none", async () => {
  const presets = A.deferred<{ presets: object[] }>();
  const { section } = overview({ routinePresets: () => presets.promise });
  const routines = await section("Routines");
  await within(routines).findByText(/start from one of these/u);
  expect(U.byId(routines, "captain-routine-presets-loading").children).toHaveLength(4);
  presets.resolve({
    presets: [
      { key: "k", name: "Week plan", description: "d", cron: "0 9 * * 1", instruction: "i" },
    ],
  });
  await U.findId(routines, "captain-routine-presets");
  expect(U.queryId(routines, "captain-routine-presets-loading")).toBeNull();
  cleanup();

  const failed = overview({
    routinePresets: () => {
      throw new Error("no presets");
    },
  });
  const el = await failed.section("Routines");
  await within(el).findByText(/start from one of these/u);
  await waitFor(() => expect(U.queryId(el, "captain-routine-presets-loading")).toBeNull());
});

test("captain-19, captain-27: a routine whose schedule is still read is neither on nor off", async () => {
  const row = (o: Partial<RoutineRow>) => ({
    routines: [A.makeRoutine({ automation: null, scheduleLoading: true, ...o })],
    serverTimezone: "UTC",
  });
  let answer = row({});
  const { slot, section } = overview({
    routines: () => answer,
    routineRuns: () => ({ runs: [] }),
  });
  const routines = await section("Routines");
  await U.clickFound(routines, /Stalled crew sweep/u);
  expect(within(routines).queryByRole("switch")).toBeNull();
  U.noText(routines, /loading schedule|paused/iu);
  U.noBtns(routines, "Pause", "Resume");
  U.hasText(routines, "Every weekday at 9:00 AM");
  const panel = U.byId(routines, "captain-routine-panel");
  await within(panel).findByText(/None yet/u);
  // The clock, the next run and the switch in the row; the next run and Pause in the panel.
  expect(shimmers(routines) - shimmers(panel)).toBe(3);
  expect(shimmers(panel)).toBe(2);

  answer = row({
    scheduleLoading: false,
    automation: { enabled: true, nextRunAt: Date.now() + 3_600_000, lastRunAt: null },
  });
  await slot.behavior.experimental_invalidateRpc([`routines:${CAPTAIN}`]);
  expect(U.checked(await within(routines).findByRole("switch"))).toBe("true");
  expect(U.btn(routines, "Pause")).not.toBeNull();
  expect(shimmers(routines)).toBe(0);
});

test("Retry after a failed first read shows the shimmer again, not the old error", async () => {
  const fail = () => {
    throw new Error("bb is restarting");
  };
  const failing = Object.fromEntries(
    ["asks", "notes", "crew", "tasks", "routines", "drive"].map((read) => [read, fail]),
  );
  let options: () => unknown = fail;
  let asks: () => unknown = fail;
  let drive: () => unknown = fail;
  const surfaces: [open: () => ReturnType<typeof planPage>, hold: () => void][] = [
    [() => planPage({ asks: () => asks() }), () => (asks = never)],
    [() => adoptDialog({ adoptOptions: () => options() }), () => (options = never)],
    [() => overview({ ...failing, drive: () => drive() }).slot, () => (drive = never)],
  ];
  for (const [open, hold] of surfaces) {
    const slot = open();
    const buttons = await slot.findAllByRole("button", { name: "Retry" });
    const root = buttons.at(-1)!.closest("section, [role=dialog]") ?? slot.container;
    expect(shimmers(root)).toBe(0);
    hold();
    fireEvent.click(buttons.at(-1)!);
    await waitFor(() => expect(shimmers(root)).toBeGreaterThan(0));
    U.noText(root, /restarting|retry/iu);
    cleanup();
  }
});
