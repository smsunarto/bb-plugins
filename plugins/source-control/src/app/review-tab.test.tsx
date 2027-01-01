// @vitest-environment jsdom
import { act, cleanup, fireEvent, waitFor, within } from "@testing-library/react";
import type { ComponentType } from "react";
import { afterEach, beforeEach, expect, test, vi } from "vite-plus/test";
import {
  loadPluginApp,
  renderSlot,
  type PluginRpcTestHandlers,
} from "@get-bb/plugin-sdk/testing/app";
import { makeChangeDetail, makeChangeRow, makeKey, mapKeys } from "../../test/builders.ts";
import type { ChangeDetail, ChangeRow } from "../core/review.ts";
import { sourceControlContract } from "../contract/rpc.ts";
import { requestPlace, resetPlaces, setPlace } from "./open-review.ts";
import { resetBulkRuns } from "./page/bulk-bar.tsx";

const app = await loadPluginApp(() => import("./app.tsx"));
type ActionTab = {
  availability: string;
  component: ComponentType<{ threadId: string; environment: null; params: unknown }>;
};
const reviewTab = app.tabs.find((tab) => tab.id === "review") as unknown as ActionTab;

const key = makeKey("scott/panel");
const sibling = makeKey("scott/panel-top");
const row = makeChangeRow({
  key,
  title: "Review beside the thread",
  branch: "scott/panel",
  number: 12,
  sort: 0,
});
const detail: ChangeDetail = makeChangeDetail({
  row,
  head: "c0ffee",
  additions: 1,
  deletions: 0,
  revision: { head: "c0ffee", base: "base0000", source: { kind: "forge", number: 12 } },
  stack: [
    {
      key: sibling,
      branch: "scott/panel-top",
      number: 13,
      state: "open",
      commits: 1,
      current: false,
      unanswered: null,
    },
    {
      key,
      branch: "scott/panel",
      number: 12,
      state: "open",
      commits: 2,
      current: true,
      unanswered: null,
    },
  ],
  status: { label: "Open", tone: "open", number: 12, noPullRequest: false },
});

type Handlers = PluginRpcTestHandlers<typeof sourceControlContract>;

const RPC = {
  changeDetail: ({ keys }) => mapKeys(keys, detail),
  checksForChange: ({ keys }) => mapKeys(keys, { read: null, problem: null }),
  changeFiles: () => ({ ok: true as const, files: [], more: false }),
  changePatches: () => ({ ok: true as const, value: { files: [] } }),
  changeCommits: () => ({ ok: true as const, commits: [], more: false }),
} as Partial<Handlers> as Handlers;

function render(params: unknown, threadId = "thread-a", rpc: Partial<Handlers> = {}) {
  return renderSlot(
    reviewTab,
    { threadId, environment: null, params },
    {
      experimental_rpcContract: sourceControlContract,
      pluginId: "source-control",
      experimental_panel: { openTab: () => true },
      rpc: { ...RPC, ...rpc } as Handlers,
    },
  );
}

const selectedTab = (slot: ReturnType<typeof render>) =>
  slot.getAllByRole("tab").find((tab) => tab.getAttribute("aria-selected") === "true")?.textContent;

beforeEach(() => resetPlaces());
afterEach(() => {
  cleanup();
  resetBulkRuns();
});

test("asking again for a place reveals it again, without rebuilding the views", async () => {
  const files = ["src/a.ts", "src/b.ts"].map((path) => ({
    path,
    kind: "modified" as const,
    previousPath: null,
    additions: 1,
    deletions: 0,
    binary: false,
  }));
  const scrollTo = vi.fn();
  const original = Element.prototype.scrollTo;
  Element.prototype.scrollTo = scrollTo;
  try {
    requestPlace("thread-a", { key, tab: "files", path: "src/b.ts", line: 4 });
    const slot = render({ key }, "thread-a", {
      changeFiles: () => ({ ok: true as const, files, more: false }),
    });
    const column = await slot.findByTestId("sc-diff-column");
    await waitFor(() => expect(scrollTo).toHaveBeenCalledTimes(1));

    // The reader scrolls away; the same finding is clicked again: it is revealed again.
    act(() => requestPlace("thread-a", { key, tab: "files", path: "src/b.ts", line: 4 }));
    await waitFor(() => expect(scrollTo).toHaveBeenCalledTimes(2));
    // Moving inside the tab to the place it shows does nothing.
    act(() => setPlace("thread-a", { key, tab: "files", path: "src/b.ts", line: 4 }));
    // Nothing was rebuilt: the same diff column throughout.
    expect(slot.getByTestId("sc-diff-column")).toBe(column);
    await new Promise((settle) => requestAnimationFrame(settle));
    expect(scrollTo).toHaveBeenCalledTimes(2);
  } finally {
    Element.prototype.scrollTo = original;
  }
});

test("after a reload the tab comes back to its file and line", async () => {
  setPlace("thread-a", { key, tab: "files", path: "src/a.ts", line: 3 });
  resetPlaces({ reload: true });
  const slot = render({ key });
  await slot.findByText("Review beside the thread");
  expect(selectedTab(slot)).toMatch(/^Files/);
});

test("a Stack row steps to that branch in place inside the same Review tab", async () => {
  const siblingRow: ChangeRow = {
    ...row,
    key: sibling,
    title: "Top of stack review",
    branch: "scott/panel-top",
    number: 13,
  };
  const siblingDetail: ChangeDetail = {
    ...detail,
    row: siblingRow,
    stack: [
      {
        key: sibling,
        branch: "scott/panel-top",
        number: 13,
        state: "open",
        commits: 1,
        current: true,
        unanswered: null,
      },
      {
        key,
        branch: "scott/panel",
        number: 12,
        state: "open",
        commits: 2,
        current: false,
        unanswered: null,
      },
    ],
  };
  const slot = render({ key }, "thread-a", {
    changeDetail: ({ keys }) =>
      Object.fromEntries(keys.map((k) => [k, k === sibling ? siblingDetail : detail])),
    stackSummary: () => null,
  });
  fireEvent.click(await slot.findByTestId("sc-review-signals"));
  const stackSection = await slot.findByTestId("sc-rail-stack");
  fireEvent.click(within(stackSection).getByRole("button", { name: /scott\/panel-top/ }));
  expect(await slot.findByText("Top of stack review")).toBeTruthy();
  expect(slot.experimental_panelCalls).toEqual([]);
  expect(selectedTab(slot)).toBe("Overview");

  // Reloading restores the stepped-to branch inside the same Review tab slot.
  cleanup();
  resetPlaces({ reload: true });
  const reloaded = render({ key }, "thread-a", {
    changeDetail: ({ keys }) =>
      Object.fromEntries(keys.map((k) => [k, k === sibling ? siblingDetail : detail])),
    stackSummary: () => null,
  });
  expect(await reloaded.findByText("Top of stack review")).toBeTruthy();
});

test("opened from the launcher with no Change, the tab points to Source Control", async () => {
  const slot = render(null);
  fireEvent.click(await slot.findByRole("button", { name: "Open Source Control" }));
  expect(slot.experimental_panelCalls).toEqual([
    {
      method: "openTab",
      options: { tab: { id: "changes", context: { kind: "thread" }, availability: "fixed" } },
    },
  ]);
});
