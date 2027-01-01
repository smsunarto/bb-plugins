// @vitest-environment jsdom
/**
 * What each page and dialog shows while a value is read for the first time: a shimmer in its place,
 * never an error, "Offline", an empty state, a zero, or a wrong button. Every test holds a read
 * open. The ids in the names are the rows of the loading scan (BBP-208).
 */
import { resetHeaderBarRegistry } from "@bb-plugins/header-bar";
import { act, cleanup, fireEvent, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, test, vi } from "vite-plus/test";
import { crewTag, type CaptainTaskItem, type RoutineRow } from "../contract/rpc.ts";
import { openAdopt, type AdoptData } from "./adopt.ts";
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

const planPage = (rpc: Rpc) =>
  A.renderCaptainSlot(
    planTab,
    { threadId: CAPTAIN, environment: null, params: { askId: "a3" } },
    { pluginId: "captain", rpc },
  );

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
