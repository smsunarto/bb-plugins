// Selecting several threads in the list and acting on them together: bb's keys,
// the one menu, and what each action leaves selected. The list is the real one.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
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
// Each time the menu for several threads is worked out.
const selectionMenus = await import("../hooks/use-selection-menu.tsx");
let menusBuilt = 0;
vi.doMock("../hooks/use-selection-menu.tsx", () => ({
  useSelectionMenu: (options: Parameters<typeof selectionMenus.useSelectionMenu>[0]) => {
    const build = selectionMenus.useSelectionMenu(options);
    return (...args: Parameters<typeof build>) => {
      menusBuilt += 1;
      return build(...args);
    };
  },
}));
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
const menu = () => screen.queryByRole("menu");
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

describe("keys", () => {
  it("Shift-click selects the range from the open thread, then from the same place again", async () => {
    await mount(abcde(), { open: "b" });
    click("d", SHIFT);
    assert.deepEqual(selected(), ["b", "c", "d"]);
    click("a", SHIFT);
    assert.deepEqual(selected(), ["a", "b"]);
  });

  it("Shift-click selects the range from the thread added last", async () => {
    await mount(abcde());
    click("e", TOGGLE);
    click("b", TOGGLE);
    click("c", SHIFT);
    assert.deepEqual(selected(), ["b", "c"]);
  });

  it("Shift-click alone selects its own row when nothing is open", async () => {
    await mount(abcde());
    click("c", SHIFT);
    assert.deepEqual(selected(), ["c"]);
  });

  for (const key of ["metaKey", "ctrlKey"]) {
    it(`${key} with Shift adds the thread to the open one, and takes it off again`, async () => {
      const slot = await mount(abcde(), { open: "a" });
      click("c", { shiftKey: true, [key]: true });
      assert.deepEqual(selected(), ["a", "c"]);
      click("e", { shiftKey: true, [key]: true });
      click("c", { shiftKey: true, [key]: true });
      assert.deepEqual(selected(), ["a", "e"]);
      assert.deepEqual(slot.inspection.navigateCalls, []);
    });
  }

  it("Escape clears, unless a menu or dialog took it", async () => {
    await mount(abcde(), { open: "a" });
    click("c", SHIFT);
    const claim = (event: Event) => event.preventDefault();
    document.addEventListener("keydown", claim);
    fireEvent.keyDown(document.body, { key: "Escape" });
    document.removeEventListener("keydown", claim);
    assert.equal(selected().length, 3);
    fireEvent.keyDown(document.body, { key: "Escape" });
    assert.deepEqual(selected(), []);
    // The next range starts over from the open thread.
    click("b", SHIFT);
    assert.deepEqual(selected(), ["a", "b"]);
  });

  it("a press anywhere else clears", async () => {
    await mount(abcde(), { open: "a" });
    click("c", SHIFT);
    fireEvent.pointerDown(document.body);
    assert.deepEqual(selected(), []);
  });

  it("a plain click clears and opens; Cmd/Ctrl-click opens a split", async () => {
    const slot = await mount(abcde(), { open: "a" });
    click("c", SHIFT);
    click("d");
    assert.deepEqual(selected(), []);
    click("e", { metaKey: true });
    click("b", { ctrlKey: true });
    assert.deepEqual(selected(), []);
    assert.deepEqual(
      slot.inspection.navigateCalls.map((call) => JSON.stringify(call)),
      [["d"], ["e", { split: true }], ["b", { split: true }]].map(([id, options]) =>
        JSON.stringify(
          options === undefined
            ? { method: "toThread", threadId: id }
            : { method: "toThread", threadId: id, options },
        ),
      ),
    );
  });

  it("says a row is selected to a screen reader, and how many are", async () => {
    await mount(abcde(), { open: "a" });
    click("b", SHIFT);
    const described = link("b")
      .getAttribute("aria-describedby")!
      .split(" ")
      .map((id) => document.getElementById(id)?.textContent);
    assert.equal(described[0], "Selected");
    assert.ok(screen.getByText("2 threads selected"));
  });

  it("lifts the text of selected rows and headers off the tint", async () => {
    await mount([
      thread("a", { displayTitle: "[Billing] Retry" }),
      thread("x", { projectId: "two" }),
      makeSettledThread("done"),
    ]);
    press(screen.getByRole("button", { name: /^Settled/ }));
    // app.css holds the rule: its selectors, as they match while selected.
    const css = readFileSync(new URL("../app.css", import.meta.url), "utf8");
    const selectors = [...css.matchAll(/([^{}]*)\{([^{}]*)\}/g)]
      .filter(([, , rule]) => rule!.includes("color: var(--sidebar-accent-foreground)"))
      .map(([, selector]) => selector!.replace(/\/\*[^]*?\*\//g, ""))
      .filter((selector) => selector.includes("[data-gtd-selected]"));
    const isLifted = (element: Element) => selectors.some((selector) => element.matches(selector));
    const texts = () => [
      row("a").querySelector(".gtd-thread-title")!,
      row("a").querySelector('[data-slot="scope-chip"]')!,
      row("a").querySelector(".tabular-nums")!,
      row("done").querySelector(".gtd-slim-status-slot")!,
      header("One").querySelector(".gtd-project-group-name")!,
    ];
    assert.deepEqual(texts().map(isLifted), [false, false, false, false, false]);
    click("a", TOGGLE);
    click("done", TOGGLE);
    assert.deepEqual(texts().map(isLifted), [true, true, true, true, true]);
  });

  it("does nothing on a phone", async () => {
    const slot = await mount(abcde(), { open: "a", compact: true });
    click("c", SHIFT);
    assert.deepEqual(selected(), []);
    assert.equal(slot.inspection.navigateCalls.length, 1);
    assert.equal(row("c").classList.contains("select-none"), false);
  });

  it("drops a thread that leaves the list", async () => {
    const list = abcde();
    await mount(list, { open: "a" });
    click("c", SHIFT);
    act(() => setThreads(list.filter(({ id }) => id !== "b")));
    assert.deepEqual(selected(), ["a", "c"]);
  });
});

describe("menu", () => {
  it("opens for all of them on a selected row, by right-click and from the keyboard", async () => {
    await mount(abcde(), { open: "a" });
    click("c", SHIFT);
    openMenu(link("b"));
    assert.ok(screen.getByRole("menu", { name: "Actions for 3 threads selected" }));
    assert.deepEqual(items(), [
      "Settle 3 threadsArchives them",
      "Snooze until tomorrow",
      "Pin",
      "Mark unread",
      "Delete 3 threadsAnd any hidden subthreads",
      "Clear selection",
    ]);
    fireEvent.keyDown(screen.getByRole("menu"), { key: "Escape" });
    assert.ok(menu() === null);
    // As in bb's own list, that Escape clears too.
    assert.deepEqual(selected(), []);
    click("c", SHIFT);
    fireEvent.keyDown(link("c"), { key: "F10", shiftKey: true });
    assert.ok(screen.getByRole("menu", { name: "Actions for 3 threads selected" }));
  });

  it("is worked out only while it is open", async () => {
    const list = abcde();
    await mount(list, { open: "a" });
    click("c", SHIFT);
    openMenu(link("b"));
    failing = () => true;
    await run(/^Mark unread/);
    assert.ok(menu() === null);
    assert.deepEqual(selected(), ["a", "b", "c"]);
    menusBuilt = 0;
    act(() => setThreads([...list]));
    act(() => setThreads(list.slice(0, 4)));
    assert.equal(menusBuilt, 0);
  });

  it("outside the selection clears it and opens that thread's own menu", async () => {
    await mount(abcde(), { open: "a" });
    click("c", SHIFT);
    openMenu(link("e"));
    assert.deepEqual(selected(), []);
    assert.ok(screen.getByRole("menu", { name: "Thread actions" }));
  });

  it("is the thread's own with one selected", async () => {
    await mount(abcde());
    click("c", SHIFT);
    openMenu(link("c"));
    assert.ok(screen.getByRole("menu", { name: "Thread actions" }));
  });

  it("keeps a Captain's limits: Settle and Snooze wait with the reason", async () => {
    await mount([thread("cap", { originPluginId: "captain" }), thread("a")]);
    click("cap", TOGGLE);
    click("a", TOGGLE);
    openMenu(link("a"));
    for (const name of [/^Settle 2 threads/, /^Snooze/]) {
      const item = screen.getByRole("menuitem", { name });
      assert.equal(item.getAttribute("aria-disabled"), "true");
      assert.match(item.textContent!, /Captain threads stay open/);
    }
    assert.ok(screen.getByRole("menuitem", { name: "Pin" }));
  });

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

  it("follows the selection, and closes when the threads move to a folded shelf", async () => {
    const list = abcde();
    await mount(list);
    click("b", TOGGLE);
    click("d", SHIFT);
    openMenu(link("c"));
    const archive = (...ids: string[]) =>
      act(async () =>
        setThreads(
          threads.map((entry) =>
            ids.includes(entry.id)
              ? Object.assign({}, entry, { isArchived: true, archivedAt: Date.now() })
              : entry,
          ),
        ),
      );
    await archive("b");
    assert.ok(screen.getByRole("menu", { name: "Actions for 2 threads selected" }));
    await archive("c", "d");
    assert.ok(menu() === null);
    assert.ok(screen.queryByText(/selected$/) === null);
  });

  it("offers a move only when every selected thread has it", async () => {
    await mount([
      thread("a"),
      thread("asks", { hasPendingInteraction: true }),
      makeSettledThread("done"),
    ]);
    click("a", TOGGLE);
    click("asks", TOGGLE);
    openMenu(link("a"));
    assert.equal(
      items().some((item) => item!.startsWith("Snooze")),
      false,
    );
    assert.ok(screen.getByRole("menuitem", { name: /^Settle 2 threads/ }));
    fireEvent.keyDown(screen.getByRole("menu"), { key: "Escape" });
    press(screen.getByRole("button", { name: /^Settled/ }));
    click("a", TOGGLE);
    click("done", TOGGLE);
    openMenu(link("a"));
    assert.deepEqual(items(), [
      "Pin",
      "Mark unread",
      "Delete 2 threadsAnd any hidden subthreads",
      "Clear selection",
    ]);
  });

  it("says when an action takes along subthreads that aren't selected", async () => {
    await mount([
      thread("p"),
      thread("c1", { parentThreadId: "p" }),
      thread("c2", { parentThreadId: "p" }),
      thread("z"),
    ]);
    click("p", TOGGLE);
    click("z", TOGGLE);
    openMenu(link("p"));
    assert.deepEqual(items().slice(0, 2), [
      "Settle 2 threadsArchives them and at least 2 subthreads",
      "Snooze until tomorrowAnd at least 2 subthreads",
    ]);
    assert.ok(items().includes("Delete 2 threadsAnd at least 2 subthreads"));
  });
});

describe("headers", () => {
  const two = () => [
    thread("a"),
    thread("b"),
    thread("x", { projectId: "two" }),
    thread("y", { projectId: "two" }),
  ];

  it("a project's header selects its threads with the same keys, and folds on a plain click", async () => {
    await mount(two(), { open: "b" });
    press(header("Two"), TOGGLE);
    assert.deepEqual(selected(), ["b", "x", "y"]);
    press(header("Two"), TOGGLE);
    assert.deepEqual(selected(), ["b"]);
    press(header("Two"), SHIFT);
    // The range starts at the header it was last used on.
    assert.deepEqual(selected(), ["x", "y"]);
    assert.equal(header("Two").getAttribute("aria-expanded"), "true");
    press(header("Two"));
    assert.deepEqual(selected(), []);
    assert.equal(header("Two").getAttribute("aria-expanded"), "false");
  });

  it("Shift-click takes the range from the open thread through the project", async () => {
    await mount(two(), { open: "b" });
    press(header("Two"), SHIFT);
    assert.deepEqual(selected(), ["b", "x", "y"]);
  });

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

  const captains = () => [
    thread("a"),
    thread("b"),
    ...["cap", "away", "far"].map((id) =>
      thread(id, { originPluginId: "captain", projectId: "two" }),
    ),
  ];
  const shelvedHeader = () => screen.getByRole("button", { name: "Shelved, 2 Captains" });

  it("Captains folded under Shelved join no range", async () => {
    shelved = ["away", "far"];
    await mount(captains());
    click("cap", SHIFT);
    click("b", SHIFT);
    assert.deepEqual(selected(), ["cap", "a", "b"]);
    openMenu(link("a"));
    assert.ok(screen.getByRole("menu", { name: "Actions for 3 threads selected" }));
    await run(/^Mark unread/);
    assert.deepEqual([...writes].sort(), ["unread a", "unread b", "unread cap"]);
  });

  it("a click on Shelved clears, with or without Shift", async () => {
    shelved = ["away", "far"];
    await mount(captains());
    for (const keys of [{}, SHIFT]) {
      click("a", TOGGLE);
      assert.deepEqual(selected(), ["a"]);
      press(shelvedHeader(), keys);
      assert.deepEqual(selected(), []);
    }
  });

  it("the + and ⋯ of a header clear, and a Shift-click marks no text", async () => {
    groups = [
      {
        id: "g",
        name: "Auth",
        icon: "Folder",
        collapsed: false,
        createdAt: 1,
        updatedAt: 1,
        threadIds: ["b"],
      },
    ];
    await mount(two());
    for (const name of ["Auth", "Two"]) {
      const box = header(name).closest(".gtd-project-group-header")!;
      assert.ok(box.classList.contains("select-none"), name);
    }
    press(header("Two"), TOGGLE);
    press(screen.getByRole("button", { name: "New thread in Two" }));
    assert.deepEqual(selected(), []);
    press(header("Two"), TOGGLE);
    fireEvent.keyDown(screen.getByRole("button", { name: "Auth group actions" }), {
      key: "Enter",
    });
    assert.deepEqual(selected(), []);
  });

  it("a header outside the selection clears it and opens its own menu", async () => {
    await mount(two(), { open: "a" });
    click("b", SHIFT);
    openMenu(header("Two"));
    assert.deepEqual(selected(), []);
    assert.ok(screen.getByRole("menu", { name: "Two project actions" }));
  });

  it("a user's own group selects its threads across projects", async () => {
    groups = [
      {
        id: "g",
        name: "Auth",
        icon: "Folder",
        collapsed: false,
        createdAt: 1,
        updatedAt: 1,
        threadIds: ["a", "y"],
      },
    ];
    await mount(two());
    press(header("Auth"), SHIFT);
    assert.deepEqual(selected(), ["a", "y"]);
    openMenu(header("Auth"));
    assert.ok(screen.getByRole("menu", { name: "Actions for 2 threads selected" }));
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

  it("Settle asks bb once for all of them, and ends the selection", async () => {
    await act3(/^Settle 3 threads/);
    assert.deepEqual(requested, [["archive", ["b", "c", "d"]]]);
    assert.deepEqual(selected(), []);
    assert.deepEqual(toasts, []);
  });

  it("Settle names the threads that failed and leaves them selected", async () => {
    moves = (ids) => ids.filter((id) => id === "b");
    await act3(/^Settle/);
    await waitFor(() => assert.equal(errors().length, 1));
    assert.equal(errors()[0]!.text, "Couldn’t settle 2 threads");
    assert.equal(errors()[0]!.options.description, "“c”, “d”");
    assert.deepEqual(selected(), ["c", "d"]);
  });

  it("Settle names them all when none moved and bb had nothing to ask", async () => {
    moves = () => [];
    await act3(/^Settle/);
    await waitFor(() => assert.equal(errors().length, 1));
    assert.equal(errors()[0]!.options.description, "“b”, “c”, “d”");
    assert.deepEqual(selected(), ["b", "c", "d"]);
  });

  it("a Settle cancelled in bb's dialog is no failure, and keeps the selection", async () => {
    moves = () => [];
    await act3(/^Settle/, [...abcde(), thread("sub", { parentThreadId: "c" })]);
    await act(async () => {});
    assert.deepEqual(toasts, []);
    assert.deepEqual(selected(), ["b", "c", "d"]);
  });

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

  it("Settle moves on from the open thread, past the whole selection", async () => {
    const slot = await mount(abcde(), { open: "b" });
    click("c", SHIFT);
    openMenu(link("c"));
    await run(/^Settle 2 threads/);
    assert.deepEqual(
      slot.inspection.navigateCalls.map((call) => (call as { threadId?: string }).threadId),
      ["d"],
    );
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

  it("Mark read shows while any is unread", async () => {
    const list = ["a", "b", "c", "d", "e"].map((id) => thread(id, { isUnread: id === "c" }));
    await act3(/^Mark read/, list);
    assert.deepEqual(writes, ["read b", "read c", "read d"]);
    assert.deepEqual(selected(), []);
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
  let batch = 0;
  for (const [what, hits] of [
    ["the last thread", [2]],
    ["all of them", [0, 1, 2]],
  ] as const) {
    for (const how of ["fails", "is refused"]) {
      it(`Snooze keeps ${what} selected when it ${how}`, async () => {
        const ids = ["x", "y", "z"].map((id) => `${id}${batch}`);
        batch += 1;
        const hit = hits.map((index) => ids[index]!);
        const isHit = (entry: string) => hit.some((id) => entry === `snooze ${id}`);
        if (how === "fails") failing = isHit;
        else refusing = isHit;
        await mount([...ids.map((id) => thread(id)), thread("other")]);
        click(ids[0]!, TOGGLE);
        click(ids[2]!, SHIFT);
        openMenu(link(ids[1]!));
        await run(/^Snooze/);
        await waitFor(() => assert.equal(errors().length, 1));
        await waitFor(() => assert.deepEqual([...selected()].sort(), hit));
      });
    }
  }

  for (const how of ["fails", "is refused"]) {
    it(`Wake keeps every thread selected when it ${how}`, async () => {
      if (how === "fails") failing = () => true;
      else refusing = () => true;
      const until = Date.now() + 3_600_000;
      const ids = ["v", "w"].map((id) => `${id}${batch}`);
      batch += 1;
      lifecycleRows = ids.map((threadId) => ({
        threadId,
        snoozedUntil: until,
        snoozedAt: Date.now(),
      }));
      await mount([thread("other"), ...ids.map((id) => thread(id))]);
      press(screen.getByRole("button", { name: /^Snoozed/ }));
      for (const id of ids) click(id, TOGGLE);
      openMenu(link(ids[1]!));
      await run(/^Wake now/);
      await waitFor(() => assert.equal(errors()[0]?.text, "Couldn’t wake 2 threads"));
      await waitFor(() => assert.deepEqual([...selected()].sort(), ids));
    });
  }

  it("Un-settle keeps every thread selected when all fail", async () => {
    failing = () => true;
    await mount([
      thread("a"),
      makeSettledThread("done1", { archivedAt: Date.now() - 10 }),
      makeSettledThread("done2", { archivedAt: Date.now() - 20 }),
    ]);
    press(screen.getByRole("button", { name: /^Settled/ }));
    click("done1", TOGGLE);
    click("done2", TOGGLE);
    openMenu(link("done2"));
    await run(/^Un-settle 2 threads/);
    await waitFor(() => assert.equal(errors().length, 2));
    await waitFor(() => assert.deepEqual(selected(), ["done1", "done2"]));
  });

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

  it("Snooze covers a selected child with its parent", async () => {
    expanded = ["p"];
    await mount([thread("p"), thread("kid", { parentThreadId: "p" }), thread("z")]);
    click("p", TOGGLE);
    click("z", SHIFT);
    assert.deepEqual(selected(), ["p", "kid", "z"]);
    openMenu(link("z"));
    await run(/^Snooze/);
    await waitFor(() => assert.deepEqual(writes, ["snooze p", "snooze z"]));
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

  it("stays as the user left it", async () => {
    const selection = ab();
    const finish = start(selection, ["a", "b"]);
    selection.clear();
    selection.click(["b"], { ...plain, ...TOGGLE });
    selection.click(["c"], { ...plain, ...TOGGLE });
    await finish([]);
    assert.deepEqual([...selection.ids], ["b", "c"]);
  });

  it("still loses a thread that left the list", async () => {
    const selection = ab();
    const finish = start(selection, ["a", "b"]);
    selection.click(["c"], { ...plain, ...TOGGLE });
    selection.follow(["b", "c", "d"], null);
    assert.deepEqual([...selection.ids], ["b", "c"]);
    await finish([]);
    assert.deepEqual([...selection.ids], ["b", "c"]);
  });

  it("selects what failed again once its row is back, however late", async () => {
    const selection = ab();
    const first = start(selection, ["a", "b"]);
    const second = start(selection, ["a"]);
    selection.follow(["c", "d"], null);
    assert.deepEqual([...selection.ids], []);
    await first(["a", "b"]);
    await second([]);
    selection.follow(["c", "d", "e"], null);
    assert.deepEqual([...selection.ids], []);
    selection.follow(["a", "b", "c", "d"], null);
    assert.deepEqual([...selection.ids], ["a", "b"]);
  });

  it("treats what failed as an ordinary pick once its row is on the list", async () => {
    const selection = ab();
    // Settle, cancelled in bb's dialog: the rows never left.
    await start(selection, ["a", "b"])(["a", "b"]);
    assert.deepEqual([...selection.ids], ["a", "b"]);
    selection.follow(["b", "c", "d"], null);
    selection.follow(["a", "b", "c", "d"], null);
    assert.deepEqual([...selection.ids], ["b"]);
    // Failed while its row was away: back once, then ordinary too.
    const finish = start(selection, ["b"]);
    selection.follow(["a", "c", "d"], null);
    await finish(["b"]);
    selection.follow(["a", "b", "c", "d"], null);
    assert.deepEqual([...selection.ids], ["b"]);
    selection.follow(["a", "c", "d"], null);
    selection.follow(["a", "b", "c", "d"], null);
    assert.deepEqual([...selection.ids], []);
  });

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

  it("lets go of its threads when an action throws", async () => {
    const selection = ab();
    await assert.rejects(selection.run(["a", "b"], () => Promise.reject(new Error("no"))));
    assert.deepEqual([...selection.ids], ["a", "b"]);
    selection.follow(["b", "c", "d"], null);
    selection.follow(["a", "b", "c", "d"], null);
    assert.deepEqual([...selection.ids], ["b"]);
  });

  it("forgets what failed once the user selects something else", async () => {
    const selection = ab();
    const finish = start(selection, ["a", "b"]);
    selection.follow(["c", "d"], null);
    await finish(["a", "b"]);
    selection.click(["c"], { ...plain, ...TOGGLE });
    selection.follow(["a", "b", "c", "d"], null);
    assert.deepEqual([...selection.ids], ["c"]);
  });
});

describe("where a range starts", () => {
  const plain = { shiftKey: false, metaKey: false, ctrlKey: false };
  const shift = { ...plain, ...SHIFT };
  const order = ["a", "b", "c", "d", "e"];

  it("is the open thread after a move by shortcut, not the row clicked before it", () => {
    const selection = new ThreadSelection();
    selection.follow(order, null);
    selection.click(["a"], plain);
    selection.follow(order, "d");
    selection.click(["e"], shift);
    assert.deepEqual([...selection.ids], ["d", "e"]);
  });

  it("is the open thread once the selection has emptied", () => {
    const selection = new ThreadSelection();
    selection.follow(order, "d");
    selection.click(["a"], { ...plain, ...TOGGLE });
    selection.click(["a", "d"], { ...plain, ...TOGGLE });
    selection.click(["e"], shift);
    assert.deepEqual([...selection.ids], ["d", "e"]);
  });

  it("is the open thread when the last clicked row has left the list", () => {
    const selection = new ThreadSelection();
    selection.follow(order, null);
    selection.click(["a"], plain);
    selection.follow(["b", "c", "d", "e"], "b");
    selection.click(["c"], shift);
    assert.deepEqual([...selection.ids], ["b", "c"]);
  });
});

describe("490 threads", () => {
  it("draws only the rows that join or leave", async () => {
    const list = Array.from({ length: 490 }, (_, index) => thread(`t${index}`));
    await mount(list, { open: "t0" });
    assert.equal(document.querySelectorAll("[data-gtd-menu-row]").length, 490);
    const drawnBy = (step: () => void) => {
      drawn = [];
      step();
      return [...drawn].sort();
    };
    const few = drawnBy(() => click("t3", SHIFT));
    assert.deepEqual(few, ["t0", "t1", "t2", "t3"]);
    assert.deepEqual(
      drawnBy(() => click("t5", SHIFT)),
      ["t4", "t5"],
    );
    assert.deepEqual(
      drawnBy(() => click("t2", TOGGLE)),
      ["t2"],
    );
    assert.deepEqual(
      drawnBy(() => openMenu(link("t4"))),
      [],
    );
    fireEvent.keyDown(screen.getByRole("menu"), { key: "Escape" });
    click("t400", TOGGLE);
    assert.deepEqual(
      drawnBy(() => fireEvent.keyDown(document.body, { key: "Escape" })),
      ["t0", "t400"],
    );
  });
});
