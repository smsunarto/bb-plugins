// Selecting several threads in the list and acting on them together: bb's keys,
// the one menu, and what each action leaves selected. The list is the real one.
import assert from "node:assert/strict";
import { useSyncExternalStore } from "react";
import { afterEach, beforeEach, describe, it, vi } from "vite-plus/test";
import type { PluginSidebarThread } from "@get-bb/plugin-sdk/app";
import {
  EMPTY_QUEUE,
  installInboxDomShims,
  makeSettledThread,
  makeSidebarProjects,
  makeSidebarThread,
} from "./helpers.ts";

installInboxDomShims({ viewport: 40_000 });
const { act, cleanup, configure, fireEvent, screen, waitFor, within } =
  await import("@testing-library/react");
const { installTestPluginRuntime, loadPluginApp, renderSlot } =
  await import("@get-bb/plugin-sdk/testing/app");
installTestPluginRuntime();
configure({ asyncUtilTimeout: 10_000 });

// bb's list, its Archive and Delete flows, and its toasts, driven by the test.
let threads: readonly PluginSidebarThread[] = [];
const listeners = new Set<() => void>();
function setThreads(next: readonly PluginSidebarThread[]) {
  threads = next;
  for (const listener of listeners) listener();
}
const pause = () => new Promise((resolve) => setTimeout(resolve, 5));
let requested: [kind: "archive" | "delete", ids: readonly string[]][] = [];
/** The threads bb's flow moves; the rest fail. */
let moves: (ids: readonly string[]) => readonly string[] = (ids) => ids;
const requests = {
  requestArchive: async (ids: readonly string[]) => {
    requested.push(["archive", ids]);
    const gone = new Set(moves(ids));
    // bb draws the archive at once and takes a failed one back.
    const before = threads;
    const settle = (test: (id: string) => boolean) =>
      before.map((entry) =>
        test(entry.id)
          ? Object.assign({}, entry, { isArchived: true, archivedAt: Date.now() })
          : entry,
      );
    setThreads(settle((id) => ids.includes(id)));
    await pause();
    setThreads(settle((id) => gone.has(id)));
  },
  requestDelete: async (ids: readonly string[]) => {
    requested.push(["delete", ids]);
    const gone = new Set(moves(ids));
    await pause();
    setThreads(threads.filter(({ id }) => !gone.has(id)));
  },
};
const sdk = await import("@get-bb/plugin-sdk/app");
vi.doMock("@get-bb/plugin-sdk/app", () => ({
  ...sdk,
  experimental_useThreadRequests: () => requests,
  experimental_useSidebarThreads: () => {
    const list = useSyncExternalStore(
      (listener) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
      () => threads,
    );
    return { ...sdk.experimental_useSidebarThreads(), threads: list };
  },
}));
let toasts: { kind: string; text: string; options: ToastOptions }[] = [];
interface ToastOptions {
  id?: string;
  description?: string;
  action?: { label: string; onClick(): void };
}
const say = (kind: string) => (text: string, options: ToastOptions) =>
  toasts.push({ kind, text, options });
vi.doMock("sonner", () => ({
  toast: Object.assign(say("plain"), {
    error: say("error"),
    message: say("message"),
    dismiss: (id: string) => toasts.push({ kind: "dismiss", text: id, options: {} }),
  }),
}));
// Every draw of a row's shell reads this once.
const selectionHooks = await import("../hooks/use-thread-selection.ts");
let drawn: string[] = [];
vi.doMock("../hooks/use-thread-selection.ts", () => ({
  ...selectionHooks,
  useIsThreadSelected: (threadId: string) => {
    drawn.push(threadId);
    return selectionHooks.useIsThreadSelected(threadId);
  },
}));
const { ThreadSelection } = await import("../lib/thread-selection.ts");
// Captain's answer to which Captains are out of sight.
const captain = await import("../hooks/use-captain.ts");
let shelved: string[] = [];
vi.doMock("../hooks/use-captain.ts", () => ({
  ...captain,
  useCaptainRoster: (list: readonly PluginSidebarThread[]) => {
    const roster = captain.useCaptainRoster(list);
    return shelved.length === 0 ? roster : { ...roster, shelvedIds: new Set(shelved) };
  },
}));
const actions = await import("../lib/selection-actions.ts");
const app = await loadPluginApp(() => import("../app.tsx"));

let refreshLifecycle = async () => {};
/** `failing` answers a write with an error, `refusing` with a refusal; all are logged. */
let writes: string[] = [];
let failing = (_write: string) => false;
let refusing = (_write: string) => false;
const write =
  (name: string) =>
  async ({ threadId, snoozedUntil }: { threadId: string; snoozedUntil?: number }) => {
    const entry = `${name} ${threadId}`;
    writes.push(entry);
    // The row has left the list by the time bb answers.
    await pause();
    if (failing(entry)) throw new Error("bb is offline");
    const isRefused = refusing(entry);
    if (!isRefused && (name === "snooze" || name === "wake")) {
      lifecycleRows = lifecycleRows.filter((stored) => stored.threadId !== threadId);
      if (snoozedUntil !== undefined) {
        lifecycleRows.push({ threadId, snoozedUntil, snoozedAt: Date.now() });
      }
    }
    // As the backend does, whatever it answers; the read is taken once the write has landed.
    setTimeout(() => void refreshLifecycle(), 5);
    return isRefused
      ? { ok: false, reason: "This thread stays open", rows: lifecycleRows }
      : { ok: true, rows: lifecycleRows };
  };
let readsFail = false;
let groups: object[] = [];
let expanded: string[] = [];
let lifecycleRows: { threadId: string; snoozedUntil: number; snoozedAt: number }[] = [];

let place = 0;
/** Threads in the order they are made: the list puts the latest first. */
const thread = (id: string, overrides: Partial<PluginSidebarThread> = {}) =>
  makeSidebarThread(id, { latestAttentionAt: 10_000 - place++, ...overrides });
const childrenOf = (id: string): string[] =>
  threads.flatMap((t) => (t.parentThreadId === id ? [t.id].concat(childrenOf(t.id)) : []));

beforeEach(() => {
  place = 0;
  requested = [];
  moves = (ids) => ids;
  toasts = [];
  drawn = [];
  writes = [];
  failing = () => false;
  refusing = () => false;
  shelved = [];
  readsFail = false;
  groups = [];
  expanded = [];
  lifecycleRows = [];
});
afterEach(cleanup);

async function mount(
  list: readonly PluginSidebarThread[],
  { open = null, compact = false }: { open?: string | null; compact?: boolean } = {},
) {
  threads = list;
  const slot = renderSlot(
    app.threadLists[0]!,
    {
      activeThreadId: open,
      activeProjectId: null,
      isCompactViewport: compact,
      onNavigate() {},
      experimental_scrollElement: document.body,
    },
    {
      pluginId: "gtd-sidebar",
      settings: {},
      realtimeConnectionState: "connected",
      sidebarThreads: {
        status: "ready",
        threads: list,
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
        listLifecycle: () => ({ rows: lifecycleRows }),
        listExpandedThreads: () => ({ threadIds: expanded }),
        listAutomationThreads: () => ({ threadIds: [] }),
        listAutoSettle: () => ({ overrides: {} }),
        listBlocked: () => ({ marks: [] }),
        listGroups: () => ({ groups }),
        listProjectFolders: () => ({ folders: [] }),
        snooze: write("snooze"),
        unsnooze: write("wake"),
      },
      sdk: {
        subscribe: () => () => {},
        threads: {
          queue: EMPTY_QUEUE,
          get: async ({ threadId }: { threadId: string }) => threads.find((t) => t.id === threadId),
          list: async ({ threadIds, archived }: { threadIds?: string[]; archived?: boolean }) => {
            if (threadIds === undefined) return [];
            if (readsFail) throw new Error("offline");
            return threads.filter((t) => threadIds.includes(t.id) && t.isArchived === archived);
          },
          experimental_listCascade: async ({ threadIds }: { threadIds: string[] }) => ({
            threads: threadIds.map((id) => ({ threadId: id, cascadeThreadIds: childrenOf(id) })),
          }),
          experimental_listDescendants: async ({ threadIds }: { threadIds: string[] }) => {
            if (readsFail) throw new Error("offline");
            return {
              threads: threadIds
                .filter((id) => threads.some((t) => t.id === id))
                .map((id) => ({ threadId: id, descendantIds: childrenOf(id) })),
            };
          },
          pin: write("pin"),
          unpin: write("unpin"),
          markRead: write("read"),
          markUnread: write("unread"),
          unarchive: write("unarchive"),
        },
        hosts: { list: async () => [] },
        plugins: { list: async () => ({ plugins: [] }) },
        system: { config: async () => ({ primaryHostId: "local" }) },
      },
    } as never,
  );
  await waitFor(() => assert.ok(slot.container.querySelector("[data-gtd-row]") !== null));
  refreshLifecycle = () => slot.behavior.experimental_invalidateRpc(["lifecycle"]);
  return slot;
}

const row = (id: string) => document.querySelector<HTMLElement>(`[data-gtd-menu-row="${id}"]`)!;
const link = (id: string) => row(id).querySelector<HTMLElement>("a")!;
const SHIFT = { shiftKey: true };
const TOGGLE = { shiftKey: true, metaKey: true };
/** A whole press, as a pointer makes it. */
const press = (element: Element, keys: object = {}) => {
  fireEvent.pointerDown(element, { button: 0, ...keys });
  fireEvent.pointerUp(element, { button: 0, ...keys });
  fireEvent.click(element, keys);
};
const click = (id: string, keys: object = {}) => press(link(id), keys);
const selected = () =>
  [...document.querySelectorAll("[data-gtd-menu-row][data-gtd-selected]")].map((element) =>
    element.getAttribute("data-gtd-menu-row"),
  );
const header = (name: string) =>
  screen.getByRole("button", { name: new RegExp(`^${name} (project|group)(?! actions)`) });
const items = () =>
  within(screen.getByRole("menu"))
    .getAllByRole("menuitem")
    .map((item) => item.textContent);
const openMenu = (element: Element) => {
  fireEvent.pointerDown(element, { button: 2 });
  fireEvent.contextMenu(element);
};
/** Picks an item and lets its whole flow finish. */
const run = (name: RegExp) =>
  act(async () => {
    fireEvent.click(screen.getByRole("menuitem", { name }));
    await new Promise((resolve) => setTimeout(resolve, 60));
  });
const errors = () => toasts.filter(({ kind }) => kind === "error");
const abcde = () => ["a", "b", "c", "d", "e"].map((id) => thread(id));

describe("menu", () => {
  const crew = (id: string, parentThreadId: string) =>
    thread(id, { originPluginId: "captain", parentThreadId });

  it("settles crew on their own, and holds them back with their Captain", async () => {
    expanded = ["cap"];
    await mount([
      thread("cap", { originPluginId: "captain" }),
      crew("one", "cap"),
      crew("two", "cap"),
    ]);
    click("one", TOGGLE);
    click("two", TOGGLE);
    openMenu(link("one"));
    const settle = () => screen.getByRole("menuitem", { name: /^Settle/ });
    assert.equal(settle().getAttribute("aria-disabled"), null);
    fireEvent.keyDown(screen.getByRole("menu"), { key: "Escape" });
    click("cap", TOGGLE);
    click("one", TOGGLE);
    assert.deepEqual(selected(), ["cap", "one"]);
    openMenu(link("one"));
    assert.equal(settle().getAttribute("aria-disabled"), "true");
    assert.match(settle().textContent!, /Captain threads stay open/);
  });
});

describe("headers", () => {
  const two = () => [
    thread("a"),
    thread("b"),
    thread("x", { projectId: "two" }),
    thread("y", { projectId: "two" }),
  ];

  it("a folded project's header stands for its threads, and the menu says they are hidden", async () => {
    await mount(two());
    press(header("Two"));
    press(header("Two"), SHIFT);
    assert.deepEqual(selected(), []);
    const box = header("Two").closest(".gtd-project-group-header")!;
    assert.ok(box.hasAttribute("data-gtd-selected"));
    openMenu(header("Two"));
    const label = within(screen.getByRole("menu")).getByText("2 threads selected").parentElement!;
    assert.match(label.textContent!, /2 in a folded group/);
    await run(/^Mark unread/);
    assert.deepEqual(writes, ["unread x", "unread y"]);
  });

  it("a header outside the selection clears it and opens its own menu", async () => {
    await mount(two(), { open: "a" });
    click("b", SHIFT);
    openMenu(header("Two"));
    assert.deepEqual(selected(), []);
    assert.ok(screen.getByRole("menu", { name: "Two project actions" }));
  });
});

describe("actions", () => {
  /** Selects b, c and d, then runs one item of their menu. */
  async function act3(name: RegExp, list = abcde()) {
    await mount(list);
    click("b", TOGGLE);
    click("d", SHIFT);
    openMenu(link("c"));
    await run(name);
  }

  it("calls nothing failed, and drops nothing, when the read back fails", async () => {
    const offline = async () => {
      throw new Error("offline");
    };
    const reads = {
      list: offline,
      experimental_listCascade: offline,
      experimental_listDescendants: offline,
    };
    for (const act of [actions.settleAll, actions.deleteAll]) {
      assert.deepEqual(await act(reads, ["a", "b"], async () => {}), {
        kept: ["a", "b"],
        failed: [],
      });
    }
  });

  it("Settle stays on the open thread while bb may ask about another one", async () => {
    moves = () => [];
    const slot = await mount([...abcde(), thread("sub", { parentThreadId: "c" })], { open: "b" });
    click("c", SHIFT);
    openMenu(link("c"));
    await run(/^Settle 2 threads/);
    assert.deepEqual(requested, [["archive", ["b", "c"]]]);
    assert.deepEqual(slot.inspection.navigateCalls, []);
  });

  it("Delete asks bb once, and names what stayed", async () => {
    moves = (ids) => ids.filter((id) => id !== "c");
    await act3(/^Delete 3 threads/);
    assert.deepEqual(requested, [["delete", ["b", "c", "d"]]]);
    await waitFor(() => assert.equal(errors()[0]?.text, "Couldn’t delete “c”"));
    assert.deepEqual(selected(), ["c"]);
  });

  it("Pin pins the ones that aren't, in list order, and names a failure with bb's reason", async () => {
    failing = (entry) => entry === "pin d";
    const list = abcde();
    list[2] = thread("c", { pinnedAt: 5, pinSortKey: "a", isPinned: true });
    await mount(list);
    for (const id of ["b", "c", "d"]) click(id, TOGGLE);
    openMenu(link("c"));
    await run(/^Pin/);
    assert.deepEqual(writes, ["pin d", "pin b"]);
    assert.equal(errors()[0]!.text, "Couldn’t pin “d”");
    assert.equal(errors()[0]!.options.description, "bb is offline");
    assert.deepEqual(selected(), ["d"]);
  });

  it("Unpin shows once all are pinned", async () => {
    const list = ["a", "b", "c", "d", "e"].map((id) =>
      thread(id, { pinnedAt: 5, pinSortKey: id, isPinned: true }),
    );
    await act3(/^Unpin/, list);
    assert.deepEqual(writes, ["unpin b", "unpin c", "unpin d"]);
  });

  it("Snooze parks them under one toast, whose Undo wakes them all", async () => {
    await act3(/^Snooze/);
    await waitFor(() => assert.equal(writes.length, 3));
    assert.deepEqual(writes, ["snooze b", "snooze c", "snooze d"]);
    assert.equal(toasts.length, 1);
    assert.equal(toasts[0]!.text, "Snoozed 3 threads");
    assert.match(toasts[0]!.options.description!, /^Until tomorrow/);
    await act(async () => toasts[0]!.options.action!.onClick());
    await waitFor(() => assert.deepEqual(writes.slice(3), ["wake b", "wake c", "wake d"]));
  });

  it("Snooze corrects its count and names the thread it couldn't park", async () => {
    failing = (entry) => entry === "snooze c";
    await act3(/^Snooze/);
    await waitFor(() => assert.equal(errors().length, 1));
    assert.equal(errors()[0]!.text, "Couldn’t snooze “c”");
    assert.ok(toasts.some(({ text }) => text.startsWith("Snoozed 2 threads")));
    assert.deepEqual(selected(), ["c"]);
  });

  // The list remembers where each thread last stood, so each of these has its own.

  it("Settle sends nothing once another request has them all", async () => {
    await mount(abcde(), { open: "a" });
    click("b", TOGGLE);
    click("a", TOGGLE);
    click("c", TOGGLE);
    assert.deepEqual(selected(), ["b", "c"]);
    openMenu(link("c"));
    const item = screen.getByRole("menuitem", { name: /^Settle 2 threads/ });
    // All in one step, before the menu can draw that they are on their way.
    await act(async () => {
      for (const id of ["b", "c"]) {
        fireEvent.click(within(row(id)).getByRole("button", { name: "Settle", hidden: true }));
      }
      fireEvent.click(item);
      await pause();
    });
    assert.deepEqual(requested, []);
  });

  it("writes to at most eight threads at once", async () => {
    let running = 0;
    let most = 0;
    const ids = Array.from({ length: 40 }, (_, index) => `t${index}`);
    const { failed } = await actions.forEachThread(ids, async (id) => {
      most = Math.max(most, (running += 1));
      await pause();
      running -= 1;
      if (id === "t3" || id === "t20") throw new Error("no");
    });
    assert.equal(most, 8);
    assert.deepEqual(failed, ["t3", "t20"]);
  });

  it("Wake and Un-settle work on their shelves, and keep what failed", async () => {
    failing = (entry) => entry === "wake s1" || entry === "unarchive done1";
    const until = Date.now() + 3_600_000;
    lifecycleRows = ["s1", "s2"].map((threadId) => ({
      threadId,
      snoozedUntil: until,
      snoozedAt: Date.now(),
    }));
    await mount([
      thread("a"),
      thread("s1"),
      thread("s2"),
      makeSettledThread("done1", { archivedAt: Date.now() - 10 }),
      makeSettledThread("done2", { archivedAt: Date.now() - 20 }),
    ]);
    press(screen.getByRole("button", { name: /^Snoozed/ }));
    press(screen.getByRole("button", { name: /^Settled/ }));
    click("s1", TOGGLE);
    click("s2", TOGGLE);
    openMenu(link("s2"));
    assert.equal(items()[0], "Wake now");
    await run(/^Wake now/);
    await waitFor(() => assert.equal(errors()[0]?.text, "Couldn’t wake “s1”"));
    assert.deepEqual(writes, ["wake s1", "wake s2"]);
    assert.deepEqual(selected(), ["s1"]);
    fireEvent.pointerDown(document.body);
    click("done1", TOGGLE);
    click("done2", TOGGLE);
    openMenu(link("done2"));
    assert.equal(items()[0], "Un-settle 2 threads");
    await run(/^Un-settle 2 threads/);
    await waitFor(() => assert.equal(errors()[1]?.text, "Couldn’t restore “done1”"));
    assert.deepEqual(writes.slice(2), ["unarchive done1", "unarchive done2"]);
    assert.deepEqual(selected(), ["done1"]);
  });
});

describe("a selection changed while an action runs", () => {
  const start = (selection: InstanceType<typeof ThreadSelection>, ids: string[]) => {
    let finish!: (kept: readonly string[]) => void;
    const done = selection.run(ids, () => new Promise((resolve) => (finish = resolve)));
    return (kept: readonly string[]) => {
      finish(kept);
      return done;
    };
  };
  const plain = { shiftKey: false, metaKey: false, ctrlKey: false };
  const ab = () => {
    const selection = new ThreadSelection();
    selection.follow(["a", "b", "c", "d"], null);
    selection.click(["a"], { ...plain, ...SHIFT });
    selection.click(["b"], { ...plain, ...SHIFT });
    return selection;
  };

  it("lets a thread go when the last of two actions ends, whichever failed for it", async () => {
    for (const [read, snooze, left] of [
      [[], ["b"], ["b"]],
      [["b"], [], ["b"]],
      [[], [], []],
    ] as const) {
      const selection = ab();
      const markRead = start(selection, ["a", "b"]);
      const park = start(selection, ["a", "b"]);
      selection.follow(["c", "d"], null);
      await markRead(read);
      await park(snooze);
      selection.follow(["a", "b", "c", "d"], null);
      assert.deepEqual([...selection.ids], left);
    }
  });
});
