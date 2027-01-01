// @vitest-environment jsdom
import { act, cleanup, fireEvent, waitFor } from "@testing-library/react";
import { afterEach, beforeAll, beforeEach, expect, it, vi } from "vite-plus/test";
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
