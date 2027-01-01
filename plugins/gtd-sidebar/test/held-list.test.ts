// How the list draws a thread bb's concurrency limit holds, and one that waits
// for a hidden worker it holds, from render to render.
import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it, vi } from "vite-plus/test";
import type { PluginSidebarThread } from "@get-bb/plugin-sdk/app";
import { CLAIM_MS } from "../lib/waiting-work.ts";
import {
  CAPTAIN_RUNNING_PLUGINS,
  heldMessage,
  installInboxDomShims,
  likeFetch,
  makeSidebarProjects,
  makeSidebarThread as thread,
  notice,
  SLOTS,
  worker,
} from "./helpers.ts";

const { document } = installInboxDomShims();
/** Runs what the list's one title observer does after a layout. */
let resize: (elements: readonly Element[]) => void = () => {};
globalThis.ResizeObserver = class {
  constructor(callback: ResizeObserverCallback) {
    const previous = resize;
    resize = (elements) => {
      previous(elements);
      callback(
        elements.map((target) => ({ target }) as ResizeObserverEntry),
        this,
      );
    };
  }
  observe() {}
  unobserve() {}
  disconnect() {}
};
const { act, cleanup, configure } = await import("@testing-library/react");
const { installTestPluginRuntime, loadPluginApp, renderSlot } =
  await import("@get-bb/plugin-sdk/testing/app");
installTestPluginRuntime();
const { disposeCaptainAvailability } = await import("../hooks/use-captain.ts");
const app = await loadPluginApp(() => import("../app.tsx"));
const inbox = app.threadLists[0]!;

const LINE = `Waiting for a free slot: ${SLOTS}`;
const RUNS = { status: "active", runtimeStatus: "active", indicator: "runtime" } as const;

/** What bb has: its queue, the hidden advisors, and the roster the app holds. */
let queue: ReturnType<typeof heldMessage>[] = [];
let advisors: object[] = [];
let marks: object[] = [];
let snoozes: object[] = [];
/** Hold back an answer about the advisors, or the queue as it was when it was asked. */
let advisorsLate: Promise<void> | undefined;
let queueLate: Promise<void> | undefined;
let queueReads = 0;
/** Reads of the hidden workers. */
let workerReads = 0;
let queueFails = false;
let roster: readonly PluginSidebarThread[] = [];
let listeners = new Set<() => void>();
/** Tells the app of a change, by the event it subscribed to. */
let changed = new Map<string, (event: object) => void>();
let watch: MutationObserver | undefined;
/** Every section thread "a" stood in, and what its slot drew, at each change of the page. */
let seen: string[] = [];

const runtime = (globalThis as never as { __bbPluginRuntime: Runtime }).__bbPluginRuntime;
interface Runtime {
  pluginSdkApp: Record<"experimental_useSidebarThreads", (options?: unknown) => object>;
  react: typeof import("react");
}
const readRoster = runtime.pluginSdkApp.experimental_useSidebarThreads;
runtime.pluginSdkApp.experimental_useSidebarThreads = (options) => {
  const state = readRoster(options);
  const threads = runtime.react.useSyncExternalStore(
    (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    () => roster,
  );
  return runtime.react.useMemo(() => ({ ...state, threads }), [state, threads]);
};

beforeEach(() => {
  vi.useFakeTimers();
  configure({ reactStrictMode: false });
  queue = [];
  advisors = [];
  marks = [];
  snoozes = [];
  advisorsLate = undefined;
  queueLate = undefined;
  queueReads = 0;
  workerReads = 0;
  queueFails = false;
  listeners = new Set();
  changed = new Map();
  localStorage.clear();
});
afterEach(() => {
  watch?.disconnect();
  cleanup();
  disposeCaptainAvailability();
  vi.clearAllTimers();
  vi.useRealTimers();
});

const advance = async (ms: number) => {
  for (let round = 0; round < 3; round++) await act(async () => vi.advanceTimersByTime(0));
  await act(async () => vi.advanceTimersByTime(ms));
  await act(async () => vi.advanceTimersByTime(0));
};
const row = (id: string) => document.querySelector(`[data-gtd-row="${id}"]`);
/** bb's own clock, which is hidden from screen readers, and the line they read instead. */
const CLOCK = '[aria-hidden] > [data-thread-status-glyph="queued-waiting"]';
const clock = (id: string) => {
  const slot = row(id)!.querySelector(".gtd-status-slot");
  return slot?.querySelector(CLOCK) ? slot.textContent : undefined;
};
const sectionOf = (id: string) => {
  const region = row(id)?.closest('section, [role="region"]');
  const name = region?.getAttribute("aria-labelledby");
  return region?.getAttribute("aria-label") ?? document.getElementById(name ?? "")?.textContent;
};
const place = (id = "a") => `${sectionOf(id)}${clock(id) === undefined ? "" : ", clock"}`;

async function draw(threads: readonly PluginSidebarThread[], phone = false) {
  roster = threads;
  const slot = renderSlot(
    inbox,
    {
      activeThreadId: null,
      activeProjectId: null,
      isCompactViewport: phone,
      onNavigate() {},
      experimental_scrollElement: document.body,
    },
    {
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
        listLifecycle: () => ({ rows: snoozes }),
        listExpandedThreads: () => ({ threadIds: ["family"] }),
        listAutomationThreads: () => ({ threadIds: [] }),
        listAutoSettle: () => ({ overrides: {} }),
        listBlocked: () => ({ marks }),
        listGroups: () => ({ groups: [] }),
        captains: () => ({ ids: ["cap"] }),
        hiddenCaptains: () => ({ ids: [] }),
        needsYou: () => ({}),
      },
      sdk: {
        subscribe: ({ event, callback }: { event: string; callback: (event: object) => void }) => {
          // Captain and the status slot listen for plugin changes too.
          const others = changed.get(event);
          changed.set(event, (sent) => (others?.(sent), callback(sent)));
          return () => changed.delete(event);
        },
        threads: {
          list: ({ originPluginId, signal }: { originPluginId?: string; signal?: AbortSignal }) =>
            likeFetch(signal, async () => {
              if (originPluginId !== "scott-advisor") return [];
              workerReads += 1;
              await advisorsLate;
              return advisors;
            }),
          queue: {
            list: ({ signal }: { signal?: AbortSignal }) =>
              likeFetch(signal, async () => {
                queueReads += 1;
                if (queueFails) throw new Error("offline");
                const rows = queue;
                await queueLate;
                return rows;
              }),
          },
        },
        hosts: { list: async () => [] },
        plugins: { list: async () => ({ plugins: CAPTAIN_RUNNING_PLUGINS }) },
        system: { config: async () => ({ primaryHostId: "local" }) },
      },
    } as never,
  );
  await advance(10);
  seen = row("a") ? [place()] : [];
  watch?.disconnect();
  watch = new MutationObserver(() => {
    if (row("a") && place() !== seen.at(-1)) seen.push(place());
  });
  watch.observe(document.body, { subtree: true, childList: true, attributes: true });
  return slot;
}

/** bb changes its queue, or its hidden advisor when the change is of another kind, and says so. */
async function bb(change: () => void, kind = "queue-changed", ms = 260) {
  change();
  const id = kind === "queue-changed" ? "a" : "adv";
  await act(async () => changed.get("thread:changed")!({ id, changes: [kind] }));
  await advance(ms);
}
/** bb's own list shows a new state of thread "a", at once. */
const rosterShows = (overrides: Partial<PluginSidebarThread>) =>
  act(async () => {
    roster = roster.map((entry) => (entry.id === "a" ? thread("a", overrides) : entry));
    for (const listener of listeners) listener();
  });

describe("a held thread's row", () => {
  it("is not what comes next, even beside a question in its family", async () => {
    queue = [heldMessage("a"), heldMessage("child")];
    await draw([
      thread("a", { latestAttentionAt: 900 }),
      thread("family", { latestAttentionAt: 800 }),
      thread("child", { parentThreadId: "family", createdAt: 1 }),
      thread("asks", { parentThreadId: "family", hasPendingInteraction: true }),
    ]);
    assert.equal(place("child"), "Next Action, clock");
    assert.equal(window.__bbGtdSidebarNextAction?.(), "family");
    assert.equal(window.__bbGtdSidebarNextAction?.("family"), "asks");
  });
});

describe("a held thread, as bb goes on", () => {
  it("reads all of it again when bb's plugins change", async () => {
    queue = [heldMessage("a")];
    await draw([thread("a"), thread("other")]);
    // The limit is switched off, and bb lets go of what it held.
    queue = [];
    await act(async () => changed.get("system:changed")!({ changes: ["config-changed"] }));
    await advance(260);
    assert.deepEqual([workerReads, queueReads], [1, 1]);
    await act(async () => changed.get("system:changed")!({ changes: ["plugins-changed"] }));
    await advance(260);
    await advance(CLAIM_MS);
    assert.equal(workerReads, 2);
    assert.equal(place(), "Next Action");
  });

  it("reads again after bb was away, and keeps what it knew until then", async () => {
    queue = [heldMessage("a")];
    const slot = await draw([thread("a"), thread("b")]);
    queueFails = true;
    await bb(() => {});
    assert.equal(place(), "Waiting, clock");
    await slot.behavior.setRealtimeConnectionState("reconnecting");
    queueFails = false;
    queue = [heldMessage("a"), heldMessage("b")];
    await slot.behavior.setRealtimeConnectionState("connected");
    await advance(10);
    assert.equal(place("b"), "Waiting, clock");
  });
});

describe("a thread that waits for its advisor", () => {
  const advisor = (status: string) => [
    worker("adv", status, { parentThreadId: "a", parentNotifications: "auto" }),
  ];

  it("stays in Waiting from the held request to its own turn with the advice", async () => {
    advisors = advisor("pending");
    queue = [heldMessage("adv")];
    await draw([thread("a"), thread("other")]);
    assert.equal(clock("a"), LINE);
    // The request goes out, and the advisor works.
    await bb(() => (queue = []));
    await bb(() => (advisors = advisor("active")), "status-changed");
    await advance(CLAIM_MS * 2);
    assert.deepEqual(seen, ["Waiting, clock", "Waiting"]);
    // It is done. bb holds its news back for two seconds, longer when more comes in.
    await bb(() => {
      advisors = advisor("idle");
      queue = [notice("a", "adv", "completed")];
    }, "status-changed");
    await advance(5_000);
    // The limit holds the news, then lets it through.
    await bb(() => (queue = []));
    await bb(() => (queue = [notice("a", "adv", "completed", heldMessage("a").waitingOn)]));
    await advance(5_000);
    await bb(() => (queue = []));
    await rosterShows(RUNS);
    await advance(5_000);
    assert.deepEqual(seen, ["Waiting, clock", "Waiting", "Waiting, clock", "Waiting"]);
  });
});
