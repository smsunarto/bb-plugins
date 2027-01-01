// @vitest-environment jsdom
import { act, cleanup, fireEvent, waitFor } from "@testing-library/react";
import { afterEach, beforeAll, beforeEach, expect, it, vi } from "vite-plus/test";
import { failedRead, mountUnanswered } from "@bb-plugins/testing/unanswered";
import { renderSlot } from "@get-bb/plugin-sdk/testing/app";
import { USAGE_TAG } from "../../contract/tags";
import { NO_USAGE, reportOf, type UsageStats } from "../../core/reply/usage";

type Panel = typeof import("./UsagePanel");
let UsagePanel: Panel["UsagePanel"];
// The page keeps its last numbers; each test starts without any.
beforeEach(async () => {
  vi.resetModules();
  ({ UsagePanel } = await import("./UsagePanel"));
});

beforeAll(() => {
  vi.stubGlobal(
    "IntersectionObserver",
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

const report = reportOf([
  {
    ...NO_USAGE,
    ui: 4,
    app: 1,
    tool: 2,
    broken: 1,
    components: { Card: { calls: 5, blocks: 4 }, Slider: { calls: 1, blocks: 1 } },
  },
  NO_USAGE,
]);
const done = (over: Partial<UsageStats> = {}): UsageStats => ({
  report,
  scan: null,
  error: null,
  ...over,
});

async function mount(
  usage_stats: (input: unknown) => Promise<unknown>,
  group: string | null = null,
) {
  const onOpen = vi.fn();
  const slot = await renderSlot(
    { component: UsagePanel } as never,
    { group, onOpen } as never,
    { pluginId: "genui", rpc: { usage_stats } } as never,
  );
  return {
    container: slot.container as HTMLElement,
    onOpen,
    behavior: slot.behavior,
    /** The server says the count went on. */
    counted: () => slot.behavior.experimental_invalidateRpc([USAGE_TAG]),
    /** The connection is back: bb has every read asked again. */
    async reconnect() {
      await act(() => slot.behavior.setRealtimeConnectionState("connected"));
      await slot.behavior.experimental_invalidateRpc(null);
    },
    /** Leaves the page, and opens it again. */
    leave: () => slot.lifecycle.rerender(<></>),
    open: () => slot.lifecycle.rerender(<UsagePanel group={null} onOpen={onOpen} />),
  };
}
const button = (container: HTMLElement, name: string) =>
  [...container.querySelectorAll("button")].find((one) => one.textContent === name)!;
const rows = (container: HTMLElement) =>
  [...container.querySelectorAll("li button")].map((row) => row.getAttribute("aria-label"));

it("claims nothing before the first answer", async () => {
  const { container } = await mountUnanswered(
    renderSlot as never,
    { component: UsagePanel },
    { group: null, onOpen() {} },
  );
  expect(container.querySelector(".animate-pulse")).not.toBeNull();
});

it("shimmers through the first count, saying how far it is, then shows the numbers", async () => {
  vi.useFakeTimers();
  const answers = [done({ report: null, scan: { done: 412, total: 988 } }), done()];
  const { container, counted } = await mount(async () => answers.shift());
  await act(() => vi.advanceTimersByTimeAsync(0));
  expect(container.textContent).toContain("Counting replies: 412 of 988 threads");
  expect(container.querySelector(".animate-pulse")).not.toBeNull();
  expect(rows(container)).toEqual([]);
  await counted();
  await act(() => vi.advanceTimersByTimeAsync(0));
  expect(rows(container)[0]).toBe("Card: 4 blocks, 5 calls, 1 thread");
  expect(container.querySelector(".animate-pulse")).toBeNull();
});

it("lists used components first, then the rest, and opens one", async () => {
  const { container, onOpen } = await mount(async () => done());
  await waitFor(() => expect(rows(container)).toHaveLength(report.components.length));
  const sections = [...container.querySelectorAll("section")].map((section) => [
    section.getAttribute("aria-label"),
    section.querySelectorAll("li").length,
  ]);
  expect(sections).toEqual([
    ["Used", 2],
    ["Not used", report.components.length - 2],
  ]);
  // An unused component is a name to open, not a row of zeros.
  const [used, unused] = container.querySelectorAll("section");
  expect(used!.textContent).toContain("Blocks");
  expect(unused!.textContent).not.toContain("Blocks");
  expect(unused!.querySelector("li")!.textContent).toBe(
    unused!.querySelector("li [title]")!.textContent,
  );
  fireEvent.click(container.querySelector("li button")!);
  expect(onOpen).toHaveBeenCalledWith("Card");
});

it("shows one group's components", async () => {
  const { container } = await mount(async () => done(), "Inputs");
  await waitFor(() => expect(rows(container)[0]).toBe("Slider: 1 block, 1 call, 1 thread"));
  expect(rows(container).some((row) => row!.startsWith("Card:"))).toBe(false);
  // Bars compare the components on show, so the group's most used one is full.
  expect(container.querySelector<HTMLElement>("li .bg-primary")!.style.width).toBe("100%");
});

it("says so when no reply holds UI", async () => {
  const { container } = await mount(async () => done({ report: reportOf([NO_USAGE]) }));
  await waitFor(() => expect(container.textContent).toContain("No UI in any reply yet"));
});

it("doesn't say there is no UI while threads are missing from the count", async () => {
  const { container } = await mount(async () =>
    done({ report: reportOf([NO_USAGE]), error: "1 of 2 threads couldn't be read" }),
  );
  await waitFor(() => expect(container.textContent).toContain("No UI in the replies counted"));
  expect(container.textContent).not.toContain("in any reply yet");
});

it("shimmers while a count that has found no UI goes on", async () => {
  const { container } = await mount(async () =>
    done({ report: reportOf([NO_USAGE]), scan: { done: 1, total: 2 } }),
  );
  await waitFor(() => expect(container.textContent).toContain("1 of 2 threads"));
  expect(container.textContent).not.toContain("No UI");
});

it("shows why the first count failed", async () => {
  const { container } = await mount(async () => done({ report: null, error: "bb is restarting" }));
  await waitFor(() => expect(container.textContent).toContain("bb is restarting"));
});

it("shimmers again on a retry after a first load that failed", async () => {
  const { read, retry } = failedRead();
  const { container } = await mount(read);
  await waitFor(() => expect(container.textContent).toContain("Couldn't count"));
  expect(container.textContent).toContain("The bb server didn't answer.");
  await retry(container, "Try again");
  expect(container.querySelector(".animate-pulse")).not.toBeNull();
});

it("doesn't open on the error of an earlier visit", async () => {
  await mount(async () => done({ report: null, error: "bb is restarting" }));
  await waitFor(() => expect(document.body.textContent).toContain("bb is restarting"));
  cleanup();
  const { container } = await mount(() => new Promise(() => {}));
  expect(container.textContent).not.toContain("bb is restarting");
  expect(container.querySelector(".animate-pulse")).not.toBeNull();
});

it.each([
  ["a request that fails", () => Promise.reject(new Error("offline"))],
  ["an answer without numbers", async () => done({ report: null, error: "bb is restarting" })],
])("keeps the numbers through %s", async (_, later) => {
  const answers = [async () => done()];
  const { container } = await mount(() => (answers.shift() ?? later)());
  await waitFor(() => expect(container.textContent).toContain("Count again"));
  fireEvent.click(button(container, "Count again"));
  await waitFor(() => expect(container.textContent).toContain("Couldn't count new replies."));
  expect(rows(container)[0]).toBe("Card: 4 blocks, 5 calls, 1 thread");
});

it("shows its last numbers at once when it is opened again", async () => {
  const answers = [async () => done()];
  const page = await mount(() => (answers.shift() ?? (() => new Promise(() => {})))());
  await waitFor(() => expect(rows(page.container)).not.toEqual([]));
  page.leave();
  expect(page.container.textContent).toBe("");
  page.open();
  expect(rows(page.container)[0]).toBe("Card: 4 blocks, 5 calls, 1 thread");
});

it("doesn't call an empty count complete when counting new replies failed", async () => {
  const answers = [done({ report: reportOf([NO_USAGE]) })];
  const { container } = await mount(async () => {
    if (answers.length === 0) throw new Error("offline");
    return answers.shift();
  });
  await waitFor(() => expect(container.textContent).toContain("No UI in any reply yet"));
  fireEvent.click(button(container, "Count again"));
  await waitFor(() => expect(container.textContent).toContain("Couldn't count new replies."));
  expect(container.textContent).toContain("No UI in the replies counted");
});

it.each([
  ["numbers", done(), false],
  ["incomplete numbers", done({ error: "1 of 2 threads couldn't be read" }), false],
  ["no UI", done({ report: reportOf([NO_USAGE]) }), true],
])("says it is counting from the press on, over %s", async (_, shown, shimmers) => {
  const answers = [async () => shown];
  const { container } = await mount(() => (answers.shift() ?? (() => new Promise(() => {})))());
  const again = shown.error === null ? "Count again" : "Try again";
  await waitFor(() => expect(button(container, again)).toBeDefined());
  fireEvent.click(button(container, again));
  await waitFor(() => expect(button(container, again)).toBeUndefined());
  expect(container.textContent).toMatch(shimmers ? "Counting replies…" : "Counting new replies…");
  expect(container.textContent).not.toMatch(/Counted in|Incomplete|No UI/);
  expect(container.querySelector(".animate-pulse") !== null).toBe(shimmers);
});

it("keeps its button through a request nobody asked for", async () => {
  const usage_stats = vi.fn(() => new Promise(() => {}));
  usage_stats.mockResolvedValueOnce(done());
  const { container, behavior, reconnect } = await mount(usage_stats);
  await waitFor(() => expect(container.textContent).toContain("Count again"));
  await act(() => behavior.setRealtimeConnectionState("reconnecting"));
  void reconnect();
  await waitFor(() => expect(usage_stats).toHaveBeenCalledTimes(2));
  expect(button(container, "Count again")).toBeDefined();
});

it("asks again on reconnect when its first request failed while disconnected", async () => {
  let fail!: (error: Error) => void;
  const usage_stats = vi.fn(async (): Promise<unknown> => done());
  usage_stats.mockReturnValueOnce(new Promise((_, reject) => (fail = reject)));
  const { container, behavior, reconnect } = await mount(usage_stats);
  await act(() => behavior.setRealtimeConnectionState("reconnecting"));
  fail(new Error("offline"));
  await waitFor(() => expect(container.textContent).toContain("The bb server didn't answer."));
  expect(usage_stats).toHaveBeenCalledTimes(1);
  await reconnect();
  await waitFor(() => expect(rows(container)).toHaveLength(report.components.length));
});

it("gives its status line one height, loading or loaded, and an ellipsis", async () => {
  vi.useFakeTimers();
  const answers = [done({ report: null, scan: { done: 412, total: 988 } }), done()];
  const { container, counted } = await mount(async () => answers.shift());
  const line = (text: string) =>
    [...container.querySelectorAll<HTMLElement>("[title]")].find((node) => node.title === text)!;
  await act(() => vi.advanceTimersByTimeAsync(0));
  expect(line("Counting replies: 412 of 988 threads")).toBeDefined();
  const loading = line("Counting replies: 412 of 988 threads");
  const row = loading.parentElement!.className;
  // `text-overflow` does nothing on a flex container.
  expect(loading.classList).toContain("truncate");
  expect(loading.classList).not.toContain("flex");
  await counted();
  await act(() => vi.advanceTimersByTimeAsync(0));
  expect(line("Counted in 2 threads.")).toBeDefined();
  expect(line("Counted in 2 threads.").parentElement!.className).toBe(row);
  // As high as the button that comes and goes in it.
  for (const size of button(container, "Count again").className.match(/\S+:min-h-11/g)!)
    expect(row).toContain(size);
});

it("keeps the numbers when a count missed threads", async () => {
  const { container } = await mount(async () => done({ error: "1 of 9 threads couldn't be read" }));
  await waitFor(() =>
    expect(container.textContent).toContain("Incomplete: 1 of 9 threads couldn't be read"),
  );
  expect(rows(container)).toHaveLength(report.components.length);
});

it("counts again on request", async () => {
  const usage_stats = vi.fn(async (_input: unknown) => done());
  const { container } = await mount(usage_stats);
  await waitFor(() => expect(container.textContent).toContain("Count again"));
  fireEvent.click(button(container, "Count again"));
  await waitFor(() => expect(usage_stats).toHaveBeenCalledWith({ refresh: true }));
});
