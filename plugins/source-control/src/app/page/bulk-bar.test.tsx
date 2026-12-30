// @vitest-environment jsdom
import { act, cleanup, createEvent, fireEvent, waitFor, within } from "@testing-library/react";
import { useSyncExternalStore } from "react";
import { afterEach, beforeEach, expect, test, vi } from "vite-plus/test";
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
import { ReviewSidebar as ChangesSidebar } from "../review-entry.tsx";
import { accountTag, changeTag } from "../../core/ids.ts";
import { bulkRunScopes, LONG_PRESS_MS, openStackKeys, resetBulkRuns } from "./bulk-bar.tsx";

const SOURCES: PageSources = {
  hosts: [],
  accounts: [{ login: "smsunarto", active: true }],
  accountsPending: false,
  accountFailures: [],
};

const row = (branch: string, number: number, overrides: Partial<ChangeRow> = {}): ChangeRow =>
  makeChangeRow({
    key: makeKey(branch),
    mine: true,
    branch,
    number,
    title: `Change ${number}`,
    url: `https://github.com/smsunarto/bb-plugins/pull/${number}`,
    sort: number,
    updatedAt: new Date(Date.now() - number * 60_000).toISOString(),
    ...overrides,
  });

/** Each pull request's head: its number repeated, so a label reads "repo#1 (1111111)". */
const headOf = (number: number | null) => `${number}`.repeat(40).slice(0, 40);
const label = (number: number) => `smsunarto/bb-plugins#${number} (${headOf(number).slice(0, 7)})`;

const detailOf = (
  r: ChangeRow,
  overrides: Partial<Extract<ChangeDetail, { state: "change" }>> = {},
) => makeChangeDetail({ row: r, head: headOf(r.number), ...overrides });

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
  resetEscapeLayers();
  resetBulkRuns();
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

const detailsFor =
  (rows: () => readonly ChangeRow[], extra: (r: ChangeRow) => object = () => ({})) =>
  ({ keys }: { keys: readonly string[] }) =>
    Object.fromEntries(
      keys.map((k) => {
        const r = rows().find((each) => each.key === k);
        return [k, r ? detailOf(r, extra(r)) : { state: "missing" as const, problem: null }];
      }),
    );

const confirmButton = (slot: ReturnType<typeof render>, name: string) =>
  within(slot.getByTestId("sc-bulk")).getByRole("button", { name });

test("checking rows and shift-clicking a range opens the bar; Mark ready writes each draft at its head", async () => {
  const rows = [
    row("scott/one", 1, { state: "draft" }),
    row("scott/two", 2, { state: "draft" }),
    row("scott/three", 3, { state: "open" }),
  ];
  const calls: unknown[] = [];
  const slot = render({
    inbox: ({ keys }) => mapKeys(keys, makeSourceRows(rows)),
    changeDetail: detailsFor(
      () => rows,
      (r) => ({ canMarkReady: r.state === "draft" }),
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

  await choose(slot, "sc-bulk-ready");
  await waitFor(() =>
    expect(slot.getByTestId("sc-bulk-outcome").textContent).toBe(
      `Marked ready ${label(1)}, ${label(2)}.`,
    ),
  );
  expect(calls).toEqual([
    {
      key: rows[0]!.key,
      action: { kind: "setDraft", draft: false },
      expected: { number: 1, head: headOf(1) },
    },
    {
      key: rows[1]!.key,
      action: { kind: "setDraft", draft: false },
      expected: { number: 2, head: headOf(2) },
    },
  ]);
});

// Finding 13: the details load only once the reader opens Actions.
test("selecting reads nothing until Actions opens", async () => {
  const rows = [row("scott/one", 1), row("scott/two", 2)];
  const reads: string[][] = [];
  const slot = render({
    inbox: ({ keys }) => mapKeys(keys, makeSourceRows(rows)),
    changeDetail: ({ keys }) => {
      reads.push([...keys]);
      return detailsFor(() => rows)({ keys });
    },
  });
  await waitFor(() => expect(slot.getAllByTestId("sc-nav-row")).toHaveLength(2));
  for (const r of rows) fireEvent.click(checkbox(slot, r.key));
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 50));
  });
  expect(reads).toEqual([]);
  openActions(slot);
  await waitFor(() => expect(reads.flat().sort()).toEqual(rows.map((r) => r.key).sort()));
});

// Findings 3 and 7: the confirm names each target, and the selection holds until it is answered.
test("Close lists each pull request, and the selection is locked while it asks", async () => {
  const rows = [row("scott/one", 1), row("scott/two", 2), row("scott/three", 3)];
  const calls: { key: string }[] = [];
  const slot = render({
    inbox: ({ keys }) => mapKeys(keys, makeSourceRows(rows)),
    changeDetail: detailsFor(() => rows),
    changeForgeAction: (input) => {
      calls.push(input);
      return { status: "done" as const };
    },
  });
  await waitFor(() => expect(slot.getAllByTestId("sc-nav-row")).toHaveLength(3));
  fireEvent.click(checkbox(slot, rows[0]!.key));
  fireEvent.click(checkbox(slot, rows[1]!.key));
  await choose(slot, "sc-bulk-close");
  await waitFor(() =>
    expect(slot.getByTestId("sc-bulk-close-targets").textContent).toBe(`${label(1)}${label(2)}`),
  );
  // Checking another row, shift-click, X and Cmd+A all wait for the answer.
  const third = slot
    .getAllByTestId("sc-nav-row")
    .find((element) => element.getAttribute("data-key") === rows[2]!.key)!;
  const attempts = [
    () => fireEvent.click(checkbox(slot, rows[2]!.key)),
    () => fireEvent.click(third, { shiftKey: true }),
    () => fireEvent.keyDown(third, { key: "x" }),
    () => fireEvent.keyDown(third, { key: "a", metaKey: true }),
  ];
  for (const attempt of attempts) {
    act(attempt);
    expect(slot.getByTestId("sc-bulk-count").textContent).toBe("2 selected");
  }
  expect(calls).toHaveLength(0);
  fireEvent.click(confirmButton(slot, "Close 2"));
  await waitFor(() =>
    expect(slot.getByTestId("sc-bulk-outcome").textContent).toBe(
      `Closed ${label(1)}, ${label(2)}.`,
    ),
  );
  expect(calls.map((call) => call.key)).toEqual([rows[0]!.key, rows[1]!.key]);
  // Answered: the selection moves again.
  fireEvent.click(checkbox(slot, rows[2]!.key));
  expect(slot.getByTestId("sc-bulk-count").textContent).toBe("3 selected");
});

// Finding 9: the list's commands work with focus on a checkbox too.
test("a plain click opens the row; shift-click, X and Cmd+A select, on a row or its checkbox", async () => {
  const rows = [row("scott/one", 1), row("scott/two", 2), row("scott/three", 3)];
  const slot = render({ inbox: ({ keys }) => mapKeys(keys, makeSourceRows(rows)) });
  await waitFor(() => expect(slot.getAllByTestId("sc-nav-row")).toHaveLength(3));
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

  const box = checkbox(slot, first!.getAttribute("data-key")!);
  act(() => {
    box.focus();
    fireEvent.keyDown(box, { key: "x" });
  });
  expect(slot.getByTestId("sc-bulk-count").textContent).toBe("1 selected");
  act(() => {
    fireEvent.keyDown(box, { key: "a", ctrlKey: true });
  });
  expect(slot.getByTestId("sc-bulk-count").textContent).toBe("3 selected");
  act(() => {
    fireEvent.keyDown(box, { key: "Escape" });
  });
  await waitFor(() => expect(slot.queryByTestId("sc-bulk-bar")).toBeNull());
});

test("a stack's Select checks its open and draft pull requests", () => {
  const entry = (n: number | null, state: ChangeRow["state"]) => ({
    key: makeKey(`scott/${n ?? "local"}-${state}`),
    number: n,
    state,
  });
  const entries = [
    entry(4, "open"),
    entry(3, "draft"),
    entry(2, "merged"),
    entry(1, "closed"),
    entry(null, "local"),
  ];
  expect(openStackKeys(entries)).toEqual([entries[0]!.key, entries[1]!.key]);
});

// Finding 4: the run keeps its bar and outcome however the list changes, and no second run starts.
test("a run keeps its bar and outcome when its rows leave the list, and blocks a second run", async () => {
  let rows = [row("scott/one", 1, { state: "draft" })];
  let release: (() => void) | null = null;
  const slot = render({
    inbox: ({ keys }) => mapKeys(keys, makeSourceRows(rows)),
    changeDetail: detailsFor(
      () => [row("scott/one", 1, { state: "draft" })],
      () => ({ canMarkReady: true }),
    ),
    changeForgeAction: () =>
      new Promise((resolve) => {
        release = () => resolve({ status: "done" as const });
      }),
  });
  await waitFor(() => expect(slot.getAllByTestId("sc-nav-row")).toHaveLength(1));
  fireEvent.click(checkbox(slot, rows[0]!.key));
  await choose(slot, "sc-bulk-ready");
  await waitFor(() => expect(release).not.toBeNull());
  // Escape waits for the run; the row drops off the list on a refresh.
  const nav = slot.getByTestId("sc-changes-nav");
  act(() => {
    slot.getAllByTestId("sc-nav-row")[0]!.focus();
    fireEvent.keyDown(nav, { key: "Escape" });
  });
  rows = [];
  await slot.experimental_invalidateRpc([accountTag("smsunarto")]);
  await waitFor(() => expect(slot.queryAllByTestId("sc-nav-row")).toHaveLength(0));
  expect(slot.getByTestId("sc-bulk-bar")).toBeTruthy();
  expect(slot.getByTestId("sc-bulk-actions")).toHaveProperty("disabled", true);
  act(() => release!());
  await waitFor(() =>
    expect(slot.getByTestId("sc-bulk-outcome").textContent).toBe(`Marked ready ${label(1)}.`),
  );
  fireEvent.click(slot.getByRole("button", { name: "Dismiss" }));
  await waitFor(() => expect(slot.queryByTestId("sc-bulk-bar")).toBeNull());
});

// Finding 8: a filter hides a selected row; it never drops it, and an evicted row stays unchecked.
test("a filter hides selected rows without dropping them; a row that leaves comes back unchecked", async () => {
  const mine = row("scott/mine", 1);
  const theirs = row("mira/theirs", 2, { mine: false, asked: true, author: "mira" });
  let rows = [mine, theirs];
  const slot = render({ inbox: ({ keys }) => mapKeys(keys, makeSourceRows(rows)) });
  await waitFor(() => expect(slot.getAllByTestId("sc-nav-row")).toHaveLength(2));
  fireEvent.click(checkbox(slot, mine.key));
  fireEvent.click(checkbox(slot, theirs.key));
  fireEvent.click(slot.getByTestId("sc-filter-mine"));
  await waitFor(() => expect(slot.getAllByTestId("sc-nav-row")).toHaveLength(1));
  expect(slot.getByTestId("sc-bulk-count").textContent).toBe("2 selected · 1 hidden");
  fireEvent.click(slot.getByTestId("sc-filter-all"));
  await waitFor(() => expect(slot.getAllByTestId("sc-nav-row")).toHaveLength(2));

  rows = [mine];
  await slot.experimental_invalidateRpc([accountTag("smsunarto")]);
  await waitFor(() => expect(slot.getByTestId("sc-bulk-count").textContent).toBe("1 selected"));
  rows = [mine, theirs];
  await slot.experimental_invalidateRpc([accountTag("smsunarto")]);
  await waitFor(() => expect(slot.getAllByTestId("sc-nav-row")).toHaveLength(2));
  expect(slot.getByTestId("sc-bulk-count").textContent).toBe("1 selected");
  expect(checkbox(slot, theirs.key).getAttribute("data-state")).toBe("unchecked");
});

// Finding 12: Open on GitHub through the host; Copy links through the SDK.
test("Open on GitHub and Copy links act on the selection through bb", async () => {
  const rows = [1, 2, 3].map((n) => row(`scott/r${n}`, n));
  const slot = render({
    inbox: ({ keys }) => mapKeys(keys, makeSourceRows(rows)),
    changeDetail: detailsFor(() => rows),
  });
  await waitFor(() => expect(slot.getAllByTestId("sc-nav-row")).toHaveLength(3));
  for (const r of rows) fireEvent.click(checkbox(slot, r.key));

  // One click opens one browser tab, so Open on GitHub takes one pull request.
  openActions(slot);
  const open = await slot.findByTestId("sc-bulk-open", {}, { timeout: 4000 });
  expect(slot.queryByTestId("sc-bulk-review")).toBeNull();
  expect(open.getAttribute("data-disabled")).not.toBeNull();
  expect(open.getAttribute("title")).toBe(
    "A browser opens one tab per click. Copy the links to open several.",
  );
  act(() => {
    fireEvent.keyDown(open, { key: "Escape" });
  });

  await choose(slot, "sc-bulk-copy");
  await waitFor(() =>
    expect(slot.getByTestId("sc-bulk-outcome").textContent).toBe("Copied 3 links."),
  );
  expect(slot.experimental_clipboardWrites).toEqual([
    { text: [1, 2, 3].map((n) => `https://github.com/smsunarto/bb-plugins/pull/${n}`).join("\n") },
  ]);

  fireEvent.click(checkbox(slot, rows[1]!.key));
  fireEvent.click(checkbox(slot, rows[2]!.key));
  await choose(slot, "sc-bulk-open");
  expect(
    slot.navigateCalls.flatMap((call) => (call.method === "openUrl" ? [call.url] : [])),
  ).toEqual(["https://github.com/smsunarto/bb-plugins/pull/1"]);
});

/** A touch pointer event; jsdom has no PointerEvent, so the touch fields are set on a plain one. */
function touch(element: HTMLElement, type: "pointerDown" | "pointerUp" | "pointerCancel") {
  const event = createEvent[type](element);
  for (const [name, value] of Object.entries({ pointerType: "touch", clientX: 10, clientY: 10 }))
    Object.defineProperty(event, name, { value });
  fireEvent(element, event);
}

// Finding 16: a long press turns Select on with the row checked, and its lift opens nothing.
test("a long touch on a row turns Select on with it checked; a short tap still opens it", async () => {
  const rows = [row("scott/one", 1), row("scott/two", 2)];
  const slot = render({ inbox: ({ keys }) => mapKeys(keys, makeSourceRows(rows)) });
  await waitFor(() => expect(slot.getAllByTestId("sc-nav-row")).toHaveLength(2));
  const [first, second] = slot.getAllByTestId("sc-nav-row");
  const panels = () => slot.navigateCalls.filter((call) => call.method === "toPluginPanel");
  vi.useFakeTimers();
  try {
    touch(second!, "pointerDown");
    act(() => vi.advanceTimersByTime(LONG_PRESS_MS - 100));
    touch(second!, "pointerUp");
    fireEvent.click(second!);
    expect(panels()).toHaveLength(1);
    expect(slot.queryByTestId("sc-bulk-bar")).toBeNull();

    touch(first!, "pointerDown");
    act(() => vi.advanceTimersByTime(LONG_PRESS_MS));
    touch(first!, "pointerUp");
    fireEvent.click(first!);
  } finally {
    vi.useRealTimers();
  }
  expect(panels()).toHaveLength(1);
  expect(slot.getByTestId("sc-bulk-count").textContent).toBe("1 selected");
  expect(first!.hasAttribute("data-checked")).toBe(true);
  // Select is on: a tap now checks a row instead of opening it.
  fireEvent.click(second!);
  expect(slot.getByTestId("sc-bulk-count").textContent).toBe("2 selected");
  expect(panels()).toHaveLength(1);
});

function TwoLists() {
  return (
    <>
      <ChangesSidebar subPath="" />
      <ChangesSidebar subPath="" />
    </>
  );
}

// Finding 4: one bulk run at a time, whichever list started it.
test("while one list's run writes, another list's confirm waits and writes nothing", async () => {
  const rows = [row("scott/one", 1, { state: "draft" }), row("scott/two", 2)];
  const writes: { key: string; action: { kind: string } }[] = [];
  let release: (() => void) | null = null;
  const slot = renderSourceControl(
    TwoLists,
    {},
    {
      pageSources: () => SOURCES,
      hostChanges: ({ keys }) => mapKeys(keys, makeHostRows([])),
      inbox: ({ keys }) => mapKeys(keys, makeSourceRows(rows)),
      changeDetail: detailsFor(
        () => rows,
        (r) => ({ canMarkReady: r.state === "draft" }),
      ),
      changeForgeAction: (input) => {
        writes.push(input);
        if (input.action.kind === "close") return { status: "done" as const };
        return new Promise((resolve) => {
          release = () => resolve({ status: "done" as const });
        });
      },
    },
  );
  await waitFor(() => expect(slot.getAllByTestId("sc-changes-nav")).toHaveLength(2));
  const [first, second] = slot.getAllByTestId("sc-changes-nav").map((nav) => within(nav));
  await waitFor(() => expect(second!.getAllByTestId("sc-nav-row")).toHaveLength(2));
  const box = (list: typeof first, key: string) =>
    list!.getAllByTestId("sc-row-check").find((each) => each.getAttribute("data-key") === key)!;
  const pick = async (list: typeof first, testId: string) => {
    const trigger = list!.getByTestId("sc-bulk-actions");
    act(() => {
      trigger.focus();
      fireEvent.keyDown(trigger, { key: "Enter" });
    });
    const item = await slot.findByTestId(testId, {}, { timeout: 4000 });
    act(() => {
      item.focus();
      fireEvent.keyDown(item, { key: "Enter" });
    });
  };

  fireEvent.click(box(second, rows[1]!.key));
  await pick(second, "sc-bulk-close");
  const close = await second!.findByRole("button", { name: "Close 1" });

  fireEvent.click(box(first, rows[0]!.key));
  await pick(first, "sc-bulk-ready");
  await waitFor(() => expect(release).not.toBeNull());
  // Both lists are the one Changes list scope, so the second shows the run in place of its
  // question. (Across scopes the confirm stays and turns off: see stack-review.test.tsx.)
  await waitFor(() => expect(second!.queryByRole("button", { name: "Close 1" })).toBeNull());
  expect(close.isConnected).toBe(false);
  expect(writes.map((write) => write.action.kind)).toEqual(["setDraft"]);

  act(() => release!());
  await waitFor(() =>
    expect(first!.getByTestId("sc-bulk-outcome").textContent).toBe(`Marked ready ${label(1)}.`),
  );
  // The question comes back once the run ends, and answering it writes then.
  const again = await second!.findByRole("button", { name: "Close 1" });
  await waitFor(() => expect(again).toHaveProperty("disabled", false));
  fireEvent.click(again);
  await waitFor(() =>
    expect(writes.map((write) => write.action.kind)).toEqual(["setDraft", "close"]),
  );
});

test("Copy links says so when bb could not write the clipboard", async () => {
  const rows = [row("scott/one", 1)];
  const slot = render(
    {
      inbox: ({ keys }) => mapKeys(keys, makeSourceRows(rows)),
      changeDetail: detailsFor(() => rows),
    },
    { experimental_copyToClipboard: async () => false },
  );
  await waitFor(() => expect(slot.getAllByTestId("sc-nav-row")).toHaveLength(1));
  fireEvent.click(checkbox(slot, rows[0]!.key));
  await choose(slot, "sc-bulk-copy");
  await waitFor(() =>
    expect(slot.getByTestId("sc-bulk-outcome").textContent).toBe("Couldn't copy the links."),
  );
});

// Round 2, finding 2: a refresh that changes the selection cancels the question it was asked about.
test("Close survives a reorder but cancels without writing when a selected row leaves", async () => {
  let rows = [row("scott/one", 1), row("scott/two", 2)];
  const all = rows;
  const calls: unknown[] = [];
  const slot = render({
    inbox: ({ keys }) => mapKeys(keys, makeSourceRows(rows)),
    changeDetail: detailsFor(() => all),
    changeForgeAction: (input) => {
      calls.push(input);
      return { status: "done" as const };
    },
  });
  await waitFor(() => expect(slot.getAllByTestId("sc-nav-row")).toHaveLength(2));
  for (const r of rows) fireEvent.click(checkbox(slot, r.key));
  await choose(slot, "sc-bulk-close");
  await slot.findByRole("button", { name: "Close 2" });
  // A change in list order alone leaves the same two pull requests selected.
  rows = [{ ...all[0]!, sort: 3 }, all[1]!];
  await slot.experimental_invalidateRpc([accountTag("smsunarto")]);
  await waitFor(() =>
    expect(slot.getAllByTestId("sc-nav-row")[0]!.getAttribute("data-key")).toBe(all[1]!.key),
  );
  expect(slot.getByRole("button", { name: "Close 2" })).toBeTruthy();
  // The second leaves the inbox while its pull request stays open.
  rows = [rows[0]!];
  await slot.experimental_invalidateRpc([accountTag("smsunarto")]);
  await waitFor(() => expect(slot.getByTestId("sc-bulk-count").textContent).toBe("1 selected"));
  expect(slot.queryByRole("button", { name: "Close 2" })).toBeNull();
  expect(slot.getByTestId("sc-bulk-outcome").textContent).toBe(
    "The selection changed, so nothing was written. Choose the action again.",
  );
  expect(calls).toEqual([]);
});

// Round 2, finding 10: Open on GitHub follows the selection, not which details have arrived.
test("Open on GitHub stays off for two selected while the second is still loading", async () => {
  const rows = [row("scott/one", 1), row("scott/two", 2)];
  const second = deferred<Record<string, ChangeDetail>>();
  const slot = render({
    inbox: ({ keys }) => mapKeys(keys, makeSourceRows(rows)),
    changeDetail: ({ keys }) =>
      keys.includes(rows[1]!.key) && keys.length === 1
        ? second.promise
        : detailsFor(() => [rows[0]!])({ keys: keys.filter((k) => k === rows[0]!.key) }),
  });
  await waitFor(() => expect(slot.getAllByTestId("sc-nav-row")).toHaveLength(2));
  fireEvent.click(checkbox(slot, rows[0]!.key));
  openActions(slot);
  const open = await slot.findByTestId("sc-bulk-open", {}, { timeout: 4000 });
  await waitFor(() => expect(open.getAttribute("data-disabled")).toBeNull());
  act(() => {
    fireEvent.keyDown(open, { key: "Escape" });
  });
  fireEvent.click(checkbox(slot, rows[1]!.key));
  openActions(slot);
  const later = await slot.findByTestId("sc-bulk-open", {}, { timeout: 4000 });
  expect(later.getAttribute("data-disabled")).not.toBeNull();
  expect(later.getAttribute("title")).toBe("Still reading the selected changes");
  await act(async () => second.resolve(detailsFor(() => rows)({ keys: [rows[1]!.key] })));
  await waitFor(() =>
    expect(slot.getByTestId("sc-bulk-open").getAttribute("title")).toBe(
      "A browser opens one tab per click. Copy the links to open several.",
    ),
  );
});

const ACTIONS = ["ready", "draft", "open", "copy", "close"].map((id) => `sc-bulk-${id}`);

test("no action counts or runs until every selected change is read, by bb and by GitHub", async () => {
  const rows = [1, 2, 3].map((n) => row(`scott/c${n}`, n, { state: "draft" }));
  const written: string[] = [];
  let pending = true;
  let forge: ReturnType<typeof makeChangeDetail>["forge"] = { state: "unread" };
  const read = detailsFor(
    () => rows,
    (r) => ({ canMarkReady: true, ...(r.number === 3 ? { forge } : {}) }),
  );
  const slot = render({
    inbox: ({ keys }) => mapKeys(keys, makeSourceRows(rows)),
    // Two are read at once; the third waits for its checkout, then for GitHub.
    changeDetail: ({ keys }) => ({
      ...read({ keys }),
      ...(pending ? { [rows[2]!.key]: { state: "pending" as const } } : {}),
    }),
    changeForgeAction: ({ key }) => {
      written.push(key);
      return { status: "done" as const };
    },
  });
  await waitFor(() => expect(slot.getAllByTestId("sc-nav-row")).toHaveLength(3));
  for (const each of rows) fireEvent.click(checkbox(slot, each.key));
  await choose(slot, "sc-bulk-ready");
  const nothingYet = () => {
    for (const id of ACTIONS) {
      const item = slot.getByTestId(id);
      expect(item.getAttribute("data-disabled")).not.toBeNull();
      expect(item.getAttribute("title")).toBe("Still reading the selected changes");
      expect(item.querySelector(".animate-pulse")).not.toBeNull();
      expect(item.textContent).not.toMatch(/\d|…/);
    }
  };
  await waitFor(nothingYet);
  pending = false;
  await slot.experimental_invalidateRpc([changeTag(rows[2]!.key)]);
  nothingYet();
  expect(written).toEqual([]);
  expect(slot.getByTestId("sc-bulk-count").textContent).toBe("3 selected");
  forge = { state: "read", at: 1 };
  await slot.experimental_invalidateRpc([changeTag(rows[2]!.key)]);
  const ready = slot.getByTestId("sc-bulk-ready");
  await waitFor(() => expect(ready.textContent).toBe("Mark ready for review3"));
  act(() => {
    ready.focus();
    fireEvent.keyDown(ready, { key: "Enter" });
  });
  await waitFor(() => expect(written.toSorted()).toEqual(rows.map((each) => each.key).toSorted()));
});

test("a selected change that could not be read says so; Retry keeps the menu open and counts again", async () => {
  const rows = [row("scott/one", 1, { state: "draft" })];
  let answer: () => Promise<Record<string, ChangeDetail>> = () =>
    Promise.reject(new Error("bb is away"));
  const slot = render({
    inbox: ({ keys }) => mapKeys(keys, makeSourceRows(rows)),
    changeDetail: () => answer(),
  });
  await waitFor(() => expect(slot.getAllByTestId("sc-nav-row")).toHaveLength(1));
  fireEvent.click(checkbox(slot, rows[0]!.key));
  openActions(slot);
  const retry = await slot.findByTestId("sc-bulk-retry", {}, { timeout: 4000 });
  expect(retry.textContent).toBe("Couldn't read every change. Retry");
  const menu = () => slot.getByRole("menu");
  expect(menu().querySelector(".animate-pulse")).toBeNull();
  expect(slot.getByTestId("sc-bulk-copy").getAttribute("title")).toBeNull();
  expect(slot.getByTestId("sc-bulk-copy").getAttribute("data-disabled")).not.toBeNull();
  const again = deferred<Record<string, ChangeDetail>>();
  answer = () => again.promise;
  act(() => {
    retry.focus();
    fireEvent.keyDown(retry, { key: "Enter" });
  });
  await waitFor(() => expect(retry.textContent).toBe("Retrying…"));
  expect(slot.getByTestId("sc-bulk-ready").querySelector(".animate-pulse")).not.toBeNull();
  await act(async () =>
    again.resolve(
      detailsFor(
        () => rows,
        () => ({ canMarkReady: true }),
      )({ keys: [rows[0]!.key] }),
    ),
  );
  await waitFor(() => expect(slot.queryByTestId("sc-bulk-retry")).toBeNull());
  expect(slot.getByTestId("sc-bulk-ready").textContent).toBe("Mark ready for review1");
});

const BAD_GATEWAY = { kind: "failed" as const, site: "GitHub", detail: "HTTP 502" };
const NEVER_ANSWERED = { state: "failed" as const, at: null, problem: BAD_GATEWAY };
/** A branch whose pull request GitHub never told bb about: no number, no head, and it looks local. */
const unknownTo = (r: ChangeRow) =>
  detailOf(
    { ...r, number: null, url: null, state: "local" },
    { head: null, forge: NEVER_ANSWERED },
  );

test("a pull request GitHub never answered for turns every action off, until Retry has read it", async () => {
  const rows = [row("scott/one", 1, { state: "draft" }), row("scott/two", 2, { state: "draft" })];
  let known = false;
  const read = detailsFor(
    () => rows,
    () => ({ canMarkReady: true }),
  );
  const asked: string[] = [];
  const again = deferred<{ ok: true }>();
  const slot = render({
    inbox: ({ keys }) => mapKeys(keys, makeSourceRows(rows)),
    changeDetail: ({ keys }) => {
      const answer: Record<string, ChangeDetail> = read({ keys });
      if (!known && keys.includes(rows[1]!.key)) answer[rows[1]!.key] = unknownTo(rows[1]!);
      return answer;
    },
    refreshChange: ({ key }) => {
      asked.push(key);
      return again.promise;
    },
  });
  await waitFor(() => expect(slot.getAllByTestId("sc-nav-row")).toHaveLength(2));
  for (const each of rows) fireEvent.click(checkbox(slot, each.key));
  openActions(slot);
  const retry = await slot.findByTestId("sc-bulk-retry", {}, { timeout: 4000 });
  const all = (title: string | null, shimmers: boolean) => {
    for (const id of ACTIONS) {
      const item = slot.getByTestId(id);
      expect(item.getAttribute("data-disabled")).not.toBeNull();
      expect(item.getAttribute("title")).toBe(title);
      expect(item.textContent).not.toMatch(/\d/);
      expect(item.querySelector(".animate-pulse") !== null).toBe(shimmers);
    }
  };
  all(null, false);
  act(() => {
    retry.focus();
    fireEvent.keyDown(retry, { key: "Enter" });
  });
  await waitFor(() => expect(retry.textContent).toBe("Retrying…"));
  all("Still reading the selected changes", true);
  expect(asked).toEqual([rows[1]!.key]);
  known = true;
  await act(async () => again.resolve({ ok: true }));
  await waitFor(() => expect(slot.queryByTestId("sc-bulk-retry")).toBeNull());
  expect(slot.getByTestId("sc-bulk-ready").textContent).toBe("Mark ready for review2");
});

test("a Retry is its own selection's: another one neither shows it nor ends with it", async () => {
  const rows = [row("scott/one", 1), row("scott/two", 2)];
  const reads = rows.map(() => deferred<{ ok: true }>());
  const asked: string[] = [];
  const slot = render({
    inbox: ({ keys }) => mapKeys(keys, makeSourceRows(rows)),
    changeDetail: ({ keys }) =>
      Object.fromEntries(keys.map((k) => [k, unknownTo(rows.find((each) => each.key === k)!)])),
    refreshChange: ({ key }) => {
      asked.push(key);
      return reads[rows.findIndex((each) => each.key === key)]!.promise;
    },
  });
  await waitFor(() => expect(slot.getAllByTestId("sc-nav-row")).toHaveLength(2));
  const retryText = () => slot.getByTestId("sc-bulk-retry").textContent;
  const swap = async (from: ChangeRow, to: ChangeRow) => {
    act(() => {
      fireEvent.keyDown(slot.getByRole("menu"), { key: "Escape" });
    });
    // The bar stays while anything is selected.
    fireEvent.click(checkbox(slot, to.key));
    fireEvent.click(checkbox(slot, from.key));
    openActions(slot);
    await slot.findByTestId("sc-bulk-retry", {}, { timeout: 4000 });
  };
  fireEvent.click(checkbox(slot, rows[0]!.key));
  await choose(slot, "sc-bulk-retry");
  await waitFor(() => expect(retryText()).toBe("Retrying…"));
  await swap(rows[0]!, rows[1]!);
  await waitFor(() => expect(retryText()).toBe("Couldn't read every change. Retry"));
  act(() => {
    const retry = slot.getByTestId("sc-bulk-retry");
    retry.focus();
    fireEvent.keyDown(retry, { key: "Enter" });
  });
  await waitFor(() => expect(retryText()).toBe("Retrying…"));
  expect(asked).toEqual(rows.map((each) => each.key));
  // Back on the first while both run: it is still being read.
  await swap(rows[1]!, rows[0]!);
  expect(retryText()).toBe("Retrying…");
  await swap(rows[0]!, rows[1]!);
  await act(async () => reads[0]!.resolve({ ok: true }));
  await act(async () => new Promise((resolve) => setTimeout(resolve, 50)));
  expect(retryText()).toBe("Retrying…");
  await act(async () => reads[1]!.resolve({ ok: true }));
  await waitFor(() => expect(retryText()).toBe("Couldn't read every change. Retry"));
});

test("a Retry reads only what has no answer: once that is unchecked, the rest can act", async () => {
  const [healthy, failed] = [row("scott/one", 1), row("scott/two", 2)];
  const again = deferred<{ ok: true }>();
  const slot = render({
    inbox: ({ keys }) => mapKeys(keys, makeSourceRows([healthy, failed])),
    changeDetail: ({ keys }) =>
      Object.fromEntries(
        keys.map((k) => [k, k === failed.key ? unknownTo(failed) : detailOf(healthy)]),
      ),
    refreshChange: () => again.promise,
  });
  await waitFor(() => expect(slot.getAllByTestId("sc-nav-row")).toHaveLength(2));
  fireEvent.click(checkbox(slot, healthy.key));
  fireEvent.click(checkbox(slot, failed.key));
  await choose(slot, "sc-bulk-retry");
  await waitFor(() => expect(slot.getByTestId("sc-bulk-retry").textContent).toBe("Retrying…"));
  act(() => {
    fireEvent.keyDown(slot.getByRole("menu"), { key: "Escape" });
  });
  fireEvent.click(checkbox(slot, failed.key));
  openActions(slot);
  const copy = await slot.findByTestId("sc-bulk-copy", {}, { timeout: 4000 });
  expect(slot.queryByTestId("sc-bulk-retry")).toBeNull();
  expect(copy.getAttribute("aria-disabled")).not.toBe("true");
});

test("Retry reads many failed pull requests a few at a time", async () => {
  const rows = [1, 2, 3, 4, 5, 6].map((n) => row(`scott/c${n}`, n));
  let running = 0;
  let most = 0;
  const asked: string[] = [];
  const slot = render({
    inbox: ({ keys }) => mapKeys(keys, makeSourceRows(rows)),
    changeDetail: ({ keys }) =>
      Object.fromEntries(keys.map((k) => [k, unknownTo(rows.find((each) => each.key === k)!)])),
    refreshChange: async ({ key }) => {
      asked.push(key);
      most = Math.max(most, ++running);
      await new Promise((resolve) => setTimeout(resolve, 5));
      running -= 1;
      return { ok: true as const };
    },
  });
  await waitFor(() => expect(slot.getAllByTestId("sc-nav-row")).toHaveLength(6));
  for (const each of rows) fireEvent.click(checkbox(slot, each.key));
  await choose(slot, "sc-bulk-retry");
  await waitFor(() => expect(asked).toHaveLength(6));
  expect(most).toBe(3);
});

test("a change that failed and was deselected is not the failure of one GitHub has yet to answer for", async () => {
  const rows = [row("scott/one", 1), row("scott/two", 2)];
  const slot = render({
    inbox: ({ keys }) => mapKeys(keys, makeSourceRows(rows)),
    changeDetail: ({ keys }) =>
      keys.includes(rows[1]!.key)
        ? Promise.reject(new Error("bb is away"))
        : mapKeys(keys, detailOf(rows[0]!, { forge: { state: "unread" } })),
  });
  await waitFor(() => expect(slot.getAllByTestId("sc-nav-row")).toHaveLength(2));
  const close = () =>
    act(() => {
      fireEvent.keyDown(slot.getByRole("menu"), { key: "Escape" });
    });
  const copy = () => slot.findByTestId("sc-bulk-copy", {}, { timeout: 4000 });
  fireEvent.click(checkbox(slot, rows[0]!.key));
  openActions(slot);
  await waitFor(async () =>
    expect((await copy()).getAttribute("title")).toBe("Still reading the selected changes"),
  );
  close();
  fireEvent.click(checkbox(slot, rows[1]!.key));
  openActions(slot);
  await slot.findByTestId("sc-bulk-retry", {}, { timeout: 4000 });
  close();
  fireEvent.click(checkbox(slot, rows[1]!.key));
  openActions(slot);
  await copy();
  await act(async () => new Promise((resolve) => setTimeout(resolve, 50)));
  expect(slot.queryByTestId("sc-bulk-retry")).toBeNull();
  expect((await copy()).getAttribute("title")).toBe("Still reading the selected changes");
});

// Round 2, finding 11: the lift after a long press on the state glyph lands on the checkbox now
// shown there; it must not toggle the row back off.
test("a long press on the state glyph keeps the row checked when the lift lands on its checkbox", async () => {
  const rows = [row("scott/one", 1), row("scott/two", 2)];
  const slot = render({ inbox: ({ keys }) => mapKeys(keys, makeSourceRows(rows)) });
  await waitFor(() => expect(slot.getAllByTestId("sc-nav-row")).toHaveLength(2));
  const [first] = slot.getAllByTestId("sc-nav-row");
  const key = first!.getAttribute("data-key")!;
  vi.useFakeTimers();
  try {
    touch(first!, "pointerDown");
    act(() => vi.advanceTimersByTime(LONG_PRESS_MS));
    touch(first!, "pointerUp");
    fireEvent.click(checkbox(slot, key));
    expect(slot.getByTestId("sc-bulk-count").textContent).toBe("1 selected");
    // Once the lift has passed, the checkbox toggles again.
    act(() => vi.advanceTimersByTime(1_000));
    fireEvent.click(checkbox(slot, key));
    expect(slot.getByTestId("sc-bulk-count").textContent).toBe("Select changes");
  } finally {
    vi.useRealTimers();
  }
});

// Round 2, finding 12: a long outcome scrolls in a bounded region, so the bar below stays in reach.
test("an outcome scrolls inside a height-bounded region with the native bar hidden", async () => {
  const rows = [row("scott/one", 1, { state: "draft" })];
  const slot = render({
    inbox: ({ keys }) => mapKeys(keys, makeSourceRows(rows)),
    changeDetail: detailsFor(
      () => rows,
      () => ({ canMarkReady: true }),
    ),
    changeForgeAction: () => ({ status: "conflict" as const, detail: "x".repeat(2_000) }),
  });
  await waitFor(() => expect(slot.getAllByTestId("sc-nav-row")).toHaveLength(1));
  fireEvent.click(checkbox(slot, rows[0]!.key));
  await choose(slot, "sc-bulk-ready");
  const outcome = await slot.findByTestId("sc-bulk-outcome", {}, { timeout: 4000 });
  const region = slot.getByTestId("sc-bulk-outcome-scroll");
  expect(region.contains(outcome)).toBe(true);
  expect(region.className).toContain("max-h-32");
  expect(region.className).toContain("overflow-y-auto");
  expect(region.className).toContain("[scrollbar-width:none]");
});

async function selectForCopy(copy: () => Promise<boolean>) {
  const rows = [row("scott/one", 1), row("scott/two", 2)];
  const slot = render(
    {
      inbox: ({ keys }) => mapKeys(keys, makeSourceRows(rows)),
      changeDetail: detailsFor(() => rows),
    },
    { experimental_copyToClipboard: copy },
  );
  await waitFor(() => expect(slot.getAllByTestId("sc-nav-row")).toHaveLength(2));
  for (const r of rows.toReversed()) fireEvent.click(checkbox(slot, r.key));
  return slot;
}

// Ported from bc6cae3d0 (scott/source-control-copy-feedback).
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

// Round 3, finding 3: a touch the system cancels (a scroll) sends no click, so the next tap counts.
test("after a long press whose touch is cancelled, the next tap on Clear clears", async () => {
  const rows = [row("scott/one", 1), row("scott/two", 2)];
  const slot = render({ inbox: ({ keys }) => mapKeys(keys, makeSourceRows(rows)) });
  await waitFor(() => expect(slot.getAllByTestId("sc-nav-row")).toHaveLength(2));
  const [first] = slot.getAllByTestId("sc-nav-row");
  vi.useFakeTimers();
  try {
    touch(first!, "pointerDown");
    act(() => vi.advanceTimersByTime(LONG_PRESS_MS));
    expect(slot.getByTestId("sc-bulk-count").textContent).toBe("1 selected");
    touch(first!, "pointerCancel");
    act(() => vi.advanceTimersByTime(70));
    fireEvent.click(slot.getByTestId("sc-bulk-clear"));
  } finally {
    vi.useRealTimers();
  }
  expect(slot.queryByTestId("sc-bulk-bar")).toBeNull();
});

// BBP-364 round 6: a run belongs to the Changes list scope, not to the bar that started it. A list
// that unmounts mid-run and mounts again shows the run, then its outcome, until Dismiss.
test("a run outlives its list: a list that mounts again shows the run and its outcome", async () => {
  // More rows than run at once, so the later writes go out after the list unmounts.
  const rows = [1, 2, 3, 4, 5].map((n) => row(`scott/n${n}`, n, { state: "draft" }));
  const releases: (() => void)[] = [];
  const writes: string[] = [];
  let shown = true;
  const toggles = new Set<() => void>();
  const show = (on: boolean) => {
    shown = on;
    for (const listener of toggles) listener();
  };
  function Toggle() {
    const on = useSyncExternalStore(
      (listener) => {
        toggles.add(listener);
        return () => toggles.delete(listener);
      },
      () => shown,
    );
    return on ? <Route /> : null;
  }
  subPath = "";
  const slot = renderSourceControl(
    Toggle,
    {},
    {
      pageSources: () => SOURCES,
      hostChanges: ({ keys }) => mapKeys(keys, makeHostRows([])),
      inbox: ({ keys }) => mapKeys(keys, makeSourceRows(rows)),
      changeDetail: detailsFor(
        () => rows,
        () => ({ canMarkReady: true }),
      ),
      changeForgeAction: (input) => {
        writes.push(input.key);
        return new Promise((resolve) => {
          releases.push(() => resolve({ status: "done" as const }));
        });
      },
    },
  );
  await waitFor(() => expect(slot.getAllByTestId("sc-nav-row")).toHaveLength(5));
  fireEvent.click(checkbox(slot, rows[0]!.key));
  fireEvent.click(checkbox(slot, rows[4]!.key), { shiftKey: true });
  await choose(slot, "sc-bulk-ready");
  await waitFor(() => expect(writes).toHaveLength(3));

  act(() => show(false));
  expect(slot.queryByTestId("sc-changes-nav")).toBeNull();
  // The first three settle while no list is drawn; the last two go out then.
  act(() => {
    for (const release of releases.splice(0)) release();
  });
  await waitFor(() => expect(writes).toHaveLength(5));
  act(() => show(true));
  await waitFor(() => expect(slot.getAllByTestId("sc-nav-row")).toHaveLength(5));
  expect(slot.getByTestId("sc-bulk-bar")).toBeTruthy();
  expect(slot.getByTestId("sc-bulk-actions")).toHaveProperty("disabled", true);
  act(() => {
    for (const release of releases.splice(0)) release();
  });
  await waitFor(() =>
    expect(slot.getByTestId("sc-bulk-outcome").textContent).toMatch(/^Marked ready /),
  );
  const outcome = slot.getByTestId("sc-bulk-outcome").textContent!;
  for (const n of [1, 2, 3, 4, 5]) expect(outcome).toContain(label(n));
  fireEvent.click(slot.getByRole("button", { name: "Dismiss" }));
  await waitFor(() => expect(slot.queryByTestId("sc-bulk-bar")).toBeNull());
});

// BBP-364 round 7: a scope with no run, no pending result and no outcome leaves no entry behind,
// and a Clear drops a pending copy's entry, so its late answer lands nowhere.
test("four Clear calls leave no registry entries, and a copy answered after Clear shows nothing", async () => {
  const pending = deferred<boolean>();
  const copy = vi
    .fn<() => Promise<boolean>>()
    .mockResolvedValueOnce(true)
    .mockResolvedValueOnce(false)
    .mockResolvedValueOnce(true)
    .mockReturnValueOnce(pending.promise);
  const slot = await selectForCopy(copy);
  const rows = slot.getAllByTestId("sc-nav-row");
  const reselect = () => {
    for (const each of slot.getAllByTestId("sc-row-check").toReversed()) fireEvent.click(each);
  };
  for (let round = 0; round < 3; round += 1) {
    if (round > 0) reselect();
    await choose(slot, "sc-bulk-copy");
    await waitFor(() => expect(slot.getByTestId("sc-bulk-outcome")).toBeTruthy());
    expect(bulkRunScopes()).toHaveLength(1);
    fireEvent.click(slot.getByTestId("sc-bulk-clear"));
    await waitFor(() => expect(slot.queryByTestId("sc-bulk-bar")).toBeNull());
    expect(bulkRunScopes()).toEqual([]);
  }
  // The fourth copy is still waiting on the clipboard when Clear comes.
  reselect();
  await choose(slot, "sc-bulk-copy");
  await waitFor(() => expect(copy).toHaveBeenCalledTimes(4));
  expect(bulkRunScopes()).toHaveLength(1);
  fireEvent.click(slot.getByTestId("sc-bulk-clear"));
  expect(bulkRunScopes()).toEqual([]);
  await act(async () => pending.resolve(true));
  expect(bulkRunScopes()).toEqual([]);
  expect(slot.queryByTestId("sc-bulk-bar")).toBeNull();
  expect(rows).toHaveLength(2);
});
