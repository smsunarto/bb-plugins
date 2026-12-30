// @vitest-environment jsdom
import { act, cleanup, fireEvent, waitFor, within } from "@testing-library/react";
import type { ComponentType } from "react";
import { changeKeySchema, type ChangeKey } from "../core/ids.ts";
import { afterEach, beforeEach, expect, test, vi } from "vite-plus/test";
import {
  loadPluginApp,
  renderSlot,
  type PluginRpcTestHandlers,
} from "@get-bb/plugin-sdk/testing/app";
import { makeChangeDetail, makeChangeRow, makeKey, mapKeys } from "../../test/builders.ts";
import type { ChangeDetail, ChangeRow } from "../core/review.ts";
import { sourceControlContract } from "../contract/rpc.ts";
import { requestPlace, resetPlaces, setPlace, useOpenReview } from "./open-review.ts";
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

function Opener({ targets }: { targets: { label: string; key: ChangeKey; path?: string }[] }) {
  const openReview = useOpenReview("thread-a");
  return targets.map((target) => (
    <button
      key={target.label}
      type="button"
      onClick={() => openReview({ key: target.key, tab: "files", path: target.path })}
    >
      {target.label}
    </button>
  ));
}

test("opening one Change twice asks bb for the same tab; another Change gets its own", () => {
  const slot = renderSlot(
    { component: Opener },
    {
      targets: [
        { label: "a.ts", key, path: "src/a.ts" },
        { label: "b.ts", key, path: "src/b.ts" },
        { label: "sibling", key: sibling },
      ],
    },
    { pluginId: "source-control", experimental_panel: { openTab: () => true } },
  );
  for (const label of ["a.ts", "b.ts", "sibling"])
    fireEvent.click(slot.getByRole("button", { name: label }));
  // bb focuses an open action tab whose params match, so params alone decide reuse.
  const params = slot.experimental_panelCalls.map((call) =>
    call.method === "openTab" ? call.options.params : null,
  );
  expect(params).toEqual([{ key }, { key }, { key: sibling }]);
});

test("the tab lands where an entry point asks, and moves inside without leaving the thread", async () => {
  requestPlace("thread-a", { key, tab: "commits" });
  const slot = render({ key });
  expect(await slot.findByText("Review beside the thread")).toBeTruthy();
  expect(selectedTab(slot)).toBe("Commits");

  // A request for the tab already open moves it there.
  act(() => requestPlace("thread-a", { key, tab: "files", path: "src/a.ts", line: 3 }));
  expect(selectedTab(slot)).toMatch(/^Files/);

  // Moving inside the tab keeps the thread: no route change.
  fireEvent.mouseDown(slot.getByRole("tab", { name: "Overview" }));
  expect(selectedTab(slot)).toBe("Overview");
  expect(slot.navigateCalls.filter((call) => call.method === "toPluginPanel")).toEqual([]);
  // The page's Back to changes has nothing to go back to here.
  expect(slot.queryByRole("button", { name: "Back to changes" })).toBeNull();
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

test("two threads' tabs for one Change keep their own places", async () => {
  const a = within(render({ key }, "thread-a").container);
  const b = within(render({ key }, "thread-b").container);
  await a.findByText("Review beside the thread");
  await b.findByText("Review beside the thread");
  act(() => setPlace("thread-a", { key, tab: "commits" }));
  const selected = (scope: typeof a) =>
    scope.getAllByRole("tab").find((tab) => tab.getAttribute("aria-selected") === "true")
      ?.textContent;
  expect(selected(a)).toBe("Commits");
  expect(selected(b)).toBe("Overview");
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

test("a branch review a thread now works on links to that thread's review, opened in its own tab", async () => {
  const pathKey = changeKeySchema.parse("local:host-a:/Users/scott/git/dotfiles:scott/panel");
  const pathDetail: ChangeDetail = { ...detail, row: { ...row, key: pathKey }, stack: null };
  const slot = render({ key: pathKey }, "thread-a", {
    changeDetail: ({ keys }) =>
      Object.fromEntries(
        keys.map((k) => [k, k === pathKey ? { ...pathDetail, listed: key } : detail]),
      ),
  });
  const notice = await slot.findByTestId("sc-review-handed-over");
  expect(notice.textContent).toContain("A thread works in this checkout now");
  fireEvent.click(within(notice).getByRole("button", { name: "Open its review" }));
  expect(slot.experimental_panelCalls).toEqual([
    {
      method: "openTab",
      options: {
        tab: { id: "review", context: { kind: "thread" }, availability: "action" },
        params: { key },
        title: "Review · scott/panel",
      },
    },
  ]);
});

test("a branch review no thread has taken over shows no link", async () => {
  const slot = render({ key });
  await slot.findByTestId("sc-review-header");
  expect(slot.queryByTestId("sc-review-handed-over")).toBeNull();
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

// BBP-364 round 6: a run belongs to the rail's scope, not to the bar that started it. A rail that
// unmounts mid-run and mounts again shows the run, then its outcome, until Dismiss.
test("a Close started on the rail shows its outcome after the tab closes and opens again", async () => {
  const siblingDetail: ChangeDetail = {
    ...detail,
    row: {
      ...row,
      key: sibling,
      title: "Top of stack review",
      branch: "scott/panel-top",
      number: 13,
    },
    head: "beef00",
  };
  const releases: (() => void)[] = [];
  const writes: string[] = [];
  const rpc: Partial<Handlers> = {
    changeDetail: ({ keys }) =>
      Object.fromEntries(keys.map((k) => [k, k === sibling ? siblingDetail : detail])),
    stackSummary: () => null,
    changeForgeAction: (input) => {
      writes.push(input.key);
      return new Promise((resolve) => {
        releases.push(() => resolve({ status: "done" as const }));
      });
    },
  };
  const slot = render({ key }, "thread-a", rpc);
  fireEvent.click(await slot.findByTestId("sc-review-signals"));
  const rail = await slot.findByTestId("sc-rail-stack");
  fireEvent.click(within(rail).getByTestId("sc-rail-stack-select"));
  const trigger = within(rail).getByTestId("sc-bulk-actions");
  act(() => {
    trigger.focus();
    fireEvent.keyDown(trigger, { key: "Enter" });
  });
  const close = await slot.findByTestId("sc-bulk-close", {}, { timeout: 4000 });
  await waitFor(() => expect(close.getAttribute("data-disabled")).toBeNull());
  act(() => {
    close.focus();
    fireEvent.keyDown(close, { key: "Enter" });
  });
  fireEvent.click(await slot.findByRole("button", { name: "Close 2" }));
  await waitFor(() => expect(writes).toHaveLength(2));

  cleanup();
  const again = render({ key }, "thread-a", rpc);
  fireEvent.click(await again.findByTestId("sc-review-signals"));
  const back = await again.findByTestId("sc-rail-stack");
  await waitFor(() => expect(within(back).getByTestId("sc-bulk-bar")).toBeTruthy());
  act(() => {
    for (const release of releases) release();
  });
  await waitFor(() =>
    expect(within(back).getByTestId("sc-bulk-outcome").textContent).toMatch(/^Closed /),
  );
  fireEvent.click(again.getByRole("button", { name: "Dismiss" }));
  await waitFor(() => expect(again.queryByTestId("sc-bulk-bar")).toBeNull());
});

// BBP-364 round 7: the rail's runs belong to the thread whose panel shows the review. Thread B,
// reviewing the same change, never sees thread A's run or outcome, and its own Dismiss leaves
// A's outcome alone. The write lock stays window-wide.
test("thread B neither sees nor dismisses thread A's rail run on the same change", async () => {
  const siblingDetail: ChangeDetail = {
    ...detail,
    row: {
      ...row,
      key: sibling,
      title: "Top of stack review",
      branch: "scott/panel-top",
      number: 13,
    },
    head: "beef00",
  };
  const releases: (() => void)[] = [];
  const writes: string[] = [];
  const rpc: Partial<Handlers> = {
    changeDetail: ({ keys }) =>
      Object.fromEntries(keys.map((k) => [k, k === sibling ? siblingDetail : detail])),
    stackSummary: () => null,
    changeForgeAction: (input) => {
      writes.push(input.key);
      return new Promise((resolve) => {
        releases.push(() => resolve({ status: "done" as const }));
      });
    },
  };
  const a = render({ key }, "thread-a", rpc);
  const b = render({ key }, "thread-b", rpc);
  const railOf = async (slot: ReturnType<typeof render>) => {
    const page = within(slot.container);
    fireEvent.click(await page.findByTestId("sc-review-signals"));
    return within(await page.findByTestId("sc-rail-stack"));
  };
  const closeFrom = async (rail: Awaited<ReturnType<typeof railOf>>) => {
    fireEvent.click(rail.getByTestId("sc-rail-stack-select"));
    const trigger = rail.getByTestId("sc-bulk-actions");
    act(() => {
      trigger.focus();
      fireEvent.keyDown(trigger, { key: "Enter" });
    });
    const close = await within(document.body).findByTestId("sc-bulk-close", {}, { timeout: 4000 });
    await waitFor(() => expect(close.getAttribute("data-disabled")).toBeNull());
    act(() => {
      close.focus();
      fireEvent.keyDown(close, { key: "Enter" });
    });
    fireEvent.click(await rail.findByRole("button", { name: "Close 2" }));
  };
  const inA = await railOf(a);
  const inB = await railOf(b);

  await closeFrom(inA);
  await waitFor(() => expect(writes).toHaveLength(2));
  expect(inA.getByTestId("sc-bulk-bar")).toBeTruthy();
  expect(inB.queryByTestId("sc-bulk-bar")).toBeNull();
  // B may select, but the one write lock is the window's: its Actions wait for A's run.
  fireEvent.click(inB.getByTestId("sc-rail-stack-select"));
  expect(inB.getByTestId("sc-bulk-actions")).toHaveProperty("disabled", true);
  act(() => {
    for (const release of releases.splice(0)) release();
  });
  await waitFor(() => expect(inA.getByTestId("sc-bulk-outcome").textContent).toMatch(/^Closed /));
  expect(inB.queryByTestId("sc-bulk-outcome")).toBeNull();
  expect(inB.queryByRole("button", { name: "Dismiss" })).toBeNull();

  // B's own run and Dismiss leave A's outcome where it is.
  fireEvent.click(inB.getByTestId("sc-bulk-clear"));
  await waitFor(() => expect(inB.queryByTestId("sc-bulk-bar")).toBeNull());
  await closeFrom(inB);
  await waitFor(() => expect(writes).toHaveLength(4));
  act(() => {
    for (const release of releases.splice(0)) release();
  });
  await waitFor(() => expect(inB.getByTestId("sc-bulk-outcome").textContent).toMatch(/^Closed /));
  fireEvent.click(inB.getByRole("button", { name: "Dismiss" }));
  await waitFor(() => expect(inB.queryByTestId("sc-bulk-outcome")).toBeNull());
  expect(inA.getByTestId("sc-bulk-outcome").textContent).toMatch(/^Closed /);
});
