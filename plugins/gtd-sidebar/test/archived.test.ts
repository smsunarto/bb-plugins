// The Archived shelf: what it reads and when, what it leaves out, and what a
// row does. The list under it is the real one, gate included.
import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "bun:test";
import type { PluginSidebarThread } from "@get-bb/plugin-sdk/app";
import {
  deferred,
  installInboxDomShims,
  makeSettledThread,
  makeSidebarProjects,
  makeSidebarThread as thread,
} from "./helpers.ts";

installInboxDomShims();
const { act, cleanup, fireEvent, screen, waitFor, within } = await import("@testing-library/react");
const { installTestPluginRuntime, loadPluginApp, renderSlot } =
  await import("@get-bb/plugin-sdk/testing/app");
installTestPluginRuntime();
const { ARCHIVE_PAGE_SIZE } = await import("../hooks/use-archived-threads.ts");
const { buildInboxWindow } = await import("../lib/inbox-window.ts");
const app = await loadPluginApp(() => import("../app.tsx"));
const inbox = app.threadLists[0]!;

const DAY = 24 * 60 * 60 * 1000;
const NOW = Date.now();

/** A thread as `threads.list` answers: archived `days` ago. */
const entry = (id: string, days = 2, overrides: object = {}) => ({
  id,
  projectId: "one",
  environmentId: null,
  environmentHostId: null,
  providerId: "codex",
  title: id,
  titleFallback: null,
  parentThreadId: null,
  sourceThreadId: null,
  lifecycleOwnerThreadId: null,
  originKind: null,
  originPluginId: null,
  visibility: "visible",
  archivedAt: NOW - days * DAY,
  createdAt: 1,
  updatedAt: 1,
  latestAttentionAt: 1,
  ...overrides,
});
type Entry = ReturnType<typeof entry>;
const crew = (id: string, days = 2) => entry(id, days, { originPluginId: "captain" });

interface ListArgs {
  archived?: boolean;
  offset?: number;
  limit: number;
  signal: AbortSignal;
  threadIds?: readonly string[];
}

let archive: Entry[] = [];
/** The shelf's own reads, in order. */
let reads: { offset: number; limit: number; signal: AbortSignal }[] = [];
/** Answers in place of `archive`, one a read. */
let answers: (() => Promise<Entry[]>)[] = [];
let unarchived: string[] = [];
let descendantsFail = false;
let changed: ((event: { id?: string; changes: string[] }) => void)[] = [];

beforeEach(() => {
  archive = [];
  reads = [];
  answers = [];
  unarchived = [];
  descendantsFail = false;
  changed = [];
});
afterEach(cleanup);

const slotOptions = (threads: readonly PluginSidebarThread[]) => ({
  pluginId: "gtd-sidebar",
  settings: {},
  realtimeConnectionState: "connected",
  sidebarThreads: {
    status: "ready",
    threads,
    projects: makeSidebarProjects(),
    sections: [],
    experimental_archived: {
      status: "ready",
      hasNextPage: false,
      isFetchingNextPage: false,
      isFetchNextPageError: false,
      fetchNextPage: async () => {},
    },
  },
  rpc: {
    listLifecycle: () => ({ rows: [] }),
    listExpandedThreads: () => ({ threadIds: [] }),
    listAutomationThreads: () => ({ threadIds: ["shelved-automation"] }),
    listAutoSettle: () => ({ overrides: {} }),
    listGroups: () => ({ groups: [] }),
  },
  sdk: {
    subscribe: ({ event, callback }: { event: string; callback: never }) => {
      if (event === "thread:changed") changed.push(callback);
      return () => {
        changed = changed.filter((listener) => listener !== callback);
      };
    },
    threads: {
      list: async ({ archived, offset = 0, limit, signal, threadIds }: ListArgs) => {
        if (threadIds) return archive.filter(({ id }) => threadIds.includes(id));
        if (archived !== true) return [];
        reads.push({ offset, limit, signal });
        return answers.shift()?.() ?? archive.slice(offset, offset + limit);
      },
      unarchive: async ({ threadId }: { threadId: string }) => {
        unarchived.push(threadId);
        archive = archive.filter(({ id }) => id !== threadId);
        for (const listener of changed) listener({ id: threadId, changes: ["archived-changed"] });
        return {};
      },
      experimental_listDescendants: async ({ threadIds }: { threadIds: string[] }) => {
        if (descendantsFail) throw new Error("offline");
        const under = (id: string): string[] =>
          archive.flatMap((t) => (t.parentThreadId === id ? [t.id].concat(under(t.id)) : []));
        return { threads: threadIds.map((id) => ({ threadId: id, descendantIds: under(id) })) };
      },
      get: async ({ threadId }: { threadId: string }) => archive.find(({ id }) => id === threadId),
    },
    hosts: { list: async () => [] },
    plugins: { list: async () => ({ plugins: [] }) },
    system: { config: async () => ({ primaryHostId: "local" }) },
  },
});

async function mount(
  threads: readonly PluginSidebarThread[] = [thread("active")],
  isCompactViewport = false,
) {
  const slot = renderSlot(
    inbox,
    {
      activeThreadId: null,
      activeProjectId: null,
      isCompactViewport,
      onNavigate() {},
      experimental_scrollElement: document.body,
    },
    slotOptions(threads) as never,
  );
  await screen.findByRole("region", { name: "Archived" });
  return slot;
}

const shelf = () => screen.getByRole("region", { name: "Archived" });
const toggle = () => within(within(shelf()).getByRole("heading", { level: 2 })).getByRole("button");
const open = () => fireEvent.click(toggle());
const rows = (root: Element = shelf()) =>
  [...root.querySelectorAll("[data-gtd-row]")].map((row) => row.getAttribute("data-gtd-row"));
const shown = (ids: readonly string[]) => waitFor(() => assert.deepEqual(rows(), ids));
const loader = () => within(shelf()).queryByRole("status", { name: "Loading archived threads" });
const ids = (count: number, prefix = "t") =>
  Array.from({ length: count }, (_, index) => `${prefix}${index}`);
const settle = () => act(() => new Promise<void>((resolve) => setTimeout(resolve, 30)));

describe("closed", () => {
  it("comes last, folded, and reads nothing", async () => {
    archive = [entry("old")];
    await mount([thread("active"), makeSettledThread("today")]);
    await settle();
    const headings = screen.getAllByRole("heading", { level: 2 }).map((node) => node.textContent);
    assert.deepEqual(headings, ["Next Action", "Settled", "Archived"]);
    assert.equal(toggle().getAttribute("aria-expanded"), "false");
    assert.equal(toggle().getAttribute("aria-label"), "Archived");
    assert.deepEqual(rows(), []);
    assert.equal(reads.length, 0);
  });

  it("stays reachable when the list has no other thread", async () => {
    archive = [entry("old")];
    await mount([]);
    assert.ok(screen.getByText("No threads yet"));
    open();
    await shown(["old"]);
    assert.ok(screen.getByText("No threads yet"));
  });

  it("holds a place in the window without a row", () => {
    const layout = buildInboxWindow(
      [
        { shelf: "settled", expanded: false, groups: [] },
        { shelf: "archived", expanded: false, groups: [] },
      ],
      true,
      () => true,
    );
    assert.deepEqual([...layout.headerIndex], [["shelf:archived", 0]]);
  });

  it("drops its rows, its reads and its listener", async () => {
    archive = ids(60).map((id) => entry(id));
    const before = changed.length;
    await mount();
    await settle();
    const idle = changed.length;
    assert.ok(idle >= before);
    open();
    await waitFor(() => assert.ok(rows().length > 0));
    assert.equal(changed.length, idle + 1);
    open();
    assert.equal(changed.length, idle);
    const done = reads.length;
    act(() => changed.forEach((listener) => listener({ id: "t0", changes: ["archived-changed"] })));
    await act(() => new Promise<void>((resolve) => setTimeout(resolve, 300)));
    assert.equal(reads.length, done);
    assert.deepEqual(rows(), []);
  });

  it("ends a read under way, and its late answer draws nothing", async () => {
    const page = deferred<Entry[]>();
    answers = [() => page.promise];
    await mount();
    open();
    await waitFor(() => assert.equal(reads.length, 1));
    open();
    assert.equal(reads[0]!.signal.aborted, true);
    await act(async () => page.resolve([entry("late")]));
    // Opened again, it reads from the start.
    archive = [entry("now")];
    open();
    await shown(["now"]);
    assert.deepEqual(
      reads.map(({ offset }) => offset),
      [0, 0],
    );
  });
});

describe("loading", () => {
  it("shimmers until the first answer, and never says it is empty", async () => {
    const page = deferred<Entry[]>();
    answers = [() => page.promise];
    await mount();
    open();
    assert.ok(loader());
    assert.ok(shelf().querySelector(".animate-pulse"));
    assert.equal(within(shelf()).queryByText("No archived threads"), null);
    await act(async () => page.resolve([entry("old")]));
    await shown(["old"]);
    assert.equal(loader(), null);
  });
});

describe("failed", () => {
  it("offers Retry, which shimmers and then draws", async () => {
    answers = [() => Promise.reject(new Error("offline"))];
    archive = [entry("old")];
    await mount();
    open();
    await within(shelf()).findByText("Couldn’t load archived threads.");
    assert.equal(loader(), null);
    await settle();
    assert.equal(reads.length, 1, "a failure is not read again by itself");
    fireEvent.click(within(shelf()).getByRole("button", { name: /Retry/ }));
    assert.ok(loader());
    await shown(["old"]);
  });

  it("keeps the rows it has when an older page fails", async () => {
    archive = ids(120).map((id, index) => entry(id, 2 + index));
    await mount();
    open();
    await waitFor(() => assert.equal(rows().length, ARCHIVE_PAGE_SIZE));
    answers = [() => Promise.reject(new Error("offline"))];
    fireEvent.click(within(shelf()).getByRole("button", { name: "Show more archived threads" }));
    await within(shelf()).findByText("Couldn’t load archived threads.");
    assert.equal(rows().length, ARCHIVE_PAGE_SIZE);
    fireEvent.click(within(shelf()).getByRole("button", { name: /Retry/ }));
    await waitFor(() => assert.equal(rows().length, 2 * ARCHIVE_PAGE_SIZE));
  });
});

describe("empty", () => {
  it("says so once bb has answered", async () => {
    await mount();
    open();
    await within(shelf()).findByText("No archived threads");
    assert.equal(loader(), null);
  });
});

describe("many", () => {
  it("draws a page, newest archive first, and more on request until the end", async () => {
    archive = ids(70).map((id, index) => entry(id, 2 + index));
    await mount();
    open();
    await shown(ids(ARCHIVE_PAGE_SIZE));
    assert.equal(reads.length, 1);
    fireEvent.click(within(shelf()).getByRole("button", { name: "Show more archived threads" }));
    await shown(ids(70));
    assert.deepEqual(
      reads.map(({ offset }) => offset),
      [0, ARCHIVE_PAGE_SIZE],
    );
    assert.equal(
      within(shelf()).queryByRole("button", { name: "Show more archived threads" }),
      null,
    );
  });

  it("reads past a page that is all crew", async () => {
    archive = [
      ...ids(ARCHIVE_PAGE_SIZE, "crew").map((id) => crew(id)),
      ...ids(ARCHIVE_PAGE_SIZE, "more").map((id) => crew(id, 3)),
      entry("mine", 4),
    ];
    await mount();
    open();
    await shown(["mine"]);
    assert.deepEqual(
      reads.map(({ offset }) => offset),
      [0, 50, 100],
    );
  });
});

describe("what it holds", () => {
  it("leaves out Captains, their crew, automations and SlopCop, as Settled does", async () => {
    archive = [
      crew("captain"),
      entry("crew-child", 2, { parentThreadId: "captain" }),
      entry("scheduled", 2, { originPluginId: "automations" }),
      entry("review", 2, { originPluginId: "slopcop" }),
      entry("shelved-automation"),
      entry("mine"),
      entry("mine-child", 2, { parentThreadId: "mine" }),
    ];
    await mount();
    open();
    await shown(["mine"]);
    fireEvent.click(within(shelf()).getByRole("button", { name: "Expand children of mine" }));
    await shown(["mine", "mine-child"]);
  });

  it("shows no thread twice: Settled keeps the last day, bb's list wins over the archive", async () => {
    archive = [entry("today", 0.1), entry("back"), entry("old", 3)];
    await mount([
      thread("back"),
      makeSettledThread("today", { archivedAt: NOW - 0.1 * DAY }),
      makeSettledThread("old", { archivedAt: NOW - 3 * DAY }),
    ]);
    open();
    await shown(["old"]);
    fireEvent.click(screen.getByRole("button", { name: "Settled (1)" }));
    await waitFor(() => {
      const all = rows(document.body);
      assert.deepEqual([...all].sort(), ["back", "old", "today"]);
    });
  });
});

describe("a row", () => {
  it("opens its thread", async () => {
    archive = [entry("old")];
    const slot = await mount();
    open();
    await shown(["old"]);
    fireEvent.click(shelf().querySelector('a[data-sidebar-thread-id="old"]')!);
    assert.deepEqual(
      slot.inspection.navigateCalls.map((call) => "threadId" in call && call.threadId),
      ["old"],
    );
  });

  it("unarchives from its menu, also one only a later page held, and leaves the shelf", async () => {
    archive = ids(70).map((id, index) => entry(id, 2 + index));
    await mount();
    open();
    await waitFor(() => assert.equal(rows().length, ARCHIVE_PAGE_SIZE));
    fireEvent.click(within(shelf()).getByRole("button", { name: "Show more archived threads" }));
    await waitFor(() => assert.equal(rows().length, 70));
    fireEvent.contextMenu(shelf().querySelector('a[data-sidebar-thread-id="t65"]')!);
    fireEvent.click(await screen.findByRole("menuitem", { name: "Unarchive" }));
    await waitFor(() => assert.deepEqual(unarchived, ["t65"]));
    await waitFor(() => assert.ok(!rows().includes("t65")));
    assert.equal(rows().length, 69);
  });

  it("brings back the subthreads archived with it, not one archived a second before", async () => {
    archive = [
      entry("parent", 3),
      entry("child", 3 - 28 / DAY, { parentThreadId: "parent" }),
      entry("grandchild", 3 - 89 / DAY, { parentThreadId: "child" }),
      entry("before", 3 + 1000 / DAY, { parentThreadId: "parent" }),
    ];
    await mount();
    open();
    await shown(["parent"]);
    fireEvent.click(within(shelf()).getByRole("button", { name: "Unarchive" }));
    await waitFor(() => assert.deepEqual(unarchived, ["parent", "child", "grandchild"]));
    await shown(["before"]);
  });

  it("stays when its subthreads can't be read", async () => {
    descendantsFail = true;
    archive = [entry("parent", 3), entry("child", 3, { parentThreadId: "parent" })];
    await mount();
    open();
    await shown(["parent"]);
    fireEvent.click(within(shelf()).getByRole("button", { name: "Unarchive" }));
    await settle();
    await shown(["parent"]);
    assert.deepEqual(unarchived, []);
  });

  it("goes when another window unarchives, deletes or renames it", async () => {
    archive = [entry("a", 2), entry("b", 3), entry("c", 4)];
    await mount();
    open();
    await shown(["a", "b", "c"]);
    archive = [entry("a", 2, { title: "renamed" }), entry("c", 4)];
    const done = reads.length;
    act(() => {
      for (const listener of changed) {
        listener({ id: "elsewhere", changes: ["archived-changed"] });
        listener({ id: "a", changes: ["status-changed"] });
        listener({ id: "b", changes: ["thread-deleted"] });
        listener({ id: "a", changes: ["title-changed"] });
      }
    });
    await shown(["a", "c"]);
    assert.equal(reads.length, done + 1, "a burst is one read");
    assert.ok(within(shelf()).getByText("renamed"));
  });

  it("offers a phone 44px targets", async () => {
    archive = ids(70).map((id, index) => entry(id, 2 + index));
    await mount(undefined, true);
    open();
    const more = await within(shelf()).findByRole("button", { name: "Show more archived threads" });
    assert.match(more.className, /\bh-11\b/);
    assert.match(
      within(shelf()).getAllByRole("button", { name: "Unarchive" })[0]!.className,
      /size-11/,
    );
  });
});
