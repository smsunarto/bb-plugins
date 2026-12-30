// @vitest-environment jsdom
import { cleanup, fireEvent, waitFor } from "@testing-library/react";
import { afterEach, beforeAll, beforeEach, expect, it, vi } from "vite-plus/test";
import { failedRead, mountUnanswered } from "@bb-plugins/testing/unanswered";
import { renderSlot } from "@get-bb/plugin-sdk/testing/app";
import { reportOf } from "../project/usage";
import { NO_USAGE, type UsageStats } from "../core/usage";

type Panel = typeof import("./UsagePanel");
let UsagePanel: Panel["UsagePanel"];
// The page keeps its last answer; each test starts without one.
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
afterEach(cleanup);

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
    { rpc: { usage_stats } } as never,
  );
  return { container: slot.container as HTMLElement, onOpen };
}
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
  const answers = [done({ report: null, scan: { done: 412, total: 988 } }), done()];
  const { container } = await mount(async () => answers.shift());
  await waitFor(() =>
    expect(container.textContent).toContain("Counting replies: 412 of 988 threads"),
  );
  expect(container.querySelector(".animate-pulse")).not.toBeNull();
  expect(rows(container)).toEqual([]);
  await waitFor(() => expect(rows(container)[0]).toBe("Card: 4 blocks, 5 calls, 1 thread"), {
    timeout: 3_000,
  });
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

it("shows why the first count failed, and shimmers again on a retry", async () => {
  const { container } = await mount(async () => done({ report: null, error: "bb is restarting" }));
  await waitFor(() => expect(container.textContent).toContain("bb is restarting"));
  cleanup();
  const { read, retry } = failedRead();
  const failing = await mount(read);
  await waitFor(() => expect(failing.container.textContent).toContain("Couldn't count"));
  await retry(failing.container, "Try again");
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
  const again = [...container.querySelectorAll("button")].find(
    (button) => button.textContent === "Count again",
  )!;
  fireEvent.click(again);
  await waitFor(() => expect(usage_stats).toHaveBeenLastCalledWith({ refresh: true }));
});
