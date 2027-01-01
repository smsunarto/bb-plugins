// @vitest-environment jsdom
import { act, cleanup, createEvent, fireEvent, waitFor } from "@testing-library/react";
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
import { LONG_PRESS_MS, resetBulkRuns } from "./bulk-bar.tsx";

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

const BAD_GATEWAY = { kind: "failed" as const, site: "GitHub", detail: "HTTP 502" };
const NEVER_ANSWERED = { state: "failed" as const, at: null, problem: BAD_GATEWAY };
/** A branch whose pull request GitHub never told bb about: no number, no head, and it looks local. */
const unknownTo = (r: ChangeRow) =>
  detailOf(
    { ...r, number: null, url: null, state: "local" },
    { head: null, forge: NEVER_ANSWERED },
  );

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
