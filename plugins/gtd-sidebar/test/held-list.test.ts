// How the list draws a thread bb's concurrency limit holds, and one that waits
// for a hidden worker it holds, from render to render. What bb's queue says is
// in waiting-work.test.ts.
import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it, jest, spyOn } from "bun:test";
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
  jest.useFakeTimers();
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
  jest.clearAllTimers();
  jest.useRealTimers();
});

const advance = async (ms: number) => {
  for (let round = 0; round < 3; round++) await act(async () => jest.advanceTimersByTime(0));
  await act(async () => jest.advanceTimersByTime(ms));
  await act(async () => jest.advanceTimersByTime(0));
};
const row = (id: string) => document.querySelector(`[data-gtd-row="${id}"]`);
const link = (id: string) => row(id)!.querySelector("a")!;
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
  for (const phone of [false, true]) {
    it(`stands in Waiting with a still clock and bb's reason${phone ? ", on a phone" : ""}`, async () => {
      queue = [heldMessage("a")];
      await draw([thread("a"), thread("free"), thread("runs", RUNS)], phone);
      assert.deepEqual(["a", "free", "runs"].map(place), [
        "Waiting, clock",
        "Next Action",
        "Waiting",
      ]);
      assert.equal(clock("a"), LINE);
      const slot = row("a")!.querySelector(".gtd-status-slot")!;
      assert.ok(link("a").getAttribute("aria-describedby")!.split(" ").includes(slot.id));
      assert.equal(slot.querySelector(CLOCK)!.getAttribute("data-size"), "compact");
    });
  }

  it("isn't unread while its next turn is held, whatever its last turn left", async () => {
    queue = [heldMessage("a")];
    const unread = { isUnread: true, indicator: "unread-success" } as const;
    await draw([thread("a", unread), thread("free", unread)]);
    const says = (id: string) => [
      row(id)!.querySelector(".gtd-thread-title")!.className.includes("font-medium"),
      link(id).getAttribute("aria-describedby")!.split(" ").length,
      row(id)!.textContent!.includes("Unread response"),
    ];
    assert.deepEqual(says("a"), [false, 1, false]);
    assert.deepEqual(says("free"), [true, 1, true]);
  });

  it("leaves the unread mark to a reply under it", async () => {
    queue = [heldMessage("a")];
    const unread = { isUnread: true, indicator: "unread-success" } as const;
    await draw([thread("a", unread), thread("child", { parentThreadId: "a", ...unread })]);
    assert.equal(place(), "Waiting, clock");
    assert.ok(!row("a")!.querySelector(".gtd-thread-title")!.className.includes("font-medium"));
    assert.ok(row("a")!.textContent!.includes("Unread response in subthreads"));
  });

  it("leaves alone a thread whose worker is one the user sees", async () => {
    advisors = [worker("adv", "active", { parentThreadId: "a", visibility: "visible" })];
    await draw([thread("a"), thread("other")]);
    assert.equal(place(), "Next Action");
  });

  it("leaves a thread whose message is for later where it is", async () => {
    queue = [heldMessage("a", { sendAt: Date.now() + 60_000 })];
    await draw([thread("a"), thread("other")]);
    assert.equal(place(), "Next Action");
    // Its time comes, and the limit is still full.
    await bb(() => (queue = [heldMessage("a")]));
    assert.equal(place(), "Waiting, clock");
  });

  it("says the reason in its tooltip, above why it is blocked", async () => {
    queue = [heldMessage("a"), heldMessage("b")];
    marks = [{ threadId: "b", reason: "The review", markedAt: 1 }];
    await draw([thread("a"), thread("b"), thread("free")]);
    const text = (id: string) => row(id)!.querySelector(".gtd-fading-text")!;
    act(() => resize(["a", "b", "free"].map(text)));
    assert.equal(link("a").title, LINE);
    assert.equal(link("b").title, `${LINE}\nBlocked: The review`);
    assert.ok(!link("free").hasAttribute("title"));
    assert.equal(place("b"), "Waiting, clock");
  });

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

  it("keeps Pinned and Captains, with the clock", async () => {
    queue = [heldMessage("pin"), heldMessage("cap")];
    await draw([
      thread("pin", { isPinned: true }),
      thread("cap", { projectId: "two", originPluginId: "captain" }),
      thread("a"),
    ]);
    assert.deepEqual(["pin", "cap", "a"].map(place), [
      "Pinned, clock",
      "Captains, clock",
      "Next Action",
    ]);
  });
});

describe("a held thread, as bb goes on", () => {
  it("stays in Waiting through each recheck and into its turn", async () => {
    queue = [heldMessage("a")];
    await draw([thread("a"), thread("other")]);
    // bb takes the message out while it asks the limit again, and puts it back.
    await bb(() => (queue = []));
    await bb(() => (queue = [heldMessage("a")]));
    await advance(CLAIM_MS * 2);
    assert.deepEqual(seen, ["Waiting, clock"]);
    // Then a slot is free: the message goes first, and the turn shows a moment later.
    await bb(() => (queue = []));
    await advance(600);
    await rosterShows(RUNS);
    await advance(CLAIM_MS * 2);
    assert.deepEqual(seen, ["Waiting, clock", "Waiting"]);
  });

  it("shows a turn that fails right after it started, without the clock again", async () => {
    // Before the list says the message went, and after.
    for (const wait of [0, 260]) {
      queue = [heldMessage("a")];
      const slot = await draw([thread("a"), thread("other")]);
      await bb(() => (queue = []), "queue-changed", wait);
      await rosterShows(RUNS);
      await rosterShows({ isUnread: true, indicator: "unread-error", status: "error" });
      await advance(CLAIM_MS * 2);
      assert.deepEqual(seen, ["Waiting, clock", "Waiting", "Next Action"]);
      slot.unmount();
    }
  });

  for (const [what, first] of [
    ["another turn", []],
    ["the turn of the message before it", [heldMessage("a", { id: "first" })]],
  ] as const)
    it(`keeps a message that waits behind ${what}, once that turn ends`, async () => {
      const waits = { queuedWork: "waiting" } as const;
      queue = [...first, heldMessage("a")];
      await draw([thread("a", waits), thread("other")]);
      if (first.length > 0) await bb(() => (queue = [heldMessage("a")]), "queue-changed", 0);
      await rosterShows({ ...RUNS, ...waits });
      // The turn is over before the queue is read again, and bb takes its time to answer.
      await advance(10);
      let answer = () => {};
      queueLate = new Promise((resolve) => (answer = resolve));
      await advance(525);
      await rosterShows(waits);
      assert.equal(window.__bbGtdSidebarNextAction?.(), "other");
      assert.equal(window.__bbGtdSidebarNextAction?.("other"), null);
      answer();
      await advance(CLAIM_MS * 2);
      assert.deepEqual(seen, ["Waiting, clock", "Waiting", "Waiting, clock"]);
    });

  it("comes back from Snoozed when its next turn is held", async () => {
    snoozes = [{ threadId: "a", snoozedUntil: Date.now() + 9e6, snoozedAt: Date.now() }];
    await draw([thread("a"), thread("other")]);
    assert.equal(row("a"), null);
    await bb(() => (queue = [heldMessage("a")]));
    assert.equal(place(), "Waiting, clock");
  });

  it("goes back to what it was when the message is deleted", async () => {
    queue = [heldMessage("a")];
    marks = [{ threadId: "marked", reason: "The review", markedAt: 1 }];
    const failed = { isUnread: true, indicator: "unread-error", status: "error" } as const;
    await draw([thread("a", failed), thread("marked"), thread("other")]);
    assert.equal(place("marked"), "Blocked");
    await bb(() => (queue = [heldMessage("a"), heldMessage("marked")]));
    assert.deepEqual([place(), place("marked")], ["Waiting, clock", "Waiting, clock"]);
    await bb(() => (queue = []));
    await advance(CLAIM_MS);
    assert.deepEqual([place(), place("marked")], ["Next Action", "Blocked"]);
    assert.ok(row("a")!.querySelector(".gtd-status-slot")!.innerHTML.includes("unread-error"));
  });

  it("asks bb for one list, however many threads are held", async () => {
    const ids = Array.from({ length: 30 }, (_, i) => `t${i}`);
    queue = ids.map((id) => heldMessage(id));
    await draw([thread("a"), ...ids.map((id) => thread(id))]);
    assert.equal(queueReads, 1);
    await bb(() => {});
    assert.equal(queueReads, 2);
    await advance(60_000);
    assert.equal(queueReads, 2);
  });

  it("reads the workers again only when one may have changed", async () => {
    queue = [heldMessage("a")];
    await draw([thread("a"), thread("other")]);
    assert.deepEqual([workerReads, queueReads], [1, 1]);
    // The message goes and doesn't come back, which takes a second look.
    await bb(() => (queue = []));
    await advance(CLAIM_MS);
    assert.deepEqual([workerReads, queueReads], [1, 3]);
    assert.equal(place(), "Next Action");
    // A listed thread stops.
    const tell = (id: string) =>
      act(async () => changed.get("thread:changed")!({ id, changes: ["status-changed"] }));
    await tell("other");
    await advance(1_000);
    assert.deepEqual([workerReads, queueReads], [1, 3]);
    await tell("adv");
    await advance(1_000);
    assert.deepEqual([workerReads, queueReads], [2, 4]);
  });

  it("waits for a burst of starts to end before it reads once", async () => {
    const ids = Array.from({ length: 10 }, (_, i) => `t${i}`);
    queue = ids.map((id) => heldMessage(id));
    await draw([thread("a"), ...ids.map((id) => thread(id))]);
    for (const id of ids) {
      await act(async () => {
        roster = roster.map((entry) => (entry.id === id ? thread(id, RUNS) : entry));
        for (const listener of listeners) listener();
      });
    }
    assert.equal(queueReads, 1);
    queue = [];
    await advance(260);
    assert.deepEqual([workerReads, queueReads], [1, 2]);
  });

  it("starts nothing after the list is gone, or for a lookup a start cut short", async () => {
    queue = [heldMessage("a")];
    const slot = await draw([thread("a"), thread("other")]);
    queueLate = new Promise(() => {});
    await bb(() => {});
    assert.equal(queueReads, 2);
    await rosterShows(RUNS);
    queueLate = undefined;
    // The one read that follows the start, and no retry of the one it cut short.
    await advance(260);
    await advance(60_000);
    assert.equal(queueReads, 3);
    advisorsLate = new Promise(() => {});
    await bb(() => {}, "status-changed");
    assert.deepEqual([workerReads, queueReads], [2, 3]);
    slot.lifecycle.unmount();
    advisorsLate = undefined;
    await advance(60_000);
    assert.deepEqual([workerReads, queueReads], [2, 3]);
  });

  it("writes this browser's copy only when the answer changed", async () => {
    const write = spyOn(Storage.prototype, "setItem");
    const writes = () => write.mock.calls.filter(([key]) => key === "gtd-sidebar:workers").length;
    try {
      queue = [heldMessage("a"), heldMessage("b")];
      await draw([thread("a"), thread("b")]);
      assert.equal(writes(), 1);
      await bb(() => queue.reverse());
      // One is asked again, and goes back in line behind the other.
      await bb(() => (queue = [heldMessage("b")]));
      await bb(() => (queue = [heldMessage("b"), heldMessage("a")]));
      assert.equal(writes(), 1);
      await bb(() => (queue = [heldMessage("b"), heldMessage("a"), heldMessage("c")]));
      assert.equal(writes(), 2);
    } finally {
      write.mockRestore();
    }
  });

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

  it("stays in Waiting when the advice comes in the middle of a lookup", async () => {
    advisors = advisor("active");
    await draw([thread("a"), thread("other")]);
    let answer = () => {};
    advisorsLate = new Promise((resolve) => (answer = resolve));
    await bb(() => {}, "status-changed");
    assert.equal(workerReads, 2);
    await bb(() => (queue = [notice("a", "adv", "completed")]));
    advisors = advisor("idle");
    advisorsLate = undefined;
    answer();
    await advance(5_000);
    assert.deepEqual(seen, ["Waiting"]);
  });

  it("stays in Waiting when its advisor is done before bb queues the advice", async () => {
    advisors = advisor("active");
    await draw([thread("a"), thread("other")]);
    // The lookup finds the advisor idle and no news, and answers after the news came.
    let answer = () => {};
    queueLate = new Promise((resolve) => (answer = resolve));
    await bb(() => (advisors = advisor("idle")), "status-changed");
    await bb(() => (queue = [notice("a", "adv", "completed")]));
    queueLate = undefined;
    answer();
    await advance(5_000);
    assert.deepEqual(seen, ["Waiting"]);
    // Its turn takes the advice and fails at once, before the next lookup answers.
    queueLate = new Promise(() => {});
    await bb(() => (queue = []), "queue-changed", 0);
    await rosterShows(RUNS);
    await rosterShows({ isUnread: true, indicator: "unread-error", status: "error" });
    assert.deepEqual(seen, ["Waiting", "Next Action"]);
  });

  it("is the user's again when no advice comes", async () => {
    advisors = advisor("active");
    await draw([thread("a"), thread("other")]);
    await bb(() => (advisors = advisor("idle")), "status-changed");
    await advance(CLAIM_MS);
    assert.equal(place(), "Next Action");
    assert.equal(queueReads, 3);
    await advance(60_000);
    assert.equal(queueReads, 3);
  });

  for (const [what, left] of [
    ["fails", [heldMessage("adv", { failureReason: "No such model" })]],
    ["is deleted", []],
  ] as const)
    it(`is the user's again when the first request to its advisor ${what}`, async () => {
      advisors = advisor("pending");
      queue = [heldMessage("adv")];
      await draw([thread("a"), thread("other")]);
      assert.equal(place(), "Waiting, clock");
      await bb(() => (queue = [...left]));
      await advance(CLAIM_MS);
      assert.equal(place(), "Next Action");
    });

  it("shows the clock again for a later review that is held", async () => {
    advisors = advisor("idle");
    await draw([thread("a"), thread("other")]);
    assert.equal(place(), "Next Action");
    await bb(() => (queue = [heldMessage("adv")]));
    assert.equal(place(), "Waiting, clock");
    // The request is taken back.
    await bb(() => (queue = []));
    await advance(CLAIM_MS);
    assert.equal(place(), "Next Action");
  });

  for (const status of ["failed", "interrupted"] as const)
    it(`is the user's again once the advisor's turn ${status}`, async () => {
      advisors = advisor("active");
      await draw([thread("a"), thread("other")]);
      assert.equal(place(), "Waiting");
      await bb(() => {
        advisors = advisor(status === "failed" ? "error" : "idle");
        queue = [notice("a", "adv", status)];
      }, "status-changed");
      assert.equal(place(), "Next Action");
    });

  it("shows its own turn while it runs, whatever the advisor waits for", async () => {
    advisors = advisor("idle");
    queue = [heldMessage("adv")];
    await draw([thread("a", RUNS), thread("other")]);
    assert.equal(place(), "Waiting");
    await rosterShows({});
    assert.equal(place(), "Waiting, clock");
  });
});
