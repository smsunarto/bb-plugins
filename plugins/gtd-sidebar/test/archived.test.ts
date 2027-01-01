// The Archived shelf: what it reads and when, what it leaves out, and what a
// row does. The list under it is the real one, gate included.
import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it, vi } from "vite-plus/test";
import type { PluginSidebarThread } from "@get-bb/plugin-sdk/app";
import {
  EMPTY_QUEUE,
  installInboxDomShims,
  makeSidebarProjects,
  makeSidebarThread as thread,
} from "./helpers.ts";

installInboxDomShims();
const { act, cleanup, configure, fireEvent, screen, waitFor, within } =
  await import("@testing-library/react");
const { installTestPluginRuntime, loadPluginApp, renderSlot } =
  await import("@get-bb/plugin-sdk/testing/app");
installTestPluginRuntime();
// A busy machine can take over the default second to run a short timer.
configure({ asyncUtilTimeout: 10_000 });
const { ARCHIVE_PAGE_SIZE } = await import("../hooks/use-archived-threads.ts");
// Counts the rows drawn: each one draws this once.
const { ModelLogo } = await import("../components/inbox/model-logo.tsx");
let drawn: string[] = [];
vi.doMock("../components/inbox/model-logo.tsx", () => ({
  ModelLogo: (props: Parameters<typeof ModelLogo>[0]) => {
    drawn.push(props.thread.id);
    return ModelLogo(props);
  },
}));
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
  drawn = [];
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
    listBlocked: () => ({ marks: [] }),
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
      queue: EMPTY_QUEUE,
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
});

describe("a row", () => {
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
});
