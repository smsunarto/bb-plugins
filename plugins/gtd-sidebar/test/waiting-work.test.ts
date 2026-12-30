// What bb's queue and the hidden workers say a thread waits for. How the list
// draws it is in held-list.test.ts.
import assert from "node:assert/strict";
import { describe, it } from "vite-plus/test";
import { holdThread } from "../lib/inbox.ts";
import { heldReason } from "../lib/held.ts";
import { isThreadWorking, resolveShelf } from "../lib/lifecycle.ts";
import { buildInboxTree, visibleInboxRows } from "../lib/inbox-tree.ts";
import { groupRowsByProject } from "../lib/project-groups.ts";
import { computeCustomGroupUrgency } from "../lib/thread-groups.ts";
import {
  CLAIM_MS,
  createTurnMemory,
  queuedTurns,
  readWorkers,
  waitingWork,
  WORKER_PAGE_SIZE,
} from "../lib/waiting-work.ts";
import {
  heldMessage,
  makeSidebarThread as thread,
  message,
  notice,
  SLOTS,
  worker,
} from "./helpers.ts";

const held = heldMessage;
const RETRY = {
  kind: "retry",
  attempt: 2,
  reason: "Rate limited",
  retryOfTurnRequestId: "creq_1",
} as const;
const work = (workers: object[], queue: object[]) =>
  Object.fromEntries(waitingWork(workers as never, queuedTurns(queue as never)));

describe("the messages in bb's queue", () => {
  it("count as held only while bb's concurrency limit holds them", () => {
    const others: Parameters<typeof message>[1][] = [
      { waitingOn: null },
      { waitingOn: { kind: "time" }, sendAt: 9 },
      { waitingOn: { kind: "thread-busy" } },
      { waitingOn: { kind: "host-offline", hostName: "laptop" } },
      { waitingOn: { kind: "interaction" } },
      { waitingOn: { kind: "plugin", pluginId: "provider-retry", reason: SLOTS } },
      // A turn that failed to go out needs the user, whatever it waited on.
      held("x", { failureReason: "The machine is gone." }),
      // One for later keeps the reason it had when it was made.
      held("x", { sendAt: 9 }),
      held("x", { sendAt: 9, payload: RETRY }),
    ];
    assert.deepEqual(
      work(
        [],
        others.map((row, i) => message(`t${i}`, row)),
      ),
      {},
    );
    assert.deepEqual(work([], [held("a")]), { a: { workers: 0, held: SLOTS } });
  });

  it("hold a retry and bb's own notice like any other message", () => {
    const retry = held("a", { payload: RETRY });
    assert.deepEqual(work([], [retry, notice("b", "w", "failed", held("b").waitingOn)]), {
      a: { workers: 0, held: SLOTS },
      b: { workers: 0, held: SLOTS },
    });
  });
});

describe("a hidden worker", () => {
  const owned = { workers: 1 };
  it("keeps its thread waiting while it works", () => {
    for (const status of ["starting", "active", "stopping"])
      assert.deepEqual(work([worker("w", status)], []), { parent: owned });
    for (const status of ["idle", "error"]) assert.deepEqual(work([worker("w", status)], []), {});
  });

  it("that never started is not at work, whatever became of its first message", () => {
    const never = [worker("w", "pending")];
    for (const queue of [
      [],
      [held("w", { failureReason: "No such model" })],
      [message("w", { waitingOn: { kind: "host-offline", hostName: "laptop" } })],
    ])
      assert.deepEqual(work(never, queue), {});
  });

  it("gives one answer, whatever order bb lists things in", () => {
    const workers = [worker("w1", "pending"), worker("w2", "idle"), worker("w3", "active")];
    const queue = [
      held("w1", { waitingOn: { kind: "plugin", pluginId: "concurrency-limit", reason: "one" } }),
      held("w2", { waitingOn: { kind: "plugin", pluginId: "concurrency-limit", reason: "two" } }),
      held("z"),
      held("a"),
    ];
    const text = (workers: object[], queue: object[]) => JSON.stringify(work(workers, queue));
    const answer = text(workers, queue);
    assert.equal(answer, text([...workers].reverse(), [...queue].reverse()));
    // A hidden worker has no row of its own.
    assert.deepEqual(Object.keys(JSON.parse(answer)), ["a", "parent", "z"]);
  });

  it("holds its thread while the limit holds it, in its first turn or a later one", () => {
    for (const status of ["pending", "idle", "error"])
      assert.deepEqual(work([worker("w", status)], [held("w")]).parent, {
        workers: 0,
        held: SLOTS,
      });
    // A message behind a running turn is not what the thread waits for.
    assert.deepEqual(work([worker("w", "active")], [held("w")]).parent, owned);
    const arena = { parentThreadId: null, lifecycleOwnerThreadId: "parent" };
    assert.deepEqual(work([worker("w", "pending", arena)], [held("w")]).parent, {
      workers: 0,
      held: SLOTS,
    });
  });

  it("counts as running beside one that is held", () => {
    const both = [worker("held", "pending"), worker("runs", "active")];
    for (const workers of [both, [...both].reverse()])
      assert.deepEqual(work(workers, [held("held")]).parent, { workers: 1, held: SLOTS });
  });

  it("keeps its thread waiting while its finished work is on the way, and not once it failed", () => {
    const done = worker("w", "idle");
    for (const waitingOn of [null, { kind: "time" }] as const)
      assert.deepEqual(work([done], [notice("parent", "w", "completed", waitingOn)]), {
        parent: owned,
      });
    for (const status of ["failed", "interrupted"] as const)
      assert.deepEqual(work([done], [notice("parent", "w", status)]), {});
    // Other work's news is no reason to wait, nor is news that waits for a machine.
    assert.deepEqual(work([done], [notice("parent", "visible-child", "completed")]), {});
    const offline = { kind: "host-offline", hostName: "laptop" } as const;
    assert.deepEqual(work([done], [notice("parent", "w", "completed", offline)]), {});
    assert.deepEqual(work([done], [notice("parent", "w", "completed", held("parent").waitingOn)]), {
      parent: { workers: 0, held: SLOTS },
    });
  });
});

describe("the list of hidden workers", () => {
  it("ends with the lookup it is for, even when bb answers after all", async () => {
    const stop = new AbortController();
    let pages = 0;
    const list = async () => {
      pages += 1;
      stop.abort();
      return Array.from({ length: WORKER_PAGE_SIZE }, (_, i) => worker(`w${i}`, "idle"));
    };
    await assert.rejects(readWorkers({ threads: { list } } as never, stop.signal), {
      name: "AbortError",
    });
    assert.equal(pages, 3);
  });
});

describe("a message bb takes out of its list", () => {
  /** Reads the queue, and the workers when given; says whose turns still wait, and whether to look again. */
  const reads = (memory = createTurnMemory()) => ({
    started: memory.started,
    turns: memory.turns,
    read(queue: ReturnType<typeof message>[], now: number, workers?: object[]) {
      if (workers) memory.sawWorkers(workers as never, now);
      const unsure = memory.sawQueue(queue, now);
      return [memory.turns().map(({ threadId }) => threadId), unsure];
    },
  });
  it("still counts while bb asks the limit again or starts the turn, and then no more", () => {
    const { read } = reads();
    const row = held("a");
    assert.deepEqual(read([row], 0), [["a"], false]);
    assert.deepEqual(read([], 1_000), [["a"], true]);
    // Back in line: the next claim starts over.
    assert.deepEqual(read([row], 2_000), [["a"], false]);
    assert.deepEqual(read([], 2_400), [["a"], true]);
    assert.deepEqual(read([], 2_400 + CLAIM_MS - 1), [["a"], true]);
    assert.deepEqual(read([], 2_400 + CLAIM_MS), [[], false]);
  });

  it("stops counting at once when it is listed with another wait", () => {
    const { read } = reads();
    read([held("a")], 0);
    assert.deepEqual(read([message("a", { waitingOn: { kind: "time" }, sendAt: 9 })], 1)[0], []);
  });

  it("stops counting at once when its turn started, and one behind that turn still counts", () => {
    const { read, started, turns } = reads();
    read([held("a"), held("w")], 0);
    assert.equal(started("other"), false);
    assert.equal(started("a"), true);
    assert.deepEqual(read([], 1, [worker("w", "pending")])[0], ["w"]);
    assert.deepEqual(read([], 2, [worker("w", "active")])[0], []);
    // Nothing changed in the queue, so the turn is another message's.
    read([held("a")], 3);
    started("a");
    assert.deepEqual(
      turns().map(({ threadId }) => threadId),
      ["a"],
    );
    started("a", true);
    assert.deepEqual(turns(), []);
    assert.deepEqual(read([held("a")], 4)[0], ["a"]);
    assert.deepEqual(read([], 5)[0], ["a"]);
  });

  it("forgets a worker bb no longer lists", () => {
    const { read } = reads();
    const reports = { parentNotifications: "auto" };
    read([], 0, [worker("w", "active", reports)]);
    read([], 1, []);
    // Back from the archive, it has no news to bring.
    assert.deepEqual(read([], 2, [worker("w", "idle", reports)]), [[], false]);
  });
});

describe("a held thread", () => {
  const hold = (overrides = {}, id = "a") => holdThread(thread({ id, ...overrides }), SLOTS);
  const place = (threads: ReturnType<typeof thread>[], sort = {}, lifecycle = "active") =>
    Object.fromEntries(
      buildInboxTree(threads, () => lifecycle as never, sort).map((node) => [
        node.thread.id,
        node.shelf,
      ]),
    );

  it("stands in Waiting, whatever its last turn left", () => {
    for (const left of [
      {},
      { status: "pending", runtimeStatus: "pending" },
      { isUnread: true, indicator: "unread-success" },
      { isUnread: true, indicator: "unread-error", status: "error", runtimeStatus: "error" },
      { indicator: "draft" },
      { queuedWork: "none" },
    ]) {
      const a = hold(left);
      assert.equal(heldReason(a), SLOTS);
      assert.equal(a.indicator, "queued-waiting");
      assert.deepEqual(place([a]), { a: "waiting" });
      assert.deepEqual(place([a], { blocked: new Map([["a", { markedAt: 1 }]]) }), {
        a: "waiting",
      });
    }
  });

  it("goes by its question, or by the turn it runs, first", () => {
    const asks = hold({ hasPendingInteraction: true, indicator: "waiting-for-input" });
    assert.equal(heldReason(asks), undefined);
    assert.deepEqual(place([asks]), { a: "nextAction" });
    const runs = thread({ id: "a", indicator: "runtime", runtimeStatus: "active" });
    assert.equal(holdThread(runs, SLOTS), runs);
  });

  it("keeps its place where a running thread would", () => {
    const captainIds = new Set(["cap"]);
    const automationIds = new Set(["auto"]);
    const run = (overrides: object, id: string) =>
      thread({ id, ...overrides, indicator: "runtime", runtimeStatus: "active" });
    const threads = (state: typeof hold) => [
      state({ isPinned: true }, "pin"),
      state({ originPluginId: "captain" }, "cap"),
      state({ originPluginId: "slopcop" }, "slop"),
      state({}, "auto"),
      thread({ id: "parent" }),
      state({ parentThreadId: "parent" }, "child"),
    ];
    const held = place(threads(hold), { captainIds, automationIds });
    assert.deepEqual(held, place(threads(run as never), { captainIds, automationIds }));
    assert.deepEqual(held, {
      pin: "pinned",
      cap: "captains",
      slop: "slopcop",
      auto: "automation",
      parent: "waiting",
    });
  });

  it("comes back from Snoozed, and stays settled, as when a turn starts there", () => {
    const snooze = { threadId: "a", snoozedUntil: 100, snoozedAt: 1 };
    const shelf = (a: ReturnType<typeof thread>) =>
      resolveShelf(
        snooze,
        {
          hasPendingInteraction: a.hasPendingInteraction,
          isWorking: isThreadWorking(a),
          latestAttentionAt: 0,
        },
        50,
      );
    assert.equal(shelf(thread({ id: "a" })), "snoozed");
    assert.equal(shelf(hold()), "active");
    const runs = { indicator: "runtime", runtimeStatus: "active" } as const;
    for (const settled of [
      hold({ isArchived: true }),
      thread({ id: "a", isArchived: true, ...runs }),
    ])
      assert.deepEqual(place([settled]), { a: "settled" });
  });

  it("speaks for its folded family, under a question and over an unread reply", () => {
    const family = (sibling: object) =>
      buildInboxTree(
        [
          thread({ id: "a", isUnread: true, indicator: "unread-success" }),
          hold({ parentThreadId: "a" }, "held"),
          thread({ id: "sibling", parentThreadId: "a", ...sibling }),
        ],
        () => "active",
      )[0]!;
    assert.equal(family({}).statusThread.id, "held");
    const asks = family({ hasPendingInteraction: true });
    assert.deepEqual([asks.shelf, asks.statusThread.id], ["nextAction", "sibling"]);
  });

  it("counts as waiting, not as work for the user, in a folded header", () => {
    const rows = (threads: ReturnType<typeof thread>[]) =>
      visibleInboxRows(
        buildInboxTree(threads, () => "active"),
        new Set(threads.map(({ id }) => id)),
      );
    const unread = { isUnread: true, indicator: "unread-error" } as const;
    const count = (threads: ReturnType<typeof thread>[]) => {
      const { attentionCount, urgentCount, tone } = computeCustomGroupUrgency(rows(threads));
      return [groupRowsByProject(rows(threads))[0]!.attention, attentionCount, urgentCount, tone];
    };
    assert.deepEqual(count([thread({ id: "a", ...unread })]), [1, 1, 1, "error"]);
    assert.deepEqual(count([hold(unread)]), [0, 0, 0, "working"]);
    // A family with a held child reads the same folded and open, beside a reply for the user or not.
    const family = (root: object) => [
      thread({ id: "a", ...root }),
      hold({ ...unread, parentThreadId: "a" }, "held"),
    ];
    for (const folded of [["a"], []]) {
      const urgency = (root: object) => {
        const tree = buildInboxTree(family(root), () => "active");
        const { attentionCount, hasWorking, tone } = computeCustomGroupUrgency(
          visibleInboxRows(tree, new Set(folded)),
        );
        return [attentionCount, hasWorking, tone];
      };
      assert.deepEqual(urgency({}), [0, true, "working"]);
      assert.deepEqual(urgency({ isUnread: true }), [1, true, "attention"]);
    }
    // A Captain's own unread reply still counts beside a held crew thread.
    const captain = thread({ id: "cap", originPluginId: "captain", isUnread: true });
    assert.deepEqual(count([captain, hold({ parentThreadId: "cap" })]), [1, 1, 0, "attention"]);
  });
});
