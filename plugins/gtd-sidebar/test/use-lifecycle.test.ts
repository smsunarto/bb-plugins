import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it, vi } from "vite-plus/test";
import type { PluginBrowserBbSdk, PluginSidebarThread } from "@get-bb/plugin-sdk/app";
import type { LifecycleApi } from "../hooks/use-lifecycle.ts";
import type { ThreadLifecycleRow } from "../lib/lifecycle.ts";
import { deferred, flushFakeTimers, installReactDom, makeSidebarThread } from "./helpers.ts";

type Reviews = Awaited<ReturnType<PluginBrowserBbSdk["threads"]["list"]>>;

installReactDom();
const { act, cleanup, configure, fireEvent, screen, within } =
  await import("@testing-library/react");
const { installTestPluginRuntime, renderSlot } = await import("@get-bb/plugin-sdk/testing/app");
installTestPluginRuntime();
const { createElement, Fragment, useState } = await import("react");
const { Toaster } = await import("sonner");
const { useLifecycle } = await import("../hooks/use-lifecycle.ts");
const { SNOOZE_TOAST_MS, UNDO_WINDOW_MS } = await import("../lib/snooze-undos.ts");
const { useHiddenWorkerActivity } = await import("../hooks/use-hidden-worker-activity.ts");
const { buildInboxTree } = await import("../lib/inbox-tree.ts");
const { makeThreadResponse } = await import("@get-bb/plugin-sdk/testing");
const { formatWakeTime, snoozeUntilTomorrow } = await import("../lib/lifecycle.ts");

const thread = (id: string) => makeSidebarThread(id, { displayTitle: "" });

function Probe({ subject }: { subject: PluginSidebarThread }) {
  const lifecycle = useLifecycle([subject]);
  return createElement("output", null, lifecycle.shelfFor(subject));
}

function mount(rows: () => ThreadLifecycleRow[]) {
  return renderSlot(
    { component: Probe },
    { subject: thread("t") },
    {
      rpc: {
        listLifecycle: () => ({ rows: rows() }),
      } as never,
    },
  );
}

// The row's Snooze button, beside the Toaster bb mounts for every plugin.
function SnoozeProbe({ until }: { until: number }) {
  const lifecycle = useLifecycle([thread("t")]);
  return createElement(
    Fragment,
    null,
    createElement(
      "button",
      { type: "button", onClick: () => lifecycle.snooze("t", until) },
      "Snooze",
    ),
    createElement(Toaster),
  );
}

function mountSnooze(until: number) {
  return renderSlot(
    { component: SnoozeProbe },
    { until },
    {
      rpc: {
        listLifecycle: () => ({ rows: [] }),
        snooze: () => ({
          ok: true,
          rows: [{ threadId: "t", snoozedUntil: until, snoozedAt: Date.now() }],
        }),
        unsnooze: () => ({ ok: true, rows: [] }),
      } as never,
    },
  );
}

// The rpc resolves first, then Sonner queues its toast on a zero-delay timer.
async function settle() {
  await act(async () => {});
  await act(async () => {
    vi.advanceTimersByTime(1);
  });
}

// bb's cached reads answer, then TanStack Query notifies on a zero-delay
// timer, which the fake clock holds until it moves.
const flush = () => flushFakeTimers(act, (ms) => vi.advanceTimersByTime(ms));

// Newer ICU puts a narrow no-break space before "AM".
function toastTitles(): string[] {
  return Array.from(document.querySelectorAll("[data-sonner-toast] [data-title]")).map((title) =>
    title.textContent!.replace(/\s/gu, " "),
  );
}

beforeEach(() => {
  vi.useFakeTimers();
  configure({ reactStrictMode: false });
});

afterEach(() => {
  cleanup();
  vi.clearAllTimers();
  vi.useRealTimers();
});

describe("review activity", () => {
  const review = (
    id = "review",
    status = "active" as "active" | "idle" | "error",
  ): Reviews[number] => ({
    ...makeThreadResponse({
      id,
      parentThreadId: "parent",
      originPluginId: "review",
      visibility: "hidden",
      // A worker that reports to its parent is in held-list.test.ts.
      parentNotifications: "off",
      status,
    }),
    activity: {
      activeBackgroundAgentCount: 0,
      activeBackgroundCommandCount: 0,
      activePlanModeCount: 0,
      activeWorkflowCount: 0,
    },
    environmentBranchName: null,
    environmentHostId: null,
    environmentIsWorktree: null,
    environmentName: null,
    environmentPath: null,
    environmentProviderId: null,
    environmentStatus: null,
    environmentHostLifecycle: null,
    environmentWorkspaceDisplayKind: "other",
    hasPendingInteraction: false,
    pinSortKey: null,
    queuedWork: "none",
    statusChangedAt: 0,
  });

  function ReviewProbe({ subjects }: { subjects: PluginSidebarThread[] }) {
    const { threads } = useHiddenWorkerActivity(subjects);
    const lifecycle = useLifecycle(threads);
    const tree = buildInboxTree(threads, (thread) => lifecycle.shelfFor(thread));
    return createElement(
      "output",
      null,
      tree
        .map((node) => `${node.thread.id}:${node.shelf}:${lifecycle.canPark(node.thread)}`)
        .join(","),
    );
  }

  async function mountReviews(
    list: PluginBrowserBbSdk["threads"]["list"],
    subjects = [thread("parent"), thread("other")],
    snoozed = false,
    queue: PluginBrowserBbSdk["threads"]["queue"]["list"] = async () => [],
  ) {
    let notify = (_change: string) => {};
    const slot = renderSlot(
      { component: ReviewProbe },
      { subjects },
      {
        sdk: {
          threads: { list, queue: { list: queue } },
          subscribe: ({ event, callback }) => {
            if (event !== "thread:changed") return () => {};
            notify = (change) => callback({ id: "review", changes: [change] } as never);
            return () => {
              notify = () => {};
            };
          },
        },
        rpc: {
          listLifecycle: () => ({
            rows: snoozed
              ? [
                  {
                    threadId: "parent",
                    snoozedAt: Date.now(),
                    snoozedUntil: Date.now() + 60_000,
                  },
                ]
              : [],
          }),
        } as never,
      },
    );
    await flush();
    return {
      slot,
      signal: (kind = "status-changed") => notify(kind),
      change: async (kind = "status-changed") => {
        await act(async () => notify(kind));
        await act(async () => {
          vi.advanceTimersByTime(250);
        });
      },
    };
  }

  it("coalesces bursts and waits for an in-flight lookup before reading again", async () => {
    const pending = deferred<Reviews>();
    let calls = 0;
    let response = pending.promise;
    const { signal } = await mountReviews(() => {
      calls += 1;
      return response;
    });
    assert.equal(calls, 3);
    await act(async () => {
      for (let i = 0; i < 10; i++) signal();
    });
    await act(async () => {
      vi.advanceTimersByTime(250);
    });
    assert.equal(calls, 3);
    response = Promise.resolve([]);
    await act(async () => pending.resolve([review()]));
    await act(async () => {
      vi.advanceTimersByTime(250);
    });
    assert.equal(calls, 6);
    await act(async () => {
      for (let i = 0; i < 10; i++) signal();
    });
    await act(async () => {
      vi.advanceTimersByTime(249);
    });
    assert.equal(calls, 6);
    await act(async () => {
      vi.advanceTimersByTime(1);
    });
    assert.equal(calls, 9);
  });

  it("reads each worker list a bounded page at a time until a short page", async () => {
    const { WORKER_PAGE_SIZE } = await import("../lib/waiting-work.ts");
    const filler = Array.from({ length: WORKER_PAGE_SIZE }, (_, index) =>
      review(`idle-${index}`, "idle"),
    );
    const calls: { originPluginId?: string; limit?: number; offset?: number }[] = [];
    const { slot } = await mountReviews(async (args) => {
      calls.push({
        originPluginId: args?.originPluginId,
        limit: args?.limit,
        offset: args?.offset,
      });
      if (args?.originPluginId !== "review") return [];
      // A full first page, then the running review on a short second page.
      return args.offset === 0 ? filler : [review()];
    });
    assert.deepEqual(
      calls.filter((call) => call.originPluginId === "review"),
      [
        { originPluginId: "review", limit: WORKER_PAGE_SIZE, offset: 0 },
        { originPluginId: "review", limit: WORKER_PAGE_SIZE, offset: WORKER_PAGE_SIZE },
      ],
    );
    assert.deepEqual(
      calls.filter((call) => call.originPluginId === "scott-engineering"),
      [{ originPluginId: "scott-engineering", limit: WORKER_PAGE_SIZE, offset: 0 }],
    );
    assert.equal(slot.container.textContent, "other:nextAction:true,parent:waiting:false");
  });

  it("keeps an idle parent waiting until every hidden review finishes", async () => {
    let reviews = [review(), review("second")];
    const { slot, change } = await mountReviews(async () => reviews);
    assert.equal(slot.container.textContent, "other:nextAction:true,parent:waiting:false");
    reviews = [review("review", "idle"), review("second")];
    await change();
    assert.equal(slot.container.textContent, "other:nextAction:true,parent:waiting:false");
    reviews = [review("review", "idle"), review("second", "error")];
    await change();
    assert.equal(slot.container.textContent, "other:nextAction:true,parent:nextAction:true");
  });

  it("keeps questions actionable and pinned threads pinned during a review", async () => {
    const { slot } = await mountReviews(
      async () => [review(), { ...review("pinned-review"), parentThreadId: "pinned" }],
      [
        { ...thread("parent"), hasPendingInteraction: true },
        { ...thread("pinned"), isPinned: true },
      ],
    );
    assert.equal(slot.container.textContent, "pinned:pinned:false,parent:nextAction:false");
  });

  it("keeps the launching thread waiting while hidden Arena workers run", async () => {
    const arena = (status: "active" | "idle") => ({
      ...review("arena-worker", status),
      parentThreadId: null,
      lifecycleOwnerThreadId: "parent",
      originPluginId: "scott-engineering",
    });
    let workers = [arena("active")];
    const { slot, change } = await mountReviews(async (args) =>
      args?.originPluginId === "scott-engineering" ? workers : [],
    );
    assert.equal(slot.container.textContent, "other:nextAction:true,parent:waiting:false");
    workers = [arena("idle")];
    await change();
    assert.equal(slot.container.textContent, "other:nextAction:true,parent:nextAction:true");
  });

  it("keeps a paused thread waiting while its hidden advisor runs", async () => {
    let advisor = { ...review("advisor"), originPluginId: "scott-advisor" };
    const { slot, change } = await mountReviews(async (args) =>
      args?.originPluginId === "scott-advisor" ? [advisor] : [],
    );
    assert.equal(slot.container.textContent, "other:nextAction:true,parent:waiting:false");
    advisor = { ...advisor, status: "idle" };
    await change();
    assert.equal(slot.container.textContent, "other:nextAction:true,parent:nextAction:true");
  });

  it("keeps a command snoozed until a hidden review starts", async () => {
    let reviews: Reviews = [];
    const parent = thread("parent");
    parent.activity = { ...parent.activity, backgroundCommands: 1 };
    parent.indicator = "background-command";
    const { slot, change } = await mountReviews(async () => reviews, [parent], true);
    assert.equal(slot.container.textContent, "parent:snoozed:true");
    reviews = [review()];
    await change("thread-created");
    assert.equal(slot.container.textContent, "parent:waiting:false");
  });

  it("moves review activity with its parent and clears it when removed", async () => {
    let reviews = [review()];
    const { slot, change } = await mountReviews(async () => reviews);
    assert.equal(slot.container.textContent, "other:nextAction:true,parent:waiting:false");
    reviews = [{ ...review(), parentThreadId: "other" }];
    await change("parent-changed");
    assert.equal(slot.container.textContent, "parent:nextAction:true,other:waiting:false");
    reviews = [];
    await change("thread-deleted");
    assert.equal(slot.container.textContent, "other:nextAction:true,parent:nextAction:true");
  });

  it("applies a lookup that finishes after a change, then reads again", async () => {
    let resolve!: (reviews: Reviews) => void;
    let response = new Promise<Reviews>((done) => {
      resolve = done;
    });
    const { slot, change } = await mountReviews(() => response);
    response = Promise.resolve([review("review", "idle")]);
    await change();
    // Lookups never overlap, so the one that just finished is the newest.
    await act(async () => resolve([review()]));
    assert.equal(slot.container.textContent, "other:nextAction:true,parent:waiting:false");
    await act(async () => {
      vi.advanceTimersByTime(250);
    });
    assert.equal(slot.container.textContent, "other:nextAction:true,parent:nextAction:true");
    response = Promise.resolve([review()]);
    await change();
    assert.equal(slot.container.textContent, "other:nextAction:true,parent:waiting:false");
  });

  it("reads at least once a second through a steady stream of changes", async () => {
    let calls = 0;
    const { signal } = await mountReviews(async () => {
      calls += 1;
      return [];
    });
    assert.equal(calls, 3);
    for (let tick = 0; tick < 5; tick++) {
      await act(async () => signal());
      await act(async () => {
        vi.advanceTimersByTime(200);
      });
    }
    assert.equal(calls, 6);
  });

  it("preserves Waiting across a read failure and retries completion", async () => {
    let response = () => Promise.resolve([review()]);
    const { slot, change } = await mountReviews(() => response());
    response = () => Promise.reject(new Error("offline"));
    await change();
    assert.equal(slot.container.textContent, "other:nextAction:true,parent:waiting:false");
    response = () => Promise.resolve([review("review", "idle")]);
    await act(async () => {
      vi.advanceTimersByTime(1000);
    });
    assert.equal(slot.container.textContent, "other:nextAction:true,parent:nextAction:true");
  });

  it("reconciles missed completion after reconnect", async () => {
    let reviews = [review()];
    let calls = 0;
    const { slot } = await mountReviews(async () => {
      calls += 1;
      return reviews;
    });
    assert.equal(slot.container.textContent, "other:nextAction:true,parent:waiting:false");
    await slot.behavior.setRealtimeConnectionState("reconnecting");
    reviews = [];
    await slot.behavior.setRealtimeConnectionState("connected");
    await act(async () => {
      vi.advanceTimersByTime(250);
    });
    assert.equal(slot.container.textContent, "other:nextAction:true,parent:nextAction:true");
    slot.lifecycle.unmount();
    const before = calls;
    await act(async () => {
      vi.advanceTimersByTime(60_000);
    });
    assert.equal(calls, before);
  });

  it("cancels a scheduled retry and its lookup signal on unmount", async () => {
    let fail = false;
    let calls = 0;
    let signal: AbortSignal | undefined;
    const { slot, change } = await mountReviews(async (args) => {
      calls += 1;
      signal = args?.signal;
      if (fail) throw new Error("offline");
      return [review()];
    });
    assert.equal(slot.container.textContent, "other:nextAction:true,parent:waiting:false");
    fail = true;
    await change();
    assert.equal(signal?.aborted, false);
    slot.lifecycle.unmount();
    assert.equal(signal?.aborted, true);
    // The retry that was due never runs.
    const before = calls;
    await act(async () => {
      vi.advanceTimersByTime(60_000);
    });
    assert.equal(calls, before);
  });
});

type Answer = "ok" | "refused" | "throws";

/**
 * Snoozes "child", then "parent" (the child's family) or "other", answering
 * each later snooze in turn from `answers`, with the child's Undo clicked
 * before or after them. The child's own snooze is held until every click
 * is in, so the Undo waits in the queue.
 */
async function undoAgainstLaterSnoozes({
  next,
  answers,
  undoFirst,
}: {
  next: "parent" | "other";
  answers: Answer[];
  undoFirst: boolean;
}) {
  // Distinct wake times keep each toast's title, and its Undo, apart.
  const childUntil = snoozeUntilTomorrow(new Date());
  const nextUntil = childUntil + 86_400_000;
  const child = { ...thread("child"), parentThreadId: "parent" };
  const threads = [thread("parent"), child, thread("other")];
  const pending = deferred();
  const queued = [...answers];
  let rows: ThreadLifecycleRow[] = [];
  function FamilyProbe() {
    const lifecycle = useLifecycle(threads);
    return createElement(
      Fragment,
      null,
      createElement("span", { role: "status" }, lifecycle.shelfFor(child)),
      createElement(
        "button",
        { type: "button", onClick: () => lifecycle.snooze("child", childUntil) },
        "Snooze child",
      ),
      createElement(
        "button",
        { type: "button", onClick: () => lifecycle.snooze(next, nextUntil) },
        "Snooze next",
      ),
      createElement(Toaster),
    );
  }

  const slot = renderSlot(
    { component: FamilyProbe },
    {},
    {
      rpc: {
        listLifecycle: () => ({ rows }),
        snooze: async ({ threadId, snoozedUntil }: { threadId: string; snoozedUntil: number }) => {
          if (threadId === "child") await pending.promise;
          else {
            const answer = queued.shift();
            if (answer === "throws") throw new Error("Network down");
            if (answer === "refused") return { ok: false, reason: "Refused", rows };
          }
          const family = threadId === "parent" ? ["parent", "child"] : [threadId];
          rows = [
            ...rows.filter((row) => !family.includes(row.threadId)),
            ...family.map((id) => ({ threadId: id, snoozedUntil, snoozedAt: Date.now() })),
          ];
          return { ok: true, rows };
        },
        unsnooze: ({ threadId }: { threadId: string }) => {
          rows = rows.filter((row) => row.threadId !== threadId);
          return { ok: true, rows };
        },
      } as never,
    },
  );
  const childToastTitle = `Snoozed until ${formatWakeTime(childUntil, new Date())}`;
  const clickChildUndo = () => {
    const toast = Array.from(document.querySelectorAll("[data-sonner-toast]")).find(
      (element) =>
        element.querySelector("[data-title]")?.textContent?.replace(/\s/gu, " ") ===
        childToastTitle,
    );
    assert.ok(toast, "the child's toast is open");
    fireEvent.click(within(toast as HTMLElement).getByRole("button", { name: "Undo" }));
  };
  await flush();
  fireEvent.click(slot.getByRole("button", { name: "Snooze child" }));
  await settle();
  if (undoFirst) clickChildUndo();
  for (const _ of answers) {
    fireEvent.click(slot.getByRole("button", { name: "Snooze next" }));
    await settle();
  }
  if (!undoFirst) clickChildUndo();
  pending.resolve();
  for (let round = 0; round < answers.length + 2; round++) await settle();
  await slot.behavior.experimental_invalidateRpc(["lifecycle"]);
  await flush();
  return {
    calls: slot.inspection.rpcCalls
      .filter(({ method }) => method !== "listLifecycle")
      .map(({ method, input }) => [method, (input as { threadId: string }).threadId]),
    child: slot.getByRole("status").textContent,
  };
}

describe("useLifecycle snooze toast", () => {
  const toastUndo = () => screen.queryByRole("button", { name: "Undo" });

  // Sonner holds a hovered toast open; its Undo goes once the window ends.
  it("closes a hovered toast when its Undo window ends", async () => {
    const until = snoozeUntilTomorrow(new Date());
    const slot = mountSnooze(until);
    await flush();
    fireEvent.click(slot.getByRole("button", { name: "Snooze" }));
    await settle();
    const toaster = document.querySelector("[data-sonner-toaster]");
    assert.ok(toaster);
    fireEvent.mouseEnter(toaster);
    await act(async () => {
      vi.advanceTimersByTime(SNOOZE_TOAST_MS + 1_000);
    });
    assert.ok(toastUndo(), "a hovered toast stays past its duration");
    await act(async () => {
      vi.advanceTimersByTime(UNDO_WINDOW_MS - SNOOZE_TOAST_MS);
    });
    await settle();
    await act(async () => {
      vi.advanceTimersByTime(1_000);
    });
    assert.equal(toastUndo(), null);
    assert.deepEqual(toastTitles(), []);
  });

  function mountReSnooze(until: number) {
    const pending = deferred();
    let calls = 0;
    const slot = renderSlot(
      { component: SnoozeProbe },
      { until },
      {
        rpc: {
          listLifecycle: () => ({ rows: [] }),
          snooze: async () => {
            if (++calls > 1) {
              return {
                ok: true,
                rows: [{ threadId: "t", snoozedUntil: until, snoozedAt: Date.now() }],
              };
            }
            await pending.promise;
            return { ok: false, reason: "Refused", rows: [] };
          },
          unsnooze: () => ({ ok: true, rows: [] }),
        } as never,
      },
    );
    return { slot, finish: () => pending.resolve() };
  }

  it("keeps a re-snooze's toast and Undo when the earlier snooze then fails", async () => {
    const until = snoozeUntilTomorrow(new Date());
    const { slot, finish } = mountReSnooze(until);
    await flush();
    fireEvent.click(slot.getByRole("button", { name: "Snooze" }));
    await settle();
    fireEvent.click(slot.getByRole("button", { name: "Snooze" }));
    await settle();
    finish();
    await settle();
    await settle();
    assert.deepEqual(toastTitles(), ["Snoozed until tomorrow, 9:00 AM"]);
    const undo = toastUndo();
    assert.ok(undo, "the newer toast keeps its Undo");
    fireEvent.click(undo);
    await settle();
    assert.deepEqual(
      slot.inspection.rpcCalls
        .filter(({ method }) => method !== "listLifecycle")
        .map(({ method }) => method),
      ["snooze", "snooze", "unsnooze"],
    );
  });

  it("keeps a re-snooze's toast and Undo when an earlier snooze fails after its window", async () => {
    const until = snoozeUntilTomorrow(new Date());
    const { slot, finish } = mountReSnooze(until);
    await flush();
    fireEvent.click(slot.getByRole("button", { name: "Snooze" }));
    await settle();
    // The first write is still pending when its Undo window ends.
    await act(async () => {
      vi.advanceTimersByTime(UNDO_WINDOW_MS + 1);
    });
    await settle();
    fireEvent.click(slot.getByRole("button", { name: "Snooze" }));
    await settle();
    finish();
    await settle();
    await settle();
    assert.deepEqual(toastTitles(), ["Snoozed until tomorrow, 9:00 AM"]);
    const undo = toastUndo();
    assert.ok(undo, "the newer toast keeps its Undo");
    fireEvent.click(undo);
    await settle();
    assert.deepEqual(
      slot.inspection.rpcCalls
        .filter(({ method }) => method !== "listLifecycle")
        .map(({ method }) => method),
      ["snooze", "snooze", "unsnooze"],
    );
  });
});

/** Two buttons over one hook: both threads at once, and the first alone. */
function SeveralProbe({ until }: { until: number }) {
  const lifecycle = useLifecycle([thread("t"), thread("u")]);
  const [failed, setFailed] = useState("");
  const several = async (ids: string[]) => {
    const answer = await lifecycle.snoozeSeveral(ids, until);
    setFailed((current) => `${current}[${answer.failed.join(",")}]`);
  };
  return createElement(
    Fragment,
    null,
    createElement("button", { onClick: () => several(["t", "u"]) }, "Both"),
    createElement("button", { onClick: () => several(["t"]) }, "First of several"),
    createElement("button", { onClick: () => lifecycle.snooze("t", until) }, "First"),
    createElement("output", null, failed),
    createElement(Toaster),
  );
}

describe("snoozing several", () => {
  /** The first batch's writes wait, then are refused; every later one parks. */
  function mountSeveral(until: number, refused: number) {
    const pending = deferred();
    let calls = 0;
    const slot = renderSlot(
      { component: SeveralProbe },
      { until },
      {
        rpc: {
          listLifecycle: () => ({ rows: [] }),
          snooze: async ({ threadId }: { threadId: string }) => {
            if (++calls <= refused) {
              await pending.promise;
              return { ok: false, reason: "Refused", rows: [] };
            }
            return {
              ok: true,
              rows: [{ threadId, snoozedUntil: until, snoozedAt: Date.now() }],
            };
          },
          unsnooze: () => ({ ok: true, rows: [] }),
        } as never,
      },
    );
    const click = async (name: string) => {
      fireEvent.click(slot.getByRole("button", { name }));
      await settle();
    };
    return { slot, click, finish: () => pending.resolve() };
  }

  for (const [older, newer, refused, title] of [
    ["Both", "Both", 2, "Snoozed 2 threads"],
    ["First of several", "First", 1, "Snoozed until tomorrow, 9:00 AM"],
  ] as const) {
    it(`leaves the toast of a newer snooze alone (${older}, then ${newer})`, async () => {
      const { slot, click, finish } = mountSeveral(snoozeUntilTomorrow(new Date()), refused);
      await flush();
      await click(older);
      await click(newer);
      finish();
      for (let turn = 0; turn < 4; turn += 1) await settle();
      assert.deepEqual(toastTitles(), [title]);
      assert.ok(screen.queryByRole("button", { name: "Undo" }), "it keeps its Undo");
      assert.match(slot.container.querySelector("output")!.textContent!, /^\[\]/);
    });
  }

  it("answers with the threads it could not park, and says how many it did", async () => {
    const { slot, click, finish } = mountSeveral(snoozeUntilTomorrow(new Date()), 1);
    await flush();
    await click("Both");
    finish();
    for (let turn = 0; turn < 4; turn += 1) await settle();
    assert.equal(slot.container.querySelector("output")!.textContent, "[t]");
    assert.deepEqual(toastTitles(), ["Snoozed 1 thread"]);
  });
});

/** The stored rows after parking the family until `until`. */
function familyRows(until: number): ThreadLifecycleRow[] {
  return ["t", "child"].map((threadId) => ({
    threadId,
    snoozedAt: Date.now(),
    snoozedUntil: until,
  }));
}

function EditableProbe({ attentionAt = 100 }: { attentionAt?: number }) {
  const subjects = [
    { ...thread("t"), latestAttentionAt: attentionAt },
    { ...thread("child"), parentThreadId: "t" },
  ];
  const lifecycle = useLifecycle(subjects);
  return createElement(
    Fragment,
    null,
    createElement("output", null, subjects.map((subject) => lifecycle.shelfFor(subject)).join(",")),
    createElement(
      "button",
      // oxlint-disable-next-line react/purity -- Date.now runs in the click handler, not during render
      { onClick: () => lifecycle.snooze("t", Date.now() + 60_000) },
      "Park",
    ),
    createElement("button", { onClick: () => lifecycle.unsnooze("t") }, "Wake"),
  );
}

function mountEditable(rpc: Record<string, unknown>, props: { attentionAt?: number } = {}) {
  return renderSlot({ component: EditableProbe }, props, { rpc: rpc as never });
}

describe("useLifecycle", () => {
  it("parks a whole family before the write resolves and rolls back a failed write", async () => {
    const pending = deferred();
    const slot = mountEditable({
      listLifecycle: () => ({ rows: [] }),
      snooze: () => pending.promise,
    });
    await flush();
    fireEvent.click(slot.getByRole("button", { name: "Park" }));
    assert.equal(slot.getByRole("status").textContent, "snoozed,snoozed");
    await act(async () => pending.reject(new Error("offline")));
    assert.equal(slot.getByRole("status").textContent, "active,active");
  });

  it("wakes a family before the write resolves and restores it on failure", async () => {
    const pending = deferred();
    const slot = mountEditable({
      listLifecycle: () => ({ rows: familyRows(Date.now() + 60_000) }),
      unsnooze: () => pending.promise,
    });
    await flush();
    fireEvent.click(slot.getByRole("button", { name: "Wake" }));
    assert.equal(slot.getByRole("status").textContent, "active,active");
    await act(async () => pending.reject(new Error("offline")));
    assert.equal(slot.getByRole("status").textContent, "snoozed,snoozed");
  });

  // Separate requests can arrive out of order, so the Undo waits for its
  // snooze to answer; it still draws on the click.
  it("draws a fast Undo at once and sends it after the snooze answers", async () => {
    const pending = deferred<{ ok: boolean; rows: ThreadLifecycleRow[] }>();
    const calls: string[] = [];
    const slot = mountEditable({
      listLifecycle: () => ({ rows: [] }),
      snooze: () => {
        calls.push("park");
        return pending.promise;
      },
      unsnooze: () => {
        calls.push("wake");
        return { ok: true, rows: [] };
      },
    });
    await flush();
    fireEvent.click(slot.getByRole("button", { name: "Park" }));
    fireEvent.click(slot.getByRole("button", { name: "Wake" }));
    await flush();
    assert.equal(slot.getByRole("status").textContent, "active,active");
    assert.deepEqual(calls, ["park"]);
    await act(async () => pending.resolve({ ok: true, rows: familyRows(Date.now() + 60_000) }));
    await flush();
    assert.deepEqual(calls, ["park", "wake"]);
    assert.equal(slot.getByRole("status").textContent, "active,active");
  });

  // bb has nothing to predict on before the first read lands.
  it("parks a family clicked before the first read lands and keeps it once the write answers", async () => {
    const write = deferred<{ ok: boolean; rows: ThreadLifecycleRow[] }>();
    const slot = mountEditable({
      listLifecycle: () => new Promise(() => {}),
      snooze: () => write.promise,
    });
    await flush();
    fireEvent.click(slot.getByRole("button", { name: "Park" }));
    assert.equal(slot.getByRole("status").textContent, "snoozed,snoozed");
    await flush();
    await act(async () => write.resolve({ ok: true, rows: familyRows(Date.now() + 60_000) }));
    await flush();
    assert.equal(slot.getByRole("status").textContent, "snoozed,snoozed");
  });

  it("keeps a saved park on screen when the first read then fails", async () => {
    const read = deferred();
    const slot = mountEditable({
      listLifecycle: () => read.promise,
      snooze: () => ({ ok: true, rows: familyRows(Date.now() + 60_000) }),
    });
    await flush();
    fireEvent.click(slot.getByRole("button", { name: "Park" }));
    await flush();
    assert.equal(slot.getByRole("status").textContent, "snoozed,snoozed");
    await act(async () => read.reject(new Error("offline")));
    await flush();
    assert.equal(slot.getByRole("status").textContent, "snoozed,snoozed");
  });

  it("drops a park clicked before the first read lands when its write fails", async () => {
    const write = deferred();
    const slot = mountEditable({
      listLifecycle: () => new Promise(() => {}),
      snooze: () => write.promise,
    });
    await flush();
    fireEvent.click(slot.getByRole("button", { name: "Park" }));
    assert.equal(slot.getByRole("status").textContent, "snoozed,snoozed");
    await flush();
    await act(async () => write.reject(new Error("offline")));
    await flush();
    assert.equal(slot.getByRole("status").textContent, "active,active");
  });

  it("parks a family whose latest attention is ahead of the browser clock", async () => {
    // bb stamps attention on the server's clock, which may run ahead of this one.
    const slot = mountEditable(
      {
        listLifecycle: () => ({ rows: [] }),
        snooze: () => new Promise(() => {}),
      },
      { attentionAt: Date.now() + 5_000 },
    );
    await flush();
    fireEvent.click(slot.getByRole("button", { name: "Park" }));
    assert.equal(slot.getByRole("status").textContent, "snoozed,snoozed");
  });

  it("keeps a snooze drawn over a re-read that started before it", async () => {
    let reads = 0;
    let stored: ThreadLifecycleRow[] = [];
    const secondRead = deferred<{ rows: ThreadLifecycleRow[] }>();
    const slot = mountEditable({
      listLifecycle: () => {
        reads += 1;
        return reads === 2 ? secondRead.promise : { rows: stored };
      },
      snooze: () => {
        stored = familyRows(Date.now() + 60_000);
        return { ok: true, rows: stored };
      },
    });
    await flush();
    const staleRefresh = slot.behavior.experimental_invalidateRpc(["lifecycle"]);
    await flush();
    assert.equal(reads, 2);
    fireEvent.click(slot.getByRole("button", { name: "Park" }));
    await flush();
    assert.equal(slot.getByRole("status").textContent, "snoozed,snoozed");
    // The stale answer is dropped. The backend's invalidation for the write
    // lands after it and reads again.
    await act(async () => secondRead.resolve({ rows: [] }));
    await staleRefresh;
    await flush();
    assert.equal(slot.getByRole("status").textContent, "snoozed,snoozed");
    await slot.behavior.experimental_invalidateRpc(["lifecycle"]);
    await flush();
    assert.equal(reads, 3);
    assert.equal(slot.getByRole("status").textContent, "snoozed,snoozed");
  });

  it("ends on a newer read when an older write answers late", async () => {
    // This window parks the family and its answer is slow. Meanwhile another
    // window wakes it, and this window's re-read already shows the wake.
    let stored: ThreadLifecycleRow[] = [];
    const write = deferred<{ ok: boolean; rows: ThreadLifecycleRow[] }>();
    const slot = mountEditable({
      listLifecycle: () => ({ rows: stored }),
      snooze: () => write.promise,
    });
    await flush();
    fireEvent.click(slot.getByRole("button", { name: "Park" }));
    await flush();
    const parked = familyRows(Date.now() + 60_000);
    stored = [];
    await slot.behavior.experimental_invalidateRpc(["lifecycle"]);
    await flush();
    assert.equal(slot.getByRole("status").textContent, "snoozed,snoozed");
    // The answer is the snapshot from when the park ran, before the wake.
    // The backend invalidates the read with its write, as it always does.
    await act(async () => write.resolve({ ok: true, rows: parked }));
    await slot.behavior.experimental_invalidateRpc(["lifecycle"]);
    await flush();
    assert.equal(slot.getByRole("status").textContent, "active,active");
  });

  it("keeps the shelves when a refresh fails", async () => {
    let fail = false;
    const slot = mountEditable({
      listLifecycle: () => {
        if (fail) throw new Error("offline");
        return { rows: familyRows(Date.now() + 60_000) };
      },
    });
    await flush();
    assert.equal(slot.getByRole("status").textContent, "snoozed,snoozed");
    fail = true;
    await slot.behavior.experimental_invalidateRpc(["lifecycle"]);
    await flush();
    assert.equal(slot.getByRole("status").textContent, "snoozed,snoozed");
  });

  // Most refreshes re-read a list that has not changed. Keeping the same
  // answer is what stops each of those from re-partitioning the sidebar.
  it("keeps its classification when a refresh changes nothing", async () => {
    const seen: LifecycleApi[] = [];
    const rows = familyRows(Date.now() + 60_000);
    function IdentityProbe() {
      seen.push(useLifecycle([thread("t")]));
      return null;
    }
    const slot = renderSlot(
      { component: IdentityProbe },
      {},
      { rpc: { listLifecycle: () => ({ rows }) } as never },
    );
    await flush();
    const settled = seen.at(-1);
    await slot.behavior.experimental_invalidateRpc(["lifecycle"]);
    await flush();
    assert.equal(seen.at(-1), settled);
  });

  it("wakes a snooze that already elapsed when its row arrives on a stale clock", async () => {
    const mountedAt = Date.now();
    let rows: ThreadLifecycleRow[] = [];
    const slot = mount(() => rows);
    await flush();
    assert.equal(slot.container.textContent, "active");

    // Nothing is snoozed, so no timer ever armed: the rendered clock is
    // still the mount-time one while the wall clock runs ahead.
    vi.advanceTimersByTime(30_000);
    // bb's query cache keeps timers of its own.
    const cacheTimers = vi.getTimerCount();

    // Another window parked this thread at t+5s for a t+20s wake. The
    // refresh arrives at t+30s: past the wake in wall-clock terms, yet
    // still ahead of the rendered clock.
    rows = [{ threadId: "t", snoozedUntil: mountedAt + 20_000, snoozedAt: mountedAt + 5_000 }];
    await slot.behavior.experimental_invalidateRpc(["lifecycle"]);
    await flush();
    assert.equal(slot.container.textContent, "active");
    assert.equal(vi.getTimerCount(), cacheTimers);
  });

  it("still arms a timer for a wake that is ahead of the wall clock", async () => {
    const mountedAt = Date.now();
    let rows: ThreadLifecycleRow[] = [];
    const slot = mount(() => rows);
    await flush();

    rows = [{ threadId: "t", snoozedUntil: mountedAt + 10_000, snoozedAt: mountedAt }];
    await slot.behavior.experimental_invalidateRpc(["lifecycle"]);
    await flush();
    assert.equal(slot.container.textContent, "snoozed");

    await act(async () => {
      vi.advanceTimersByTime(10_100);
    });
    assert.equal(slot.container.textContent, "active");
  });

  it("confirms a snooze with its wake time and undoes it from the toast", async () => {
    const until = snoozeUntilTomorrow(new Date());
    const slot = mountSnooze(until);
    await flush();
    fireEvent.click(slot.getByRole("button", { name: "Snooze" }));
    await settle();
    // A second press replaces the toast rather than stacking another.
    fireEvent.click(slot.getByRole("button", { name: "Snooze" }));
    await settle();
    assert.deepEqual(toastTitles(), ["Snoozed until tomorrow, 9:00 AM"]);

    fireEvent.click(screen.getByRole("button", { name: "Undo" }));
    await settle();
    assert.deepEqual(
      slot.inspection.rpcCalls
        .filter(({ method }) => method !== "listLifecycle")
        .map(({ method, input }) => [method, input]),
      [
        ["snooze", { threadId: "t", snoozedUntil: until }],
        ["snooze", { threadId: "t", snoozedUntil: until }],
        ["unsnooze", { threadId: "t" }],
      ],
    );
  });

  it.each([true, false])("handles early Undo after snooze returns ok=%s", async (ok) => {
    const until = snoozeUntilTomorrow(new Date());
    const child = { ...thread("child"), parentThreadId: "t" };
    const childSnooze = { threadId: child.id, snoozedUntil: until, snoozedAt: Date.now() };
    const pending = deferred();
    function FamilyProbe() {
      const lifecycle = useLifecycle([thread("t"), child]);
      return createElement(
        Fragment,
        null,
        createElement("span", { role: "status" }, lifecycle.shelfFor(child)),
        createElement(
          "button",
          { type: "button", onClick: () => lifecycle.snooze("t", until) },
          "Snooze",
        ),
        createElement(Toaster),
      );
    }

    const slot = renderSlot(
      { component: FamilyProbe },
      {},
      {
        rpc: {
          listLifecycle: () => ({ rows: [childSnooze] }),
          snooze: async () => {
            await pending.promise;
            return ok
              ? { ok: true, rows: [childSnooze] }
              : { ok: false, reason: "Couldn’t look up the thread origin", rows: [childSnooze] };
          },
          unsnooze: () => ({ ok: true, rows: [] }),
        } as never,
      },
    );
    const wakeCalls = () => slot.inspection.rpcCalls.filter(({ method }) => method === "unsnooze");
    await flush();
    fireEvent.click(slot.getByRole("button", { name: "Snooze" }));
    await settle();

    fireEvent.click(screen.getByRole("button", { name: "Undo" }));
    await settle();
    assert.equal(wakeCalls().length, 0);

    pending.resolve();
    await settle();
    assert.equal(wakeCalls().length, ok ? 1 : 0);
    if (!ok) {
      assert.equal(slot.getByRole("status").textContent, "snoozed");
      assert.deepEqual(toastTitles(), ["Couldn’t look up the thread origin"]);
    }
  });

  // Writes go out in click order, so an Undo clicked first wakes the child
  // before the later snooze, which then decides where the child ends up.
  it.each([
    ["parent", "ok", "snoozed"],
    ["parent", "refused", "active"],
    ["parent", "throws", "active"],
    ["other", "ok", "active"],
  ] as const)(
    "sends an Undo clicked before snoozing %s (%s) ahead of it",
    async (next, answer, child) => {
      const result = await undoAgainstLaterSnoozes({ next, answers: [answer], undoFirst: true });
      assert.deepEqual(result.calls, [
        ["snooze", "child"],
        ["unsnooze", "child"],
        ["snooze", next],
      ]);
      assert.equal(result.child, child);
    },
  );

  // An Undo clicked after a later snooze of the family yields to it only
  // when that snooze wrote.
  it.each([
    ["ok", ["ok"], false],
    ["refused", ["refused"], true],
    ["throws", ["throws"], true],
    ["refused, then ok", ["refused", "ok"], false],
  ] as const)(
    "weighs an Undo clicked after a parent snooze that answers %s",
    async (_label, answers, wakes) => {
      const result = await undoAgainstLaterSnoozes({
        next: "parent",
        answers: [...answers],
        undoFirst: false,
      });
      assert.deepEqual(result.calls, [
        ["snooze", "child"],
        ...answers.map(() => ["snooze", "parent"]),
        ...(wakes ? [["unsnooze", "child"]] : []),
      ]);
      assert.equal(result.child, wakes ? "active" : "snoozed");
    },
  );

  // A refused snooze (a Captain stays open) writes nothing: the toast says
  // why, with no Undo, and the thread stays on the active shelf.
  it("rolls back a refused snooze and shows the reason", async () => {
    const until = snoozeUntilTomorrow(new Date());
    function RefusedProbe() {
      const lifecycle = useLifecycle([thread("t")]);
      return createElement(
        Fragment,
        null,
        createElement("span", { role: "status" }, lifecycle.shelfFor(thread("t"))),
        createElement(
          "button",
          {
            type: "button",
            onClick: () => lifecycle.snooze("t", until),
          },
          "Snooze",
        ),
        createElement(Toaster),
      );
    }
    const slot = renderSlot(
      { component: RefusedProbe },
      {},
      {
        rpc: {
          listLifecycle: () => ({ rows: [] }),
          snooze: () => ({ ok: false, reason: "Captain threads stay open", rows: [] }),
          unsnooze: () => ({ ok: true, rows: [] }),
        } as never,
      },
    );
    await flush();
    fireEvent.click(slot.getByRole("button", { name: "Snooze" }));
    await settle();
    await flush();
    assert.deepEqual(toastTitles(), ["Captain threads stay open"]);
    assert.equal(screen.queryByRole("button", { name: "Undo" }), null);
    // The backend invalidates the read with its refusal, which releases the
    // prediction.
    await slot.behavior.experimental_invalidateRpc(["lifecycle"]);
    await flush();
    assert.equal(slot.getByRole("status").textContent, "active");
  });
});
