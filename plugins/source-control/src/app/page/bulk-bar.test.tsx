// @vitest-environment jsdom
import { act, cleanup, fireEvent, waitFor, within } from "@testing-library/react";
import { useSyncExternalStore } from "react";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import {
  deferred,
  makeChangeDetail,
  makeChangeRow,
  makeHostRows,
  makeKey,
  makeSourceRows,
  mapKeys,
} from "../../../test/builders.ts";
import {
  renderSourceControl,
  resetReviewStores,
  type SourceControlHandlers as Handlers,
} from "../../../test/review-harness.ts";
import {
  reviewPath,
  type ChangeDetail,
  type ChangeRow,
  type PageSources,
} from "../../core/review.ts";
import { resetEscapeLayers } from "../escape.ts";
import { resetMergeRuns } from "../merge.tsx";
import { ReviewSidebar as ChangesSidebar } from "../review-entry.tsx";

const SOURCES: PageSources = { hosts: [], accounts: [{ login: "smsunarto", active: true }] };

const row = (branch: string, number: number, overrides: Partial<ChangeRow> = {}): ChangeRow =>
  makeChangeRow({
    key: makeKey(branch),
    branch,
    number,
    title: `Change ${number}`,
    url: `https://github.com/smsunarto/bb-plugins/pull/${number}`,
    sort: number,
    updatedAt: new Date(Date.now() - number * 60_000).toISOString(),
    ...overrides,
  });

const detailOf = (
  r: ChangeRow,
  overrides: Partial<Extract<ChangeDetail, { state: "change" }>> = {},
) => makeChangeDetail({ row: r, head: `${r.branch}-head`, ...overrides });

let subPath = "";
const listeners = new Set<() => void>();
function Route() {
  const current = useSyncExternalStore(
    (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    () => subPath,
  );
  return <ChangesSidebar subPath={current} />;
}

function render(rpc: Partial<Handlers>, options: Parameters<typeof renderSourceControl>[3] = {}) {
  subPath = "";
  return renderSourceControl(
    Route,
    {},
    {
      pageSources: () => SOURCES,
      hostChanges: ({ keys }) => mapKeys(keys, makeHostRows([])),
      changeDetail: ({ keys }) => mapKeys(keys, { state: "missing" as const, problem: null }),
      ...rpc,
    },
    options,
  );
}

beforeEach(resetReviewStores);
afterEach(() => {
  cleanup();
  resetMergeRuns();
  resetEscapeLayers();
});

const checkbox = (slot: ReturnType<typeof render>, key: string) =>
  slot.getAllByTestId("sc-row-check").find((element) => element.getAttribute("data-key") === key)!;

function openActions(slot: ReturnType<typeof render>) {
  const trigger = slot.getByTestId("sc-bulk-actions");
  act(() => {
    trigger.focus();
    fireEvent.keyDown(trigger, { key: "Enter" });
  });
}

async function choose(slot: ReturnType<typeof render>, testId: string) {
  openActions(slot);
  const item = await slot.findByTestId(testId, {}, { timeout: 4000 });
  act(() => {
    item.focus();
    fireEvent.keyDown(item, { key: "Enter" });
  });
}

test("checking rows and shift-clicking a range opens the bar; Mark ready writes each draft at its head", async () => {
  const rows = [
    row("scott/one", 1, { state: "draft" }),
    row("scott/two", 2, { state: "draft" }),
    row("scott/three", 3, { state: "open" }),
  ];
  const calls: unknown[] = [];
  const slot = render({
    inbox: ({ keys }) => mapKeys(keys, makeSourceRows(rows)),
    changeDetail: ({ keys }) =>
      Object.fromEntries(
        keys.map((k) => {
          const r = rows.find((each) => each.key === k)!;
          return [k, detailOf(r, { canMarkReady: r.state === "draft" })];
        }),
      ),
    changeForgeAction: (input) => {
      calls.push(input);
      return { status: "done" as const };
    },
  });
  await waitFor(() => expect(slot.getAllByTestId("sc-nav-row")).toHaveLength(3));
  const order = slot
    .getAllByTestId("sc-nav-row")
    .map((element) => element.getAttribute("data-key")!);
  expect(slot.queryByTestId("sc-bulk-bar")).toBeNull();

  fireEvent.click(checkbox(slot, order[0]!));
  expect(slot.getByTestId("sc-bulk-count").textContent).toBe("1 selected");
  fireEvent.click(checkbox(slot, order[2]!), { shiftKey: true });
  expect(slot.getByTestId("sc-bulk-count").textContent).toBe("3 selected");
  expect(
    slot.getAllByTestId("sc-nav-row").every((element) => element.hasAttribute("data-checked")),
  ).toBe(true);

  await waitFor(() =>
    expect(slot.getByTestId("sc-bulk-actions")).not.toHaveProperty("disabled", true),
  );
  await choose(slot, "sc-bulk-ready");
  await waitFor(() =>
    expect(slot.getByTestId("sc-bulk-outcome").textContent).toBe("Marked ready #1, #2."),
  );
  expect(calls).toEqual([
    {
      key: rows[0]!.key,
      action: { kind: "setDraft", draft: false },
      expected: { number: 1, head: "scott/one-head" },
    },
    {
      key: rows[1]!.key,
      action: { kind: "setDraft", draft: false },
      expected: { number: 2, head: "scott/two-head" },
    },
  ]);
});

async function selectForCopy(copy: () => Promise<boolean>) {
  const rows = [row("scott/one", 1), row("scott/two", 2)];
  const slot = render(
    {
      inbox: ({ keys }) => mapKeys(keys, makeSourceRows(rows)),
      changeDetail: ({ keys }) =>
        Object.fromEntries(keys.map((k) => [k, detailOf(rows.find((each) => each.key === k)!)])),
    },
    { experimental_copyToClipboard: copy },
  );
  await waitFor(() => expect(slot.getAllByTestId("sc-nav-row")).toHaveLength(2));
  for (const r of rows.toReversed()) fireEvent.click(checkbox(slot, r.key));
  return slot;
}

test.each([
  ["returns false", () => Promise.resolve(false)],
  [
    "throws",
    () => {
      throw new Error("Clipboard unavailable");
    },
  ],
  ["rejects", () => Promise.reject(new Error("Denied"))],
] as const)("Copy links preserves PR order and selection when a retry %s", async (_, fail) => {
  const slot = await selectForCopy(vi.fn(fail).mockResolvedValueOnce(true));
  await choose(slot, "sc-bulk-copy");
  await waitFor(() =>
    expect(slot.getByTestId("sc-bulk-outcome").textContent).toBe("Copied 2 links."),
  );
  await choose(slot, "sc-bulk-copy");
  await waitFor(() =>
    expect(slot.getByTestId("sc-bulk-outcome").textContent).toBe("Couldn't copy the links."),
  );
  const text =
    "https://github.com/smsunarto/bb-plugins/pull/1\nhttps://github.com/smsunarto/bb-plugins/pull/2";
  expect(slot.inspection.experimental_clipboardWrites).toEqual([{ text }, { text }]);
  expect(slot.inspection.experimental_errorToasts).toEqual([]);
  expect(slot.getByTestId("sc-bulk-count").textContent).toBe("2 selected");
});

test("Copy links clears prior success while pending and ignores a late success after failure", async () => {
  const pending = deferred<boolean>();
  const slot = await selectForCopy(
    vi
      .fn<() => Promise<boolean>>()
      .mockResolvedValueOnce(true)
      .mockReturnValueOnce(pending.promise)
      .mockResolvedValueOnce(false),
  );
  await choose(slot, "sc-bulk-copy");
  await waitFor(() =>
    expect(slot.getByTestId("sc-bulk-outcome").textContent).toBe("Copied 2 links."),
  );
  await choose(slot, "sc-bulk-copy");
  expect(slot.queryByTestId("sc-bulk-outcome")).toBeNull();
  await choose(slot, "sc-bulk-copy");
  await waitFor(() =>
    expect(slot.getByTestId("sc-bulk-outcome").textContent).toBe("Couldn't copy the links."),
  );
  await act(async () => pending.resolve(true));
  expect(slot.getByTestId("sc-bulk-outcome").textContent).toBe("Couldn't copy the links.");
});

test("Close asks first and names each pull request; Escape clears the selection", async () => {
  const rows = [row("scott/one", 1), row("scott/two", 2)];
  const calls: unknown[] = [];
  const slot = render({
    inbox: ({ keys }) => mapKeys(keys, makeSourceRows(rows)),
    changeDetail: ({ keys }) =>
      Object.fromEntries(keys.map((k) => [k, detailOf(rows.find((each) => each.key === k)!)])),
    changeForgeAction: (input) => {
      calls.push(input);
      return { status: "done" as const };
    },
  });
  await waitFor(() => expect(slot.getAllByTestId("sc-nav-row")).toHaveLength(2));
  for (const r of rows) fireEvent.click(checkbox(slot, r.key));
  await waitFor(() => expect(slot.getByTestId("sc-bulk-count").textContent).toBe("2 selected"));
  await choose(slot, "sc-bulk-close");
  const bulk = slot.getByTestId("sc-bulk");
  await waitFor(() =>
    expect(within(bulk).getByText(/Close 2 pull requests without merging\?/)).toBeTruthy(),
  );
  expect(within(bulk).getByText(/#1, #2/)).toBeTruthy();
  expect(calls).toHaveLength(0);
  fireEvent.click(within(bulk).getByRole("button", { name: "Close 2" }));
  await waitFor(() => expect(calls).toHaveLength(2));
  await waitFor(() =>
    expect(slot.getByTestId("sc-bulk-outcome").textContent).toBe("Closed #1, #2."),
  );

  const nav = slot.getByTestId("sc-changes-nav");
  act(() => {
    slot.getAllByTestId("sc-nav-row")[0]!.focus();
    fireEvent.keyDown(nav, { key: "Escape" });
  });
  await waitFor(() => expect(slot.queryByTestId("sc-bulk-bar")).toBeNull());
});

test("a plain click still opens the row; shift-click and X select it instead", async () => {
  const rows = [row("scott/one", 1), row("scott/two", 2)];
  const slot = render({ inbox: ({ keys }) => mapKeys(keys, makeSourceRows(rows)) });
  await waitFor(() => expect(slot.getAllByTestId("sc-nav-row")).toHaveLength(2));
  const [first, second] = slot.getAllByTestId("sc-nav-row");
  fireEvent.click(second!, { shiftKey: true });
  expect(slot.getByTestId("sc-bulk-count").textContent).toBe("1 selected");
  expect(second!.hasAttribute("data-checked")).toBe(true);
  act(() => {
    first!.focus();
    fireEvent.keyDown(first!, { key: "x" });
  });
  expect(slot.getByTestId("sc-bulk-count").textContent).toBe("2 selected");
  const panels = () => slot.navigateCalls.filter((call) => call.method === "toPluginPanel");
  // Selecting navigates nowhere; a plain click opens the row and keeps the selection.
  expect(panels()).toEqual([]);
  fireEvent.click(first!);
  expect(panels()).toHaveLength(1);
  expect(panels()[0]).toMatchObject({ options: { subPath: reviewPath({ key: rows[0]!.key }) } });
  expect(slot.getByTestId("sc-bulk-count").textContent).toBe("2 selected");
});

test("Merge takes a selected stack bottom first and leaves out one whose base is not selected", async () => {
  const stack = { id: "stack-1", size: 2 };
  const bottom = row("scott/bottom", 1, { stack: { ...stack, position: 1 }, baseRef: "main" });
  const top = row("scott/top", 2, { stack: { ...stack, position: 2 }, baseRef: "scott/bottom" });
  const stackEntries = [top, bottom].map((r) => ({
    key: r.key,
    branch: r.branch,
    number: r.number,
    state: r.state,
    commits: 1,
    current: false,
  }));
  const rows = [bottom, top];
  const merges: unknown[] = [];
  const slot = render({
    inbox: ({ keys }) => mapKeys(keys, makeSourceRows(rows)),
    changeDetail: ({ keys }) =>
      Object.fromEntries(
        keys.map((k) => [
          k,
          detailOf(
            rows.find((each) => each.key === k)!,
            { stack: stackEntries },
          ),
        ]),
      ),
    changeForgeAction: (input) => {
      merges.push(input);
      return { status: "done" as const };
    },
    mergePolicy: () => ({
      ok: true as const,
      policy: {
        state: "OPEN" as const,
        isDraft: false,
        headRefOid: "scott/top-head",
        baseRefName: "main",
        mergeStateStatus: "CLEAN",
        canMerge: true,
        methods: ["squash" as const],
      },
    }),
  });
  await waitFor(() => expect(slot.getAllByTestId("sc-nav-row")).toHaveLength(2));
  // The top alone cannot merge: the pull request below it is not selected.
  fireEvent.click(checkbox(slot, top.key));
  openActions(slot);
  const blocked = await slot.findByTestId("sc-bulk-merge", {}, { timeout: 4000 });
  await waitFor(() => expect(blocked.getAttribute("data-disabled")).not.toBeNull());
  expect(blocked.getAttribute("title")).toBe(
    "#2 targets scott/bottom; select the pull request below it too.",
  );
  act(() => {
    fireEvent.keyDown(blocked, { key: "Escape" });
  });

  fireEvent.click(checkbox(slot, bottom.key));
  await choose(slot, "sc-bulk-merge");
  const bulk = slot.getByTestId("sc-bulk");
  await waitFor(() =>
    expect(
      within(bulk).getByText(/#1 into main, then #2 once GitHub moves each onto main/),
    ).toBeTruthy(),
  );
  fireEvent.click(within(bulk).getByRole("button", { name: "Merge 2" }));
  await waitFor(() =>
    expect(slot.getByTestId("sc-bulk-outcome").textContent).toBe("Merged #1, #2."),
  );
  expect(merges).toEqual([
    {
      key: bottom.key,
      action: { kind: "merge", method: "squash", base: "main" },
      expected: { number: 1, head: "scott/bottom-head" },
    },
    {
      key: top.key,
      action: { kind: "merge", method: "squash", base: "main" },
      expected: { number: 2, head: "scott/top-head" },
    },
  ]);
});

test("while a run writes, Escape and × keep the selection so its outcome shows", async () => {
  const rows = [row("scott/one", 1, { state: "draft" })];
  let release: (() => void) | null = null;
  const slot = render({
    inbox: ({ keys }) => mapKeys(keys, makeSourceRows(rows)),
    changeDetail: ({ keys }) =>
      Object.fromEntries(keys.map((k) => [k, detailOf(rows[0]!, { canMarkReady: true })])),
    changeForgeAction: () =>
      new Promise((resolve) => {
        release = () => resolve({ status: "done" as const });
      }),
  });
  await waitFor(() => expect(slot.getAllByTestId("sc-nav-row")).toHaveLength(1));
  fireEvent.click(checkbox(slot, rows[0]!.key));
  await choose(slot, "sc-bulk-ready");
  await waitFor(() => expect(release).not.toBeNull());
  const nav = slot.getByTestId("sc-changes-nav");
  act(() => {
    slot.getAllByTestId("sc-nav-row")[0]!.focus();
    fireEvent.keyDown(nav, { key: "Escape" });
  });
  expect(slot.getByTestId("sc-bulk-bar")).toBeTruthy();
  act(() => release!());
  await waitFor(() =>
    expect(slot.getByTestId("sc-bulk-outcome").textContent).toBe("Marked ready #1."),
  );
});
