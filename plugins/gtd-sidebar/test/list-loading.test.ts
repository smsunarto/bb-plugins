// What the sidebar and its rail draw before their reads answer, and after one
// fails. The gate is hooks/use-list-gate.ts; the suites about the loaded list
// open it by hand (`withOpenGate`).
import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it, vi } from "vite-plus/test";
import type { PluginSidebarThread } from "@get-bb/plugin-sdk/app";
import { failedRead, mountUnanswered } from "@bb-plugins/testing/unanswered";
import {
  EMPTY_QUEUE,
  CAPTAIN_RUNNING_PLUGINS,
  deferred,
  installInboxDomShims,
  makeNavItem,
  makeSettledThread,
  makeSidebarProjects,
  makeSidebarThread as thread,
  setWindowMatchMedia,
  withElementAnimate,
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
const list = app.experimentalSidebarNavigations.find(({ id }) => id === "capy-list")!;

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
const placeholder = () => screen.queryByRole("status", { name: "Loading threads" });
// Node checks use `=== null`: a failed `assert.equal` on a node diffs the whole tree.
const shimmers = (root: Element) => root.querySelectorAll(".animate-pulse").length;
const pause = (ms: number) => act(() => new Promise<void>((resolve) => setTimeout(resolve, ms)));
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

describe("before anything answers", () => {
  it("the list claims nothing", async () => {
    const slot = await mountUnanswered(renderSlot, inbox, INBOX_PROPS);
    assert.ok(shimmers(slot.container) > 0);
  });

  it("the rail claims nothing", async () => {
    const slot = await mountUnanswered(
      renderSlot,
      rail,
      { isCompactViewport: false, placement: "rail", experimental_Original: () => null },
      {
        sidebarNavigation: {
          activeItemId: null,
          items: [
            makeNavItem("__bb__/search-threads", "Search", { kind: "search-threads" }, "search"),
          ],
        },
      },
    );
    // Two pinned places, and no button that settings might have unpinned.
    assert.equal(shimmers(slot.container), 2);
    assert.ok(slot.queryByRole("button", { name: "Search" }) === null);
  });
});

describe("a read that decides where a thread goes", () => {
  const holds: [string, MountOptions][] = [
    ["snoozes", { rpc: { listLifecycle: held } }],
    ["the Automation shelf", { rpc: { listAutomationThreads: held } }],
    ["blocked threads", { rpc: { listBlocked: held } }],
    ["groups", { rpc: { listGroups: held } }],
    ["open families", { rpc: { listExpandedThreads: held } }],
    ["hidden workers", { sdk: { threads: { list: held } } }],
    ["the messages in line", { sdk: { threads: { queue: { list: held } } } }],
    ["the archive", { archived: "loading" }],
  ];
  // Past 250 ms, when the list used to draw whatever it had.
  it.each(holds)("holds the list for %s", async (_name, options) => {
    const slot = mount(options);
    await pause(300);
    assert.deepEqual(rows(slot), []);
    assert.ok(placeholder());
  });

  it("holds the list for settings", async () => {
    const slot = mount({ settings: null, sdk: { plugins: { getSettings: held } } });
    await loaded(slot);
    // bb gave no values: the list draws and says so. Retry holds nothing back.
    assert.ok(slot.getByText("Couldn’t load settings."));
    cleanup();
    const away = mount({ settings: null, connection: "reconnecting" });
    await pause(300);
    assert.deepEqual(rows(away), []);
  });

  it("draws an open family open at once", async () => {
    const slot = mount({
      threads: [thread("parent"), thread("child", { parentThreadId: "parent" })],
      rpc: { listExpandedThreads: () => ({ threadIds: ["parent"] }) },
    });
    await loaded(slot);
    assert.deepEqual(rows(slot), ["parent", "child"]);
  });

  it("keeps threads out of Next Action until their hidden worker is known", async () => {
    const workers = deferred<object[]>();
    const slot = mount({
      threads: [thread("a")],
      sdk: {
        threads: {
          list: ({ originPluginId }: { originPluginId?: string }) =>
            originPluginId === "review" ? workers.promise : Promise.resolve([]),
        },
      },
    });
    await pause(300);
    assert.ok(slot.queryByRole("heading", { name: "Next Action" }) === null);
    await act(async () =>
      workers.resolve([{ id: "w", parentThreadId: "a", visibility: "hidden", status: "active" }]),
    );
    await loaded(slot);
    assert.ok(slot.getByRole("region", { name: "Waiting" }));
    assert.ok(slot.queryByRole("region", { name: "Next Action" }) === null);
  });

  it("keeps a blocked thread out of Next Action until its mark is known", async () => {
    const marks = deferred<{ marks: object[] }>();
    const slot = mount({ rpc: { listBlocked: () => marks.promise } });
    await pause(300);
    assert.deepEqual(rows(slot), []);
    await act(async () =>
      marks.resolve({ marks: [{ threadId: "a", reason: "A review", markedAt: 200 }] }),
    );
    await loaded(slot);
    const blocked = slot.getByRole("region", { name: "Blocked" });
    assert.deepEqual(rows({ container: blocked }), ["a"]);
    assert.deepEqual(rows(slot), ["a", "b"]);
  });
});

describe("this browser's copy of the last answers", () => {
  const PARENT = [thread("parent"), thread("child", { parentThreadId: "parent" }), thread("a")];
  const saved = {
    listLifecycle: () => ({
      rows: [{ threadId: "a", snoozedAt: Date.now(), snoozedUntil: Date.now() + 3_600_000 }],
    }),
    listExpandedThreads: () => ({ threadIds: ["parent"] }),
  };
  const everything = {
    rpc: Object.fromEntries(Object.keys(ANSWERS).map((method) => [method, held])),
    sdk: { threads: { list: held }, plugins: { list: held } },
  };

  async function visitOnce() {
    const first = mount({ threads: PARENT, rpc: saved });
    await loaded(first);
    await act(async () => {});
    const drawn = first.container.querySelector("[data-gtd-thread-content]")!.textContent;
    cleanup();
    disposeCaptainAvailability();
    return drawn;
  }

  it("draws the list as it was while every read runs, and moves nothing when they agree", async () => {
    const drawn = await visitOnce();
    let release!: () => void;
    const go = new Promise<void>((resolve) => (release = resolve));
    const after = (answer: () => unknown) => () => go.then(answer);
    const slot = mount({
      threads: PARENT,
      rpc: Object.fromEntries(
        Object.entries({ ...ANSWERS, ...saved }).map(([method, answer]) => [method, after(answer)]),
      ),
      sdk: {
        threads: { list: after(() => []), queue: { list: after(() => []) } },
        plugins: { list: after(() => ({ plugins: [] })) },
      },
    });
    assert.deepEqual(rows(slot), ["parent", "child"]);
    const content = () => slot.container.querySelector("[data-gtd-thread-content]")!.textContent;
    assert.equal(content(), drawn);
    assert.ok(slot.queryByText(/Couldn’t load/) === null);
    assert.equal(window.__bbGtdSidebarNextAction?.(), undefined);
    const parent = slot.container.querySelector('[data-gtd-row="parent"]');
    await act(async () => release());
    // Every answer is in: the list may be acted on, and it is the same list.
    await waitFor(() => assert.equal(window.__bbGtdSidebarNextAction?.(), "parent"));
    assert.deepEqual(rows(slot), ["parent", "child"]);
    assert.equal(content(), drawn);
    assert.ok(slot.container.querySelector('[data-gtd-row="parent"]') === parent);
  });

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

  it("is not acted on", async () => {
    await visitOnce();
    const slot = mount({ threads: PARENT, ...everything });
    assert.equal(rows(slot).length, 2);
    assert.equal(window.__bbGtdSidebarNextAction?.(), undefined);
  });

  it("stays on screen, named with Retry, when the read behind it fails", async () => {
    await visitOnce();
    const slot = mount({ threads: PARENT, rpc: { ...saved, listLifecycle: fails } });
    assert.ok(await slot.findByText("Couldn’t load snoozes."));
    assert.deepEqual(rows(slot), ["parent", "child"]);
    assert.ok(slot.getByRole("button", { name: "Snoozed (1)" }));
  });

  it("is ignored when it can't be read", async () => {
    localStorage.setItem("gtd-sidebar:listLifecycle", '{"rows":[{"threadId":7}]}');
    const slot = mount({ rpc: { listLifecycle: held } });
    await pause(300);
    assert.deepEqual(rows(slot), []);
  });
});

describe("a read that failed", () => {
  const names: [string, (read: () => Promise<never>) => MountOptions][] = [
    ["snoozes", (read) => ({ rpc: { listLifecycle: read } })],
    ["the Automation shelf", (read) => ({ rpc: { listAutomationThreads: read } })],
    ["blocked threads", (read) => ({ rpc: { listBlocked: read } })],
    ["groups", (read) => ({ rpc: { listGroups: read } })],
    ["open threads", (read) => ({ rpc: { listExpandedThreads: read } })],
    ["waiting threads", (read) => ({ sdk: { threads: { list: read } } })],
    ["settings", (read) => ({ settings: null, sdk: { plugins: { getSettings: read } } })],
  ];
  it.each(names)("lets the list draw, and names %s with Retry", async (name, options) => {
    const { read, retry } = failedRead();
    const slot = mount(options(read));
    await loaded(slot);
    assert.ok(slot.getByText(`Couldn’t load ${name}.`));
    await act(() => retry(slot.container));
    // The rows stay while the line shimmers.
    assert.deepEqual(rows(slot).sort(), ["a", "b"]);
    assert.equal(shimmers(slot.container), 1);
  });

  it("still holds the list while another read is out", async () => {
    const slot = mount({ rpc: { listLifecycle: fails, listGroups: held } });
    await pause(300);
    assert.ok(placeholder());
    assert.deepEqual(rows(slot), []);
  });

  it("names the archive, and does not call the list empty", async () => {
    const page = deferred<void>();
    let asked = 0;
    const slot = mount({
      threads: [],
      archived: "error",
      fetchArchive: () => {
        asked += 1;
        return page.promise;
      },
    });
    fireEvent.click(await slot.findByRole("button", { name: "Retry" }));
    assert.equal(asked, 1);
    assert.equal(shimmers(slot.container), 1);
    assert.ok(slot.queryByText(/Couldn’t load/) === null);
    await act(async () => page.resolve());
    assert.ok(slot.getByText("Couldn’t load settled threads."));
    assert.ok(slot.queryByText("No threads yet") === null);
  });

  it("takes the line down once Retry answers", async () => {
    let broken = true;
    const slot = mount({
      rpc: {
        listLifecycle: () => {
          if (broken) throw new Error("The read failed.");
          return { rows: [] };
        },
      },
    });
    const retry = await slot.findByRole("button", { name: "Retry" });
    const drawn = slot.container.querySelector('[data-gtd-row="a"]');
    broken = false;
    fireEvent.click(retry);
    await waitFor(() => assert.ok(slot.queryByText(/Couldn’t load/) === null));
    // The same rows, not new ones, so scroll and focus stay.
    assert.ok(slot.container.querySelector('[data-gtd-row="a"]') === drawn);
    assert.equal(shimmers(slot.container), 0);
  });
});

it("puts shelves in place on the first draw, and slides in one that joins later", async () => {
  let broken = true;
  const slides: Element[] = [];
  const animate = function (this: Element, frames: object[]) {
    if (JSON.stringify(frames).includes("height")) slides.push(this);
    return { finished: Promise.resolve(), cancel() {} };
  };
  const worker = { id: "w", parentThreadId: "a", visibility: "hidden", status: "active" };
  const restoreMedia = setWindowMatchMedia(() => false);
  await withElementAnimate(animate, async () => {
    const slot = mount({
      threads: [thread("a"), thread("b"), captainOf("one")],
      sdk: {
        threads: {
          list: async ({ originPluginId }: { originPluginId?: string }) => {
            if (broken) throw new Error("The read failed.");
            return originPluginId === "review" ? [worker] : [];
          },
        },
      },
    });
    const retry = await slot.findByRole("button", { name: "Retry" });
    assert.ok(slot.getByRole("region", { name: "Captains" }));
    assert.equal(slides.length, 0);
    broken = false;
    fireEvent.click(retry);
    const waiting = await slot.findByRole("region", { name: "Waiting" });
    assert.deepEqual(
      slides.map((panel) => waiting.contains(panel)),
      [true],
    );
  }).finally(restoreMedia);
});

describe("a read that never answers", () => {
  it("counts as failed after the deadline", async () => {
    vi.useFakeTimers();
    const slot = mount({ rpc: { listLifecycle: held } });
    await advance(READ_DEADLINE_MS - 100);
    assert.deepEqual(rows(slot), []);
    await advance(200);
    assert.equal(rows(slot).length, 2);
    assert.ok(slot.getByText("Couldn’t load snoozes."));
  });

  it("goes on loading while bb is away", async () => {
    vi.useFakeTimers();
    const slot = mount({ rpc: { listLifecycle: held }, connection: "reconnecting" });
    await advance(READ_DEADLINE_MS * 3);
    assert.deepEqual(rows(slot), []);
    assert.ok(slot.queryByText(/Couldn’t load/) === null);
  });

  it("starts a hung worker lookup over on Retry, and shimmers until that one ends", async () => {
    vi.useFakeTimers();
    const signals: AbortSignal[] = [];
    const second = deferred<object[]>();
    const slot = mount({
      sdk: {
        threads: {
          list: ({ signal }: { signal: AbortSignal }) => {
            signals.push(signal);
            return signals.length <= 3 ? held() : second.promise;
          },
        },
      },
    });
    await advance(READ_DEADLINE_MS + 100);
    assert.ok(slot.getByText("Couldn’t load waiting threads."));
    fireEvent.click(slot.getByRole("button", { name: "Retry" }));
    await advance(100);
    assert.deepEqual(
      signals.map((signal) => signal.aborted),
      [true, true, true, false, false, false],
    );
    assert.equal(shimmers(slot.container), 1);
    await act(async () => second.resolve([]));
    await advance(0);
    assert.equal(shimmers(slot.container), 0);
    assert.ok(slot.queryByText(/Couldn’t load/) === null);
  });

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

  describe("gets one deadline for each Retry", () => {
    const { runtime } = sdkRuntime();
    const original = runtime.useSettings;
    beforeEach(() => vi.useFakeTimers());
    afterEach(() => {
      runtime.useSettings = original;
    });
    // bb's own read stays out, so the read is still loading when its Retry ends.
    const reads: [string, (retry: () => Promise<never>) => MountOptions][] = [
      [
        "settings",
        (getSettings) => {
          runtime.useSettings = () => ({ values: undefined, isLoading: true });
          return { sdk: { plugins: { getSettings } } };
        },
      ],
      ["settled threads", (fetchArchive) => ({ archived: "loading", fetchArchive })],
    ];
    const pressed = async (name: string, options: MountOptions) => {
      const slot = mount(options);
      await advance(READ_DEADLINE_MS + 100);
      assert.ok(slot.getByText(`Couldn’t load ${name}.`));
      // React draws the press a moment after it, as in a browser.
      act(() => {
        slot.getByRole("button", { name: "Retry" }).click();
        vi.advanceTimersByTime(1);
      });
      return slot;
    };

    it.each(reads)("says at once that %s failed again", async (name, options) => {
      const slot = await pressed(name, options(fails));
      await advance(0);
      assert.ok(slot.getByText(`Couldn’t load ${name}.`));
      assert.equal(shimmers(slot.container), 0);
      // And no timer went on to change that.
      await advance(READ_DEADLINE_MS * 2);
      assert.ok(slot.getByText(`Couldn’t load ${name}.`));
    });

    it.each(reads)("gives up on %s after 5 seconds, not 10", async (name, options) => {
      const slot = await pressed(name, options(held));
      await advance(READ_DEADLINE_MS - 100);
      assert.equal(shimmers(slot.container), 1);
      for (let ms = 0; ms < 200; ms++) await act(async () => vi.advanceTimersByTime(1));
      assert.ok(slot.getByText(`Couldn’t load ${name}.`));
      assert.equal(shimmers(slot.container), 0);
    });

    it("keeps that deadline when the attempt succeeds and its state never follows", async () => {
      const page = deferred<void>();
      const slot = await pressed("settled threads", {
        archived: "loading",
        fetchArchive: () => page.promise,
      });
      await advance(READ_DEADLINE_MS - 1_000);
      await act(async () => page.resolve());
      assert.equal(shimmers(slot.container), 1);
      await advance(1_100);
      assert.ok(slot.getByText("Couldn’t load settled threads."));
    });
  });

  it("ends a menu's Retry too", async () => {
    let read: () => Promise<never> = fails;
    const slot = mount({ rpc: { listAutoSettle: () => read() } });
    const menu = await openChoices(slot, "Auto-settle");
    read = held;
    const { restore } = watchDeadlines(200);
    try {
      fireEvent.click(within(menu).getByRole("menuitem", { name: "Retry" }));
      await waitFor(() => assert.equal(shimmers(menu), 2));
      await waitFor(() => assert.ok(within(menu).getByText("Couldn’t load auto-settle.").title));
    } finally {
      restore();
    }
  });

  it("leaves no deadline running", async () => {
    const { running, restore } = watchDeadlines();
    try {
      const slot = mount({
        threads: [captainOf("two"), thread("a")],
        rpc: { listLifecycle: held },
        sdk: { system: { config: held }, plugins: { list: held }, threads: { list: held } },
      });
      await pause(20);
      assert.ok(running.size > 0);
      slot.lifecycle.unmount();
      disposeCaptainAvailability();
      await pause(0);
      assert.equal(running.size, 0);
    } finally {
      restore();
    }
  });
});

describe("acting on the list", () => {
  it("says nothing about the next thread until the list is known", async () => {
    const snoozes = deferred<{ rows: object[] }>();
    const slot = mount({ rpc: { listLifecycle: () => snoozes.promise } });
    await pause(300);
    assert.equal(window.__bbGtdSidebarNextAction?.(), undefined);
    const snoozed = { threadId: "a", snoozedAt: Date.now(), snoozedUntil: Date.now() + 60_000 };
    await act(async () => snoozes.resolve({ rows: [snoozed] }));
    await loaded(slot);
    assert.equal(window.__bbGtdSidebarNextAction?.(), "b");
    assert.equal(window.__bbGtdSidebarNextAction?.("b"), null);
  });

  it("says nothing about the next thread after a failed read", async () => {
    const slot = mount({ rpc: { listLifecycle: fails } });
    await loaded(slot);
    assert.equal(window.__bbGtdSidebarNextAction?.(), undefined);
  });

  const mountRail = () =>
    renderSlot(
      rail,
      { isCompactViewport: false, placement: "rail", experimental_Original: () => null },
      {
        settings: {},
        sdk: { plugins: { list: async () => ({ plugins: [] }) }, subscribe: () => () => {} },
      } as never,
    );

  it("counts nothing on the rail after a failed read, and counts a saved copy", async () => {
    const failed = mount({ rpc: { listLifecycle: fails } });
    await loaded(failed);
    const nav = mountRail();
    await pause(20);
    assert.ok(nav.getByRole("button", { name: "Threads" }));
    cleanup();
    const first = mount();
    await loaded(first);
    await act(async () => {});
    cleanup();
    const warm = mount({ rpc: { listLifecycle: held } });
    await loaded(warm);
    assert.ok(mountRail().getByRole("button", { name: "Threads · 2 Next Action" }));
  });

  it("counts Next Action on the rail only once the list is drawn", async () => {
    const snoozes = deferred<{ rows: object[] }>();
    mount({ rpc: { listLifecycle: () => snoozes.promise } });
    const nav = mountRail();
    await pause(300);
    assert.ok(nav.getByRole("button", { name: "Threads" }));
    await act(async () => snoozes.resolve({ rows: [] }));
    await waitFor(() => assert.ok(nav.getByRole("button", { name: "Threads · 2 Next Action" })));
  });

  it("offers no auto-settle choice until the saved one is known", async () => {
    const saved = deferred<{ overrides: object }>();
    const slot = mount({ rpc: { listAutoSettle: () => saved.promise } });
    const menu = await openChoices(slot, "Auto-settle");
    assert.equal(shimmers(menu), 2);
    assert.ok(within(menu).queryByRole("menuitem") === null);
    await act(async () => saved.resolve({ overrides: { a: "never" } }));
    await waitFor(() =>
      assert.equal(
        within(menu).getByRole("menuitem", { name: "Never" }).getAttribute("aria-current"),
        "true",
      ),
    );
  });

  it("says when a menu's choices could not be read, and tries again in place", async () => {
    let read: () => Promise<never> = fails;
    const slot = mount({ rpc: { listGroups: () => read() } });
    const menu = await openChoices(slot, "Group");
    assert.ok(within(menu).getByText("Couldn’t load groups."));
    assert.ok(within(menu).queryByText("New group…") === null);
    read = held;
    fireEvent.click(within(menu).getByRole("menuitem", { name: "Retry" }));
    await waitFor(() => assert.equal(shimmers(menu), 2));
    assert.ok(within(menu).queryByText(/Couldn’t load/) === null);
  });
});

describe("Captains", () => {
  const captain = (id: string) => thread(id, { originPluginId: "captain", projectId: "two" });
  const serving = { plugins: { list: async () => ({ plugins: CAPTAIN_RUNNING_PLUGINS }) } };
  const ids = ["thr_one", "thr_two"];

  it("holds only their shelf until the hidden ones are known", async () => {
    const hidden = deferred<{ ids: string[] }>();
    const slot = mount({
      threads: [thread("a"), ...ids.map(captain)],
      sdk: serving,
      rpc: {
        captains: () => ({ ids }),
        hiddenCaptains: () => hidden.promise,
        needsYou: () => ({ thr_one: 0, thr_two: 0 }),
      },
    });
    await loaded(slot);
    assert.deepEqual(rows(slot), ["a"]);
    assert.equal(shimmers(slot.getByRole("region", { name: "Captains" })), 2);
    await act(async () => hidden.resolve({ ids: ["thr_two"] }));
    await waitFor(() => assert.deepEqual(rows(slot), ["thr_one", "a"]));
    assert.equal(shimmers(slot.container), 0);
  });

  it("shimmers where a count is still being read, and nowhere once it is 0", async () => {
    const counts = deferred<Record<string, number>>();
    const slot = mount({
      threads: [thread("a"), ...ids.map(captain)],
      sdk: serving,
      rpc: { captains: () => ({ ids }), needsYou: () => counts.promise },
    });
    // Nobody is hidden, so the counts hold no row back.
    await waitFor(() => assert.equal(rows(slot).length, 3));
    assert.equal(shimmers(slot.getByRole("region", { name: "Captains" })), 2);
    assert.equal(shimmers(slot.getByRole("region", { name: "Next Action" })), 0);
    await act(async () => counts.resolve({ thr_one: 0, thr_two: 3 }));
    await waitFor(() => assert.ok(slot.getByLabelText("3 need you")));
    assert.equal(shimmers(slot.container), 0);
  });

  it("names Captains at once when their list could not be read", async () => {
    const slot = mount({
      threads: [thread("a"), ...ids.map(captain)],
      sdk: serving,
      rpc: { captains: fails },
    });
    assert.ok(await slot.findByText("Couldn’t load Captains."));
    assert.equal(rows(slot).length, 3);
    assert.equal(shimmers(slot.container), 0);
  });

  it("waits for Captain, whatever another read does", async () => {
    vi.useFakeTimers();
    const starting = { plugins: [{ id: "captain", enabled: true, status: "starting" }] };
    const slot = mount({
      threads: [thread("a"), captain("thr_one")],
      sdk: { plugins: { list: async () => starting } },
      rpc: { listLifecycle: held },
    });
    await advance(READ_DEADLINE_MS + 100);
    assert.ok(slot.getByText("Couldn’t load snoozes."));
    assert.deepEqual(rows(slot), ["a"]);
    assert.equal(shimmers(slot.getByRole("region", { name: "Captains" })), 1);
  });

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

  function mountNav(listPlugins: () => Promise<unknown>) {
    mount({ sdk: { plugins: { list: listPlugins } } });
    return renderSlot(
      list,
      { isCompactViewport: false, placement: "list", experimental_Original: () => null },
      {
        sdk: { plugins: { list: listPlugins }, subscribe: () => () => {} },
        sidebarNavigation: { items: [], activeItemId: null },
      } as never,
    );
  }

  it("keeps New Captain's place while bb is still starting it", async () => {
    let status = "starting";
    const nav = mountNav(async () => ({ plugins: [{ id: "captain", enabled: true, status }] }));
    await pause(50);
    assert.equal(shimmers(nav.container), 1);
    assert.equal(localStorage.getItem("gtd-sidebar:captain-row"), null);
    // No event is needed: the sidebar asks again.
    status = "running";
    await waitFor(() => assert.ok(nav.getByRole("button", { name: "New Captain" })), {
      timeout: 3_000,
    });
  });

  it("does not call Captains failed while bb is still starting it", async () => {
    vi.useFakeTimers();
    const starting = { plugins: [{ id: "captain", enabled: true, status: "starting" }] };
    const slot = mount({
      threads: [thread("a"), captain("thr_one")],
      sdk: { plugins: { list: async () => starting } },
    });
    const wait = async (seconds: number) => {
      for (let second = 0; second < seconds; second++) {
        await act(async () => vi.advanceTimersByTime(1_000));
      }
    };
    await wait(40);
    assert.deepEqual(rows(slot), ["a"]);
    assert.equal(shimmers(slot.getByRole("region", { name: "Captains" })), 1);
    assert.ok(slot.queryByText(/Couldn’t load/) === null);
    // One that never starts stops shimmering in the end.
    await wait(80);
    assert.ok(slot.getByText("Couldn’t load Captains."));
    assert.equal(shimmers(slot.container), 0);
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
      for (let second = 0; second < seconds; second++) {
        await act(async () => vi.advanceTimersByTime(1_000));
      }
    };
    await wait(20);
    assert.ok(slot.getByText("Couldn’t load Captains."));
    assert.deepEqual(rows(slot), ["thr_one", "a"]);
    assert.equal(shimmers(slot.container), 0);
    assert.equal(tries, 4);
    await wait(120);
    assert.equal(tries, 4);
    // Retry has all its tries again, and shimmers through them.
    fireEvent.click(slot.getByRole("button", { name: "Retry" }));
    await wait(2);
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

  it("gives up New Captain's place once bb is known to lack Captain", async () => {
    const plugins = deferred<unknown>();
    const nav = mountNav(() => plugins.promise);
    assert.equal(shimmers(nav.container), 1);
    await act(async () => plugins.resolve({ plugins: [] }));
    assert.equal(shimmers(nav.container), 0);
    assert.equal(localStorage.getItem("gtd-sidebar:captain-row"), "0");
  });
});

describe("rows that wait on their own", () => {
  const on = (id: string) => ({ id, name: id, experimental_icon: "machine:unknown" });

  it("marks no machine while the main one can't be read, and reads again", async () => {
    let broken = true;
    const slot = mount({
      threads: [thread("a", { host: on("local") }), thread("b", { host: on("other") })],
      sdk: {
        system: {
          config: async () => {
            if (broken) throw new Error("The read failed.");
            return { primaryHostId: "local" };
          },
        },
      },
    });
    await loaded(slot);
    assert.ok(slot.container.querySelector(".gtd-host-lead") === null);
    broken = false;
    await waitFor(() => assert.ok(slot.getByLabelText("On other")), { timeout: 3_000 });
    assert.ok(slot.queryByLabelText("On local") === null);
  });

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

  // Beside the folders of a shelf such as Pinned, a remote family makes room for the globe.
  it.each([
    ["local", "shelf"],
    ["other", "shared"],
  ])("draws a family on the %s machine in its final columns at once", async (host, columns) => {
    const config = deferred<{ primaryHostId: string }>();
    const first = family(host, () => config.promise);
    await loaded(first.slot);
    // Only the family waits, in its own two rows; the rest of the list draws.
    const waits = () => shimmers(first.slot.getByRole("region", { name: "Pinned" }));
    assert.deepEqual(rows(first.slot), ["parent", "child", "thr_captain", "c", "d"]);
    assert.equal(waits(), 2);
    await act(async () => config.resolve({ primaryHostId: "local" }));
    assert.equal(waits(), 0);
    assert.equal(first.columns(), columns);
    cleanup();
    // The next load has this browser's copy, so it waits for nothing.
    const next = family(host, held);
    await loaded(next.slot);
    assert.equal(next.columns(), columns);
  });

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

  describe("a parent under its project", () => {
    const parents = (config: () => Promise<unknown>) => {
      const slot = mount({
        rpc: { listExpandedThreads: () => ({ threadIds: ["parent", "near"] }) },
        threads: [
          thread("parent", { host: on("other") }),
          thread("child", { parentThreadId: "parent", host: on("other") }),
          thread("near", { projectId: "two", host: on("local") }),
          thread("near-child", { projectId: "two", parentThreadId: "near", host: on("local") }),
        ],
        sdk: { system: { config } },
      });
      const row = (id: string) => slot.container.querySelector(`[data-gtd-row="${id}"]`)!;
      const globe = (id: string) => row(id).querySelector(".gtd-host-lead") !== null;
      /** Its link is there, and its chevron folds and unfolds it. */
      const usable = (id: string) => {
        assert.ok(row(id).querySelector("a[data-sidebar-thread-id]") !== null, `${id}'s link`);
        const chevron = row(id).querySelector("button.gtd-disclosure")!;
        for (const open of ["false", "true"]) {
          fireEvent.click(chevron);
          assert.equal(chevron.getAttribute("aria-expanded"), open, id);
        }
      };
      return { slot, row, globe, usable };
    };

    it("is usable before the main machine is known, and gets its globe with the answer", async () => {
      const config = deferred<{ primaryHostId: string }>();
      const { slot, row, globe, usable } = parents(() => config.promise);
      await loaded(slot);
      assert.equal(shimmers(slot.container), 0);
      for (const id of ["parent", "near"]) usable(id);
      assert.ok(!globe("parent"));
      const chevron = row("parent").querySelector("button.gtd-disclosure");
      await act(async () => config.resolve({ primaryHostId: "local" }));
      assert.ok(globe("parent") && !globe("near"));
      // app.css moves the chevron by the globe in its row, so both share one.
      assert.ok(
        row("parent").querySelector(
          "[data-gtd-columns]:has(.gtd-host-lead) > button.gtd-disclosure",
        ) === chevron,
      );
    });

    it("gets its globe after a first read that failed", async () => {
      let broken = true;
      const { slot, globe, usable } = parents(async () => {
        if (broken) throw new Error("The read failed.");
        return { primaryHostId: "local" };
      });
      await loaded(slot);
      usable("parent");
      assert.ok(!globe("parent"));
      broken = false;
      await waitFor(() => assert.ok(globe("parent")), { timeout: 3_000 });
      assert.ok(!globe("near"));
      usable("parent");
    });

    it("stays usable when the connection drops before the answer", async () => {
      vi.useFakeTimers();
      let answers = false;
      const { slot, globe, usable } = parents(() =>
        answers ? Promise.resolve({ primaryHostId: "local" }) : held(),
      );
      await advance(0);
      await slot.behavior.setRealtimeConnectionState("reconnecting");
      await advance(READ_DEADLINE_MS + 200);
      assert.equal(shimmers(slot.container), 0);
      for (const id of ["parent", "near"]) usable(id);
      answers = true;
      await slot.behavior.setRealtimeConnectionState("connected");
      await advance(0);
      assert.ok(globe("parent") && !globe("near"));
    });
  });

  it("reads the main machine only while connected, and again on reconnect", async () => {
    let asked = 0;
    const slot = mount({
      connection: "reconnecting",
      sdk: { system: { config: () => ((asked += 1), held()) } },
    });
    await pause(20);
    assert.equal(asked, 0);
    await slot.behavior.setRealtimeConnectionState("connected");
    assert.equal(asked, 1);
    await slot.behavior.setRealtimeConnectionState("reconnecting");
    await slot.behavior.setRealtimeConnectionState("connected");
    assert.equal(asked, 2);
  });

  it("shows Settled, not an empty list, while its only threads are undecided", async () => {
    const slot = mount({
      threads: [makeSettledThread("crew", { parentThreadId: "gone" })],
      sdk: {
        threads: {
          list: ({ threadIds }: { threadIds?: string[] }) =>
            threadIds === undefined ? Promise.resolve([]) : held(),
        },
      },
    });
    // No count: none is known yet.
    fireEvent.click(await slot.findByRole("button", { name: "Settled" }));
    assert.equal(shimmers(slot.getByRole("region", { name: "Settled" })), 1);
    assert.ok(slot.queryByText("No threads yet") === null);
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

  it("shimmer while they load, then tick the project the person is in", async () => {
    const { update } = await render("loading");
    assert.equal(shimmers(screen.getByRole("dialog")), 2);
    assert.ok(screen.queryByText(/No bb projects/) === null);
    update("ready", [
      { id: "one", name: "One" },
      { id: "two", name: "Two" },
    ]);
    assert.equal(
      screen.getByRole("checkbox", { name: "One" }).getAttribute("aria-checked"),
      "true",
    );
    fireEvent.click(screen.getByRole("checkbox", { name: "One" }));
    assert.equal(
      screen.getByRole("checkbox", { name: "One" }).getAttribute("aria-checked"),
      "false",
    );
  });

  // Traced on bb 0.52.0: what the new reader and the list say after Retry, and
  // what the form shows. With a copy of the list in the browser, bb gives it to
  // the reader at once and to the list some milliseconds later.
  type Step = [wait: number, reader: string, list: string, shows: "shimmer" | "projects" | "error"];
  const traces: [string, Step[]][] = [
    [
      "a read that answers",
      [
        [0, "loading", "error", "shimmer"],
        [7, "loading", "loading", "shimmer"],
        [51, "ready", "ready", "projects"],
      ],
    ],
    [
      "a read that takes 2 seconds",
      [
        [0, "loading", "error", "shimmer"],
        [5, "loading", "loading", "shimmer"],
        [2_000, "loading", "loading", "shimmer"],
        [26, "ready", "ready", "projects"],
      ],
    ],
    [
      "a read that fails at once",
      [
        [0, "loading", "error", "shimmer"],
        [7, "loading", "loading", "shimmer"],
        [51, "error", "error", "error"],
      ],
    ],
    [
      "a read that hangs",
      [
        [0, "loading", "error", "shimmer"],
        [7, "loading", "loading", "shimmer"],
        [READ_DEADLINE_MS - 100, "loading", "loading", "shimmer"],
        [100, "loading", "loading", "error"],
      ],
    ],
    [
      "bb's copy, whether the read answers, takes 2 seconds or hangs",
      [
        [0, "ready", "error", "shimmer"],
        [9, "ready", "ready", "projects"],
        [READ_DEADLINE_MS, "ready", "ready", "projects"],
      ],
    ],
    [
      "bb's copy and a read that fails",
      [
        [0, "ready", "error", "shimmer"],
        [9, "ready", "ready", "projects"],
        [250, "error", "error", "error"],
      ],
    ],
  ];
  it.each(traces)("shimmer from Retry until there are projects: %s", async (_name, steps) => {
    const { runtime } = sdkRuntime();
    const original = runtime.experimental_useSidebarThreads;
    const asked: unknown[] = [];
    let reader = steps[0]![1];
    runtime.experimental_useSidebarThreads = (options: unknown) => {
      asked.push(options);
      return { status: reader };
    };
    vi.useFakeTimers();
    try {
      const { update } = await render("error");
      const shows = () =>
        shimmers(screen.getByRole("dialog")) === 2
          ? "shimmer"
          : screen.queryByRole("checkbox", { name: "One" })
            ? "projects"
            : screen.queryByText("Couldn’t load projects.") && "error";
      assert.equal(shows(), "error");
      assert.ok(screen.queryByText(/No bb projects/) === null);
      assert.equal(asked.length, 0);
      fireEvent.click(screen.getByRole("button", { name: "Retry" }));
      const seen: unknown[] = [];
      for (const [wait, status, list] of steps) {
        await advance(wait);
        reader = status;
        update(list, list === "ready" ? [{ id: "one", name: "One" }] : []);
        await advance(0);
        seen.push(shows());
      }
      assert.deepEqual(
        seen,
        steps.map(([, , , shown]) => shown),
      );
      // The list's own read, archive and all.
      assert.deepEqual(asked[0], { experimental_lifecycles: ["active", "archived"] });
    } finally {
      runtime.experimental_useSidebarThreads = original;
    }
  });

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

  it("ask for no repo while there is none to pick", async () => {
    await render("loading");
    const start = screen.getByRole("button", { name: "Start Captain" });
    assert.equal(start.hasAttribute("disabled"), true);
    fireEvent.submit(start.closest("form")!);
    assert.ok(screen.queryByText(/Pick at least one/) === null);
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

  it("ticks no display choice and no pin until settings are known", async () => {
    await open({ realtimeConnectionState: "connecting" });
    const pin = screen.getByRole("menuitemcheckbox", { name: "Pin Search to rail" });
    assert.equal(pin.getAttribute("aria-checked"), "mixed");
    assert.equal(pin.hasAttribute("disabled"), true);
    const display = await sub("Display");
    for (const choice of within(display).getAllByRole("menuitemradio")) {
      assert.equal(choice.getAttribute("aria-checked"), "false");
    }
  });

  it("says when settings could not be read, and shimmers again on Retry", async () => {
    const answer = deferred<{ values: object }>();
    const slot = await open({
      sdk: {
        plugins: { list: async () => ({ plugins: [] }), getSettings: () => answer.promise },
        subscribe: () => () => {},
      },
    });
    assert.equal(screen.getByRole("alert").textContent, "Could not load settings.");
    fireEvent.click(screen.getByRole("menuitem", { name: "Retry" }));
    assert.ok(screen.queryByRole("alert") === null);
    assert.equal(shimmers(slot.container), 2);
    await act(async () => answer.resolve({ values: { railVisibility: "" } }));
    assert.equal(shimmers(slot.container), 0);
    const pin = screen.getByRole("menuitemcheckbox", { name: "Pin Search to rail" });
    assert.equal(pin.getAttribute("aria-checked"), "true");
  });

  it("keeps the failure and its Retry together at the end of the menu", async () => {
    // Nothing is left over from another test's Retry.
    await open({});
    const alert = screen.getByRole("alert");
    const retry = screen.getByRole("menuitem", { name: "Retry" });
    assert.equal(alert.nextElementSibling === retry, true);
    assert.equal(alert.parentElement!.classList.contains("gtd-rail-failure"), true);
    assert.equal(alert.parentElement!.nextElementSibling === null, true);
  });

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

  it("follows bb's own settings again once they arrive", async () => {
    const { runtime, react } = sdkRuntime();
    const original = runtime.useSettings;
    let values: object | undefined;
    let changed!: () => void;
    runtime.useSettings = () => {
      const [, redraw] = react.useReducer((count: number) => count + 1, 0);
      changed = redraw;
      return { values, isLoading: false };
    };
    try {
      await open({
        sdk: {
          plugins: {
            list: async () => ({ plugins: [] }),
            getSettings: async () => ({ values: { groupThreadsByProject: true } }),
          },
          subscribe: () => () => {},
        },
      });
      fireEvent.click(screen.getByRole("menuitem", { name: "Retry" }));
      await act(async () => {});
      const display = await sub("Display");
      const ticked = () =>
        within(display).getByRole("menuitemradio", { checked: true }).textContent!.trim();
      assert.equal(ticked(), "Group by project");
      // bb reads them again after a save.
      values = { groupThreadsByProject: false };
      act(() => changed());
      assert.equal(ticked(), "Flat list");
      // From then on Retry's older value is gone.
      values = undefined;
      act(() => changed());
      assert.equal(screen.getByRole("alert").textContent, "Could not load settings.");
    } finally {
      runtime.useSettings = original;
    }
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

describe("a warm open", () => {
  it("draws once", async () => {
    const { useListGate } = await import("../hooks/use-list-gate.ts");
    let renders = 0;
    const read = { name: "", state: "ready", retrying: false, retry() {} } as const;
    renderSlot(
      {
        component: () => {
          renders += 1;
          assert.equal(useListGate([read]).open, true);
          return null;
        },
      },
      {},
    );
    assert.equal(renders, 1);
  });

  it("stores only what changed", async () => {
    const { saveAnswer } = await import("../lib/saved-answer.ts");
    const writes = vi.spyOn(Storage.prototype, "setItem");
    try {
      saveAnswer("x", { one: 1 });
      saveAnswer("x", { one: 1 });
      assert.equal(writes.mock.calls.length, 1);
      saveAnswer("x", { one: 2 });
      assert.equal(writes.mock.calls.length, 2);
    } finally {
      writes.mockRestore();
    }
  });
});
