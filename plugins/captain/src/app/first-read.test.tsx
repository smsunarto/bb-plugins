// @vitest-environment jsdom
/**
 * What each page and dialog shows while a value is read for the first time: a shimmer in its place,
 * never an error, "Offline", an empty state, a zero, or a wrong button. Every test holds a read
 * open. The ids in the names are the rows of the loading scan (BBP-208).
 */
import { resetHeaderBarRegistry } from "@bb-plugins/header-bar";
import { act, cleanup, fireEvent } from "@testing-library/react";
import { afterEach, beforeEach, expect, test, vi } from "vite-plus/test";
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
const SHIMMER = ".animate-pulse";
const shimmers = (root: ParentNode) => root.querySelectorAll(SHIMMER).length;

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

const planPage = (rpc: Rpc) =>
  A.renderCaptainSlot(
    planTab,
    { threadId: CAPTAIN, environment: null, params: { askId: "a3" } },
    { pluginId: "captain", rpc },
  );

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
