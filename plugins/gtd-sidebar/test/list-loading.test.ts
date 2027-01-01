// What the sidebar and its rail draw before their reads answer, and after one
// fails. The gate is hooks/use-list-gate.ts; the suites about the loaded list
// open it by hand (`withOpenGate`).
import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it, vi } from "vite-plus/test";
import type { PluginSidebarThread } from "@get-bb/plugin-sdk/app";
import { failedRead } from "@bb-plugins/testing/unanswered";
import {
  EMPTY_QUEUE,
  CAPTAIN_RUNNING_PLUGINS,
  deferred,
  installInboxDomShims,
  makeNavItem,
  makeSettledThread,
  makeSidebarProjects,
  makeSidebarThread as thread,
} from "./helpers.ts";

const { document } = installInboxDomShims();
const { act, cleanup, configure, fireEvent, screen, waitFor, within } =
  await import("@testing-library/react");
const { installTestPluginRuntime, loadPluginApp, renderSlot } =
  await import("@get-bb/plugin-sdk/testing/app");
installTestPluginRuntime();
const { disposeCaptainAvailability } = await import("../hooks/use-captain.ts");
const { READ_DEADLINE_MS } = await import("../lib/read-until-answered.ts");
const app = await loadPluginApp(() => import("../app.tsx"));
const inbox = app.threadLists[0]!;
const rail = app.experimentalSidebarNavigations.find(({ id }) => id === "linear-rail")!;

const INBOX_PROPS = {
  activeThreadId: null,
  activeProjectId: null,
  isCompactViewport: false,
  onNavigate() {},
  experimental_scrollElement: document.body,
};
const held = () => new Promise<never>(() => {});
const fails = async () => {
  throw new Error("The read failed.");
};

/** Backends that have all answered, with nothing saved. */
const ANSWERS = {
  listLifecycle: () => ({ rows: [] }),
  listExpandedThreads: () => ({ threadIds: [] }),
  listAutomationThreads: () => ({ threadIds: [] }),
  listAutoSettle: () => ({ overrides: {} }),
  listBlocked: () => ({ marks: [] }),
  listGroups: () => ({ groups: [] }),
  captains: () => ({ ids: [] }),
  hiddenCaptains: () => ({ ids: [] }),
  needsYou: () => ({}),
};

interface MountOptions {
  threads?: readonly PluginSidebarThread[];
  archived?: "loading" | "ready" | "error";
  status?: "loading" | "ready" | "error";
  /** Null while bb gives no values. */
  settings?: Record<string, string | boolean> | null;
  fetchArchive?: () => Promise<void>;
  rpc?: object;
  sdk?: Record<string, object>;
  connection?: "connected" | "reconnecting";
}

function mount({
  threads = [thread("a"), thread("b")],
  archived = "ready",
  status = "ready",
  settings = {},
  fetchArchive = async () => {},
  rpc,
  sdk,
  connection = "connected",
}: MountOptions = {}) {
  return renderSlot(inbox, INBOX_PROPS, {
    pluginId: "gtd-sidebar",
    settings: settings ?? undefined,
    realtimeConnectionState: connection,
    sidebarThreads: {
      status,
      threads,
      projects: makeSidebarProjects(),
      sections: [],
      experimental_archived: {
        status: archived,
        hasNextPage: false,
        isFetchingNextPage: false,
        isFetchNextPageError: false,
        fetchNextPage: fetchArchive,
      },
    },
    rpc: { ...ANSWERS, ...rpc },
    sdk: {
      subscribe: () => () => {},
      ...sdk,
      threads: { list: async () => [], queue: EMPTY_QUEUE, ...sdk?.["threads"] },
      hosts: { list: async () => [], ...sdk?.["hosts"] },
      plugins: { list: async () => ({ plugins: [] }), ...sdk?.["plugins"] },
      system: { config: async () => ({ primaryHostId: "local" }), ...sdk?.["system"] },
    },
  } as never);
}

/** The SDK the plugin runs on, for a hook the harness holds still. */
const sdkRuntime = () => {
  const { pluginSdkApp, react } = (globalThis as never as { __bbPluginRuntime: Runtime })
    .__bbPluginRuntime;
  return { runtime: pluginSdkApp, react };
};
interface Runtime {
  pluginSdkApp: Record<
    "useSettings" | "experimental_useSidebarThreads",
    (options?: unknown) => unknown
  >;
  react: typeof import("react");
}

const rows = (slot: { container: Element }) =>
  [...slot.container.querySelectorAll("[data-gtd-row]")].map((row) =>
    row.getAttribute("data-gtd-row"),
  );
// Node checks use `=== null`: a failed `assert.equal` on a node diffs the whole tree.
const shimmers = (root: Element) => root.querySelectorAll(".animate-pulse").length;
const loaded = (slot: { container: Element }) =>
  waitFor(() => assert.ok(rows(slot).length > 0, "no thread row was drawn"));

const advance = async (ms: number) => {
  for (let round = 0; round < 3; round++) await act(async () => vi.advanceTimersByTime(0));
  await act(async () => vi.advanceTimersByTime(ms));
};

/** The deadlines running, each cut to `ms`. A plain swap: a spy reads as fake timers. */
function watchDeadlines(ms = READ_DEADLINE_MS) {
  const { setTimeout: start, clearTimeout: clear } = globalThis;
  const running = new Set<unknown>();
  globalThis.setTimeout = ((run: () => void, delay: number) => {
    const deadline = delay === READ_DEADLINE_MS;
    const timer = start(run, deadline ? ms : delay);
    if (deadline) running.add(timer);
    return timer;
  }) as never;
  globalThis.clearTimeout = ((timer: never) => {
    running.delete(timer);
    clear(timer);
  }) as never;
  const restore = () => Object.assign(globalThis, { setTimeout: start, clearTimeout: clear });
  return { running, restore };
}

/** Opens a choice list from a row's menu. Neither name says more than its label. */
const openChoices = async (slot: ReturnType<typeof mount>, label: string) => {
  await loaded(slot);
  fireEvent.contextMenu(slot.container.querySelector('[data-gtd-row="a"] a')!, {
    clientX: 5,
    clientY: 5,
  });
  const item = await screen.findByRole("menuitem", { name: label });
  act(() => item.focus());
  fireEvent.keyDown(item, { key: "ArrowRight" });
  return screen.findByRole("menu", { name: label });
};

beforeEach(() => {
  localStorage.clear();
  configure({ reactStrictMode: false });
});
afterEach(() => {
  cleanup();
  disposeCaptainAvailability();
  vi.useRealTimers();
});

describe("this browser's copy of the last answers", () => {
  it("names no saved choice in a thread's menu", async () => {
    const group = {
      id: "g",
      name: "Old group",
      icon: "Layers",
      threadIds: ["a"],
      collapsed: false,
    };
    const first = mount({
      rpc: {
        listAutoSettle: () => ({ overrides: { a: "never" } }),
        listGroups: () => ({ groups: [{ ...group, createdAt: 1, updatedAt: 1 }] }),
      },
    });
    await loaded(first);
    await act(async () => {});
    assert.ok(localStorage.getItem("gtd-sidebar:listGroups")!.includes("Old group"));
    cleanup();
    const slot = mount({ rpc: { listAutoSettle: held, listGroups: held } });
    for (const label of ["Auto-settle", "Group"]) {
      const menu = await openChoices(slot, label);
      assert.equal(shimmers(menu), 2);
      fireEvent.keyDown(document.activeElement!, { key: "Escape" });
      await waitFor(() => assert.ok(screen.queryByRole("menu") === null));
    }
  });
});

describe("a read that never answers", () => {
  it("shimmers through a worker lookup already under way when Retry is pressed", async () => {
    vi.useFakeTimers();
    let calls = 0;
    const again = deferred<object[]>();
    const slot = mount({
      sdk: { threads: { list: () => (++calls <= 3 ? fails() : again.promise) } },
    });
    await advance(1_100);
    assert.equal(calls, 6);
    fireEvent.click(slot.getByRole("button", { name: "Retry" }));
    await advance(100);
    assert.equal(shimmers(slot.container), 1);
    // Ended by the same lookup, with no second one beside it.
    assert.equal(calls, 6);
    await act(async () => again.resolve([]));
    await advance(0);
    assert.equal(shimmers(slot.container), 0);
  });

  it("ends a menu's Retry too", async () => {
    let read: () => Promise<never> = fails;
    const slot = mount({ rpc: { listAutoSettle: () => read() } });
    const menu = await openChoices(slot, "Auto-settle");
    read = held;
    const { restore } = watchDeadlines(40);
    try {
      fireEvent.click(within(menu).getByRole("menuitem", { name: "Retry" }));
      await waitFor(() => assert.equal(shimmers(menu), 2));
      await waitFor(() => assert.ok(within(menu).getByText("Couldn’t load auto-settle.").title));
    } finally {
      restore();
    }
  });
});

describe("Captains", () => {
  const captain = (id: string) => thread(id, { originPluginId: "captain", projectId: "two" });
  const serving = { plugins: { list: async () => ({ plugins: CAPTAIN_RUNNING_PLUGINS }) } };
  const ids = ["thr_one", "thr_two"];

  it("names Captains when their counts could not be read", async () => {
    const { read, retry } = failedRead();
    const slot = mount({
      threads: [thread("a"), ...ids.map(captain)],
      sdk: serving,
      rpc: { captains: () => ({ ids }), needsYou: read },
    });
    await loaded(slot);
    assert.ok(await slot.findByText("Couldn’t load Captains."));
    await act(() => retry(slot.container));
    assert.equal(rows(slot).length, 3);
  });

  it("names Captains, and stops trying, when bb's plugin list keeps failing", async () => {
    vi.useFakeTimers();
    let tries = 0;
    let changed!: (event: object) => void;
    const slot = mount({
      threads: [thread("a"), captain("thr_one")],
      sdk: {
        subscribe: (({ event, callback }: { event: string; callback: typeof changed }) => {
          if (event === "system:changed") changed = callback;
          return () => {};
        }) as never,
        plugins: {
          list: () => {
            tries += 1;
            return fails();
          },
        },
      },
    });
    const wait = async (seconds: number) => {
      for (let elapsed = 0; elapsed < seconds; elapsed += 4) {
        await advance(Math.min(4, seconds - elapsed) * 1_000);
      }
    };
    await wait(20);
    assert.ok(slot.getByText("Couldn’t load Captains."));
    assert.deepEqual(rows(slot), ["thr_one", "a"]);
    assert.equal(shimmers(slot.container), 0);
    assert.equal(tries, 4);
    await advance(120_000);
    assert.equal(tries, 4);
    // Retry has all its tries again, and shimmers through them.
    fireEvent.click(slot.getByRole("button", { name: "Retry" }));
    await advance(2_000);
    assert.ok(shimmers(slot.container) > 0);
    assert.ok(slot.queryByText(/Couldn’t load/) === null);
    await wait(20);
    assert.equal(tries, 8);
    assert.ok(slot.getByText("Couldn’t load Captains."));
    // So does a plugin change.
    await act(async () => changed({ changes: ["plugins-changed"] }));
    assert.ok(slot.queryByText(/Couldn’t load/) === null);
    await wait(20);
    assert.equal(tries, 12);
  });
});

describe("rows that wait on their own", () => {
  const on = (id: string) => ({ id, name: id, experimental_icon: "machine:unknown" });

  const family = (hostId: string, config: () => Promise<unknown>) => {
    const host = on(hostId);
    const slot = mount({
      rpc: { listExpandedThreads: () => ({ threadIds: ["parent"] }) },
      threads: [
        captainOf("two"),
        thread("parent", { projectId: "two", host, isPinned: true }),
        thread("child", { projectId: "two", parentThreadId: "parent", host }),
        thread("c"),
        thread("d", { projectId: "three" }),
      ],
      sdk: { system: { config } },
    });
    const columns = () =>
      slot.container
        .querySelector('[data-gtd-row="parent"] [data-sidebar-rename-row]')
        ?.getAttribute("data-gtd-columns");
    return { slot, columns };
  };

  it("draws a family whose main machine can't be read, or never answers, as a local one", async () => {
    const failed = family("other", fails);
    await loaded(failed.slot);
    // No globe is drawn, so the titles make no room for one.
    await waitFor(() => assert.equal(failed.columns(), "shelf"));
    cleanup();
    vi.useFakeTimers();
    const silent = family("other", held);
    await act(async () => {});
    assert.equal(silent.columns(), undefined);
    await act(async () => vi.advanceTimersByTime(READ_DEADLINE_MS + 200));
    assert.equal(silent.columns(), "shelf");
  });

  it("lists a settled thread whose parent never could be read", async () => {
    vi.useFakeTimers();
    const slot = mount({
      threads: [
        thread("a"),
        makeSettledThread("mine"),
        makeSettledThread("crew", { parentThreadId: "gone" }),
      ],
      sdk: {
        threads: {
          list: ({ threadIds }: { threadIds?: string[] }) =>
            threadIds === undefined ? Promise.resolve([]) : fails(),
        },
      },
    });
    for (let round = 0; round < 4; round++) await act(async () => vi.advanceTimersByTime(0));
    assert.ok(slot.getByRole("button", { name: "Settled (1)" }));
    for (const delay of [1_000, 2_000, 4_000, 8_000]) {
      await act(async () => vi.advanceTimersByTime(delay));
    }
    assert.ok(slot.getByRole("button", { name: "Settled (2)" }));
  });
});

const captainOf = (projectId: string) =>
  thread("thr_captain", { originPluginId: "captain", projectId });

describe("New Captain's projects", () => {
  const render = async (reposStatus: "loading" | "ready" | "error", repos: object[] = []) => {
    const { NewCaptainDialog } = await import("../components/inbox/new-captain-dialog.tsx");
    const { createElement } = await import("react");
    const props = { request: { seq: 1, projectId: "one" }, onClose() {}, onStarted() {} };
    const slot = renderSlot({ component: NewCaptainDialog }, {
      ...props,
      repos,
      reposStatus,
    } as never);
    return {
      update: (status: string, next: object[]) =>
        slot.lifecycle.rerender(
          createElement(NewCaptainDialog, { ...props, repos: next, reposStatus: status } as never),
        ),
    };
  };

  it("read again on the next Retry after one timed out, whatever the first still answers", async () => {
    const { runtime, react } = sdkRuntime();
    const original = runtime.experimental_useSidebarThreads;
    /** Each reader that mounted, with its own answer. */
    const readers: { mounted: boolean; answer(status: string): void }[] = [];
    runtime.experimental_useSidebarThreads = () => {
      const [status, answer] = react.useState("loading");
      react.useEffect(() => {
        const reader = { mounted: true, answer };
        readers.push(reader);
        return () => void (reader.mounted = false);
      }, []);
      return { status };
    };
    vi.useFakeTimers();
    try {
      const { update } = await render("error");
      const retry = () => fireEvent.click(screen.getByRole("button", { name: "Retry" }));
      const mounted = () => readers.map((reader) => reader.mounted);
      retry();
      await advance(7);
      update("loading", []);
      await advance(READ_DEADLINE_MS + 100);
      assert.ok(screen.getByText("Couldn’t load projects."));
      assert.deepEqual(mounted(), [false]);
      retry();
      await advance(100);
      assert.deepEqual(mounted(), [false, true]);
      await act(async () => readers[0]!.answer("error"));
      await advance(100);
      assert.equal(shimmers(screen.getByRole("dialog")), 2);
      update("error", []);
      await act(async () => readers[1]!.answer("error"));
      await advance(0);
      assert.ok(screen.getByText("Couldn’t load projects."));
      assert.deepEqual(mounted(), [false, false]);
    } finally {
      runtime.experimental_useSidebarThreads = original;
    }
  });
});

describe("the rail's menu", () => {
  const items = [
    makeNavItem("__bb__/search-threads", "Search", { kind: "search-threads" }, "search"),
  ];
  const open = async (options: object) => {
    const slot = renderSlot(
      rail,
      { isCompactViewport: false, placement: "rail", experimental_Original: () => null },
      {
        sidebarNavigation: { items, activeItemId: null },
        sdk: { plugins: { list: async () => ({ plugins: [] }) }, subscribe: () => () => {} },
        ...options,
      } as never,
    );
    const more = slot.getByRole("button", { name: /^More/ });
    fireEvent.keyDown(more, { key: "Enter" });
    await screen.findByRole("menu", { name: /^More/ });
    return slot;
  };
  const sub = async (name: string) => {
    const item = screen.getByRole("menuitem", { name });
    act(() => item.focus());
    fireEvent.keyDown(item, { key: "ArrowRight" });
    return screen.findByRole("menu", { name });
  };

  it("brings Retry back when the settings never answer, and drops an old answer", async () => {
    const answers = [deferred<{ values: object }>(), deferred<{ values: object }>()];
    let asked = 0;
    await open({
      sdk: {
        plugins: {
          list: async () => ({ plugins: [] }),
          getSettings: () => answers[asked++]!.promise,
        },
        subscribe: () => () => {},
      },
    });
    vi.useFakeTimers();
    const retry = () => fireEvent.click(screen.getByRole("menuitem", { name: "Retry" }));
    retry();
    await advance(READ_DEADLINE_MS + 100);
    assert.equal(screen.getByRole("alert").textContent, "Could not load settings.");
    retry();
    await act(async () => answers[1]!.resolve({ values: { railVisibility: "" } }));
    assert.ok(screen.queryByRole("alert") === null);
    await act(async () => answers[0]!.reject(new Error("The read failed.")));
    assert.ok(screen.queryByRole("alert") === null);
    assert.equal(asked, 2);
  });

  it("shimmers in Server until bb Desktop lists the servers", async () => {
    await open({
      settings: {},
      servers: {
        status: "loading",
        servers: [],
        switchTo() {},
        addServer: null,
        accountSignIn: null,
      },
    });
    const server = await sub("Server");
    assert.equal(shimmers(server), 2);
    assert.ok(within(server).queryByText(document.defaultView!.location.hostname) === null);
  });
});
