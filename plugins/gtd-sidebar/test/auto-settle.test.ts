import assert from "node:assert/strict";
import { describe, it, vi } from "vite-plus/test";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { makeThreadResponse } from "@get-bb/plugin-sdk/testing";
import {
  EMPTY_FACET,
  failed,
  succeeded,
  threadChangeSchema,
  type CheckoutChange,
  type Problem,
  type PullRequest,
  type WorkspaceValue,
} from "../../source-control/src/core/change.ts";
import {
  abandonedFamilies,
  AUTO_SETTLE_SWEEP_INTERVAL_MS,
  createAutoSettleService,
  fetchActiveSweepThreads,
  HELD_RECHECK_MS,
  parseAutoSettleIdleDays,
  rowKeepReason,
  selectNextActionThread,
  SWEEP_DEADLINE_MS,
  type AutoSettleServiceDeps,
  type KeepContext,
  type KeepReason,
  type SweepThread,
} from "../lib/auto-settle.ts";
import { within } from "../lib/open-pull-requests.ts";
import plugin from "../server.ts";
import { heldMessage, withGtdPlugin, worker } from "./helpers.ts";
import {
  ARCHIVED_AT,
  DAY_MS,
  familyWith,
  pastWorld,
  type PastFamily,
  type PastThread,
} from "./settled-too-early.fixtures.ts";

const NOW = ARCHIVED_AT + 8 * DAY_MS;

function makeSweepThread(id: string, overrides: Partial<SweepThread> = {}): SweepThread {
  return {
    id,
    title: `Thread ${id}`,
    parentThreadId: null,
    originKind: null,
    originPluginId: null,
    pinnedAt: null,
    archivedAt: null,
    deletedAt: null,
    visibility: "visible",
    status: "idle",
    runtimeDisplayStatus: "idle",
    queuedWork: "none",
    hasPendingInteraction: false,
    isWorkingActivity: false,
    hasBackgroundCommand: false,
    createdAt: 1_000,
    updatedAt: 1_000,
    latestAttentionAt: 1_000,
    lastReadAt: 1_000,
    statusChangedAt: 1_000,
    ...overrides,
  };
}

type World = ReturnType<typeof pastWorld>;

const quietLog = { info() {}, warn() {}, error() {}, debug() {} };

/** Runs `body` with the auto-settle service of a plugin over `world`. */
async function withService(
  world: World,
  body: (service: ReturnType<typeof createAutoSettleService>) => Promise<void>,
  deps: Partial<AutoSettleServiceDeps> = {},
) {
  const bb = { sdk: world.sdk, log: quietLog } as unknown as BbPluginApi;
  await body(
    createAutoSettleService({
      bb,
      now: () => NOW,
      readConfig: async () => ({ idleDays: 7 }),
      readSnoozes: () => [],
      readAutoSettleOverrides: () => new Map(),
      readBlockedIds: () => new Set(),
      ...deps,
    }),
  );
}

/** One finished, read thread, idle for eight days, with nothing open. */
const abandoned = (overrides: Partial<PastThread> = {}): PastFamily => {
  const { threads, ...family } = familyWith({});
  return { ...family, threads: [{ ...threads[0], ...overrides }] };
};

const offline = () => {
  throw new Error("offline");
};

/** Replaces Source Control's answer to one method. */
function answer(world: World, method: string, reply: (input: unknown) => unknown) {
  const others = world.sdk.plugins.callRpc;
  world.sdk.plugins.callRpc = async (call) =>
    call.method === method ? (reply(call.input) as never) : others(call);
}

describe("auto-settle row rule", () => {
  it("wakes a parked thread with a pending interaction for Next Action", () => {
    const snooze = { threadId: "a", snoozedAt: 2000, snoozedUntil: 5000 };
    const context = {
      now: 3000,
      snoozeByThreadId: new Map([["a", snooze]]),
      automationIds: new Set<string>(),
      blockedIds: new Set<string>(),
      waitingIds: new Set<string>(),
    };
    assert.equal(selectNextActionThread([makeSweepThread("a")], context), null);
    assert.equal(
      selectNextActionThread([makeSweepThread("a", { hasPendingInteraction: true })], context),
      "a",
    );
  });

  it("skips quiet Game Studio families for Next Action but selects a pending interaction", () => {
    const context = {
      now: NOW,
      snoozeByThreadId: new Map(),
      automationIds: new Set<string>(),
      blockedIds: new Set<string>(),
      waitingIds: new Set<string>(),
    };
    const canvas = makeSweepThread("canvas", { originPluginId: "game-studio" });
    const child = makeSweepThread("child", { parentThreadId: canvas.id });
    assert.equal(selectNextActionThread([canvas, child], context), null);
    assert.equal(
      selectNextActionThread([{ ...canvas, hasPendingInteraction: true }, child], context),
      "canvas",
    );
    assert.equal(
      selectNextActionThread([canvas, { ...child, hasPendingInteraction: true }], context),
      "child",
    );
    assert.equal(
      selectNextActionThread([canvas, { ...child, originKind: "fork" }], context),
      "child",
    );
  });

  it("passes over a blocked thread for Next Action, unless it asks the user something", () => {
    const context = {
      now: 3000,
      snoozeByThreadId: new Map(),
      automationIds: new Set<string>(),
      blockedIds: new Set(["a"]),
      waitingIds: new Set<string>(),
    };
    assert.equal(selectNextActionThread([makeSweepThread("a")], context), null);
    assert.equal(
      selectNextActionThread([makeSweepThread("a", { hasPendingInteraction: true })], context),
      "a",
    );
  });

  it("passes over a blocked thread's whole family for Next Action, as the sidebar draws it", () => {
    const context = {
      now: 3000,
      snoozeByThreadId: new Map(),
      automationIds: new Set<string>(),
      blockedIds: new Set(["top"]),
      waitingIds: new Set<string>(),
    };
    const family = (leaf: Partial<SweepThread> = {}, top: Partial<SweepThread> = {}) => [
      makeSweepThread("top", top),
      makeSweepThread("child", { parentThreadId: "top" }),
      makeSweepThread("leaf", { parentThreadId: "child", ...leaf }),
    ];
    assert.equal(selectNextActionThread(family(), context), null);
    assert.equal(selectNextActionThread(family({ hasPendingInteraction: true }), context), "leaf");
    // A fork is a family of its own.
    assert.equal(selectNextActionThread(family({ originKind: "fork" }), context), "leaf");
    // A blocked subthread holds back no one else, and a loop of parents ends.
    const child = { ...context, blockedIds: new Set(["child"]) };
    assert.equal(selectNextActionThread(family(), { ...child, excludeThreadId: "top" }), "leaf");
    assert.equal(selectNextActionThread(family({}, { parentThreadId: "leaf" }), child), "leaf");
  });

  it("parses idle days from strings and numbers, treating 0 or invalid as disabled", () => {
    assert.equal(parseAutoSettleIdleDays("7"), 7);
    assert.equal(parseAutoSettleIdleDays(14), 14);
    assert.equal(parseAutoSettleIdleDays(" 3.5 "), 3.5);
    assert.equal(parseAutoSettleIdleDays("0"), 0);
    assert.equal(parseAutoSettleIdleDays("-2"), 0);
    assert.equal(parseAutoSettleIdleDays(""), 0);
    assert.equal(parseAutoSettleIdleDays("abc"), 0);
    assert.equal(parseAutoSettleIdleDays(null), 0);
  });

  const context: KeepContext = {
    now: NOW,
    idleDays: 7,
    snoozeByThreadId: new Map([
      ["snoozed", { threadId: "snoozed", snoozedAt: 1_000, snoozedUntil: NOW + DAY_MS }],
    ]),
    autoSettleBehaviorByThreadId: new Map([["never", "never"]]),
    blockedIds: new Set(["blocked"]),
    waitingIds: new Set(["held"]),
  };

  it("lets an abandoned thread through, whatever its title says", () => {
    assert.equal(rowKeepReason(makeSweepThread("a"), context), null);
    assert.equal(rowKeepReason(makeSweepThread("a", { title: "🚀 Shipped" }), context), null);
  });

  const kept: [KeepReason, Partial<SweepThread>][] = [
    ["gone", { archivedAt: 2_000 }],
    ["gone", { deletedAt: 2_000 }],
    ["hidden", { visibility: "hidden" }],
    ["pinned", { pinnedAt: 2_000 }],
    ["working", { status: "active" }],
    ["working", { runtimeDisplayStatus: "waiting-for-host" }],
    ["working", { isWorkingActivity: true }],
    ["working", { queuedWork: "waiting" }],
    ["working", { id: "held" }],
    ["failed", { status: "error" }],
    ["failed", { status: "a state from a newer bb" }],
    ["failed", { runtimeDisplayStatus: "a state from a newer bb" }],
    ["failed", { runtimeDisplayStatus: null }],
    ["failed", { queuedWork: "a state from a newer bb" }],
    ["waiting on the user", { hasPendingInteraction: true }],
    ["waiting on the user", { hasPendingInteraction: null }],
    ["stays open", { originPluginId: "captain" }],
    ["snoozed", { id: "snoozed" }],
    ["opted out", { id: "never" }],
    ["blocked", { id: "blocked" }],
    ["recent", { updatedAt: NOW - 6 * DAY_MS }],
    ["recent", { statusChangedAt: NOW - 6 * DAY_MS }],
    ["recent", { title: "🚀 Shipped", latestAttentionAt: NOW - 1, lastReadAt: NOW }],
    ["unread", { lastReadAt: 999 }],
    ["unread", { lastReadAt: null }],
  ];
  for (const [reason, change] of kept) {
    it(`keeps a thread as "${reason}" with ${JSON.stringify(change)}`, () => {
      assert.equal(rowKeepReason(makeSweepThread("a", change), context), reason);
    });
  }

  it("lets only the idle one of every state bb has through", () => {
    // Typed over the SDK's own lists: a state added there fails the typecheck here.
    type Row = Awaited<ReturnType<BbPluginApi["sdk"]["threads"]["list"]>>[number];
    const statuses: Record<Row["status"], KeepReason | null> = {
      pending: "working",
      idle: null,
      starting: "working",
      active: "working",
      stopping: "working",
      error: "failed",
    };
    const displayStatuses: Record<Row["runtime"]["displayStatus"], KeepReason | null> = {
      ...statuses,
      provisioning: "working",
      "waiting-for-host": "working",
    };
    const queuedWork: Record<Row["queuedWork"], KeepReason | null> = {
      none: null,
      waiting: "working",
      failed: "failed",
    };
    const states = { status: statuses, runtimeDisplayStatus: displayStatuses, queuedWork };
    for (const [field, reasons] of Object.entries(states))
      for (const [state, reason] of Object.entries(reasons))
        assert.equal(rowKeepReason(makeSweepThread("a", { [field]: state }), context), reason);
  });

  it("keeps Cloud outcomes and their family out of the automatic archive", () => {
    const cloud = makeSweepThread("cloud", { providerId: "devin-cloud" });
    assert.equal(rowKeepReason(cloud, context), "opted out");
    assert.deepEqual(
      abandonedFamilies(
        [makeSweepThread("parent"), { ...cloud, parentThreadId: "parent" }],
        context,
      ),
      [],
    );
    assert.equal(rowKeepReason({ ...cloud, providerId: "devin" }, context), null);
  });
  it("takes families whole, from the thread at their top", () => {
    const child = (id: string, parentThreadId: string, change: Partial<SweepThread> = {}) =>
      makeSweepThread(id, { parentThreadId, ...change });
    const threads = [
      makeSweepThread("done"),
      child("done-child", "done"),
      child("done-grandchild", "done-child"),
      makeSweepThread("busy", { status: "active" }),
      child("busy-child", "busy"),
      child("busy-fork", "busy", { originKind: "fork" }),
      makeSweepThread("deep"),
      child("deep-child", "deep"),
      child("deep-grandchild", "deep-child", { lastReadAt: null }),
      makeSweepThread("captain", { originPluginId: "captain" }),
      child("crew", "captain", { originPluginId: "captain" }),
      child("orphan", "not-listed"),
    ];
    assert.deepEqual(
      abandonedFamilies(threads, context).map((family) => family.map((thread) => thread.id)),
      [["done", "done-child", "done-grandchild"], ["busy-fork"], ["crew"]],
    );
  });

  it("keeps every thread when the days are 0", () => {
    assert.equal(rowKeepReason(makeSweepThread("a"), { ...context, idleDays: 0 }), "recent");
  });
});

describe("auto-settle sweep", () => {
  it("settles an abandoned thread and leaves no other mark", async () => {
    const world = pastWorld(abandoned());
    await withService(world, async ({ sweep }) => {
      assert.deepEqual(await sweep(), { settled: ["thr_root"], kept: [] });
      assert.deepEqual(world.archived, ["thr_root"]);
      assert.deepEqual(await sweep(), { settled: [], kept: [] });
    });
  });

  it("leaves a merged thread alone until it is idle", async () => {
    const world = pastWorld(abandoned());
    await withService(
      world,
      async ({ sweep }) => assert.deepEqual(await sweep(), { settled: [], kept: [] }),
      { now: () => ARCHIVED_AT + 6 * DAY_MS },
    );
    assert.deepEqual(world.archived, []);
  });

  it("keeps an idle thread whose last reply asks something", async () => {
    const world = pastWorld(abandoned({ reply: "Done. Should I deploy it?" }));
    await withService(world, async ({ sweep }) => {
      assert.deepEqual((await sweep()).kept, [{ threadId: "thr_root", reason: "asks the user" }]);
    });
    assert.deepEqual(world.archived, []);
  });

  it("settles a family three deep whole, and keeps it all for a grandchild", async () => {
    const [root, child] = familyWith({}).threads;
    const sweepOver = async (grandchild: Partial<PastThread>) => {
      const under = { ...child!, id: "thr_grandchild", parentThreadId: "thr_child", ...grandchild };
      const world = pastWorld({ ...familyWith({}), threads: [root, child!, under] });
      await withService(world, async ({ sweep }) => void (await sweep()));
      return world.archived;
    };
    assert.deepEqual(await sweepOver({}), ["thr_root", "thr_child", "thr_grandchild"]);
    assert.deepEqual(await sweepOver({ reply: "Which one?" }), []);
    assert.deepEqual(await sweepOver({ change: "open" }), []);
  });

  it("reads every thread of a family, past the few it reads at once", async () => {
    const [root, child] = familyWith({}).threads;
    const done = Array.from({ length: 6 }, (_, i) => ({ ...child!, id: `thr_done_${i}` }));
    const asking = { ...child!, id: "thr_asking", reply: "Which one?" };
    const world = pastWorld({ ...familyWith({}), threads: [root, ...done, asking] });
    await withService(world, async ({ sweep }) => {
      assert.deepEqual((await sweep()).kept, [{ threadId: "thr_root", reason: "asks the user" }]);
    });
  });

  it("reads a kept thread again only after the recheck wait, then settles it", async () => {
    const world = pastWorld(abandoned());
    let now = NOW;
    let reads = 0;
    let reply: string | null = null;
    world.sdk.threads.output = async () => {
      reads++;
      return { output: reply };
    };
    await withService(
      world,
      async ({ sweep }) => {
        await sweep();
        reply = "Done.";
        now += HELD_RECHECK_MS - 1;
        assert.deepEqual(await sweep(), { settled: [], kept: [] });
        assert.equal(reads, 1);
        now += 1;
        assert.deepEqual((await sweep()).settled, ["thr_root"]);
      },
      { now: () => now },
    );
  });

  it("gets past a full list of kept threads to an abandoned one", async () => {
    const [root] = abandoned().threads;
    const asking = Array.from({ length: 30 }, (_, i) => ({
      ...root,
      id: `thr_asking_${i}`,
      reply: "Which one?",
    }));
    const world = pastWorld({ ...abandoned(), threads: [asking[0]!, ...asking.slice(1), root] });
    await withService(world, async ({ sweep }) => {
      const first = await sweep();
      assert.equal(first.kept.length, 25);
      const second = await sweep();
      assert.equal(second.kept.length, 5);
      assert.deepEqual(second.settled, ["thr_root"]);
    });
  });

  for (const children of [24, 25]) {
    it(`counts all ${children} children against the 25-thread archive budget`, async () => {
      const [root, child] = familyWith({}).threads;
      const members = Array.from({ length: children }, (_, i) => ({ ...child!, id: `child-${i}` }));
      const world = pastWorld({ ...familyWith({}), threads: [root, ...members] });
      await withService(world, async ({ sweep }) => {
        assert.deepEqual(
          await sweep(),
          children === 24
            ? { settled: ["thr_root"], kept: [] }
            : { settled: [], kept: [{ threadId: "thr_root", reason: "too large" }] },
        );
      });
      assert.equal(world.archived.length, children === 24 ? 25 : 0);
    });
  }

  it("counts families too large to settle as checked, and lets them wait", async () => {
    const [root, child] = familyWith({}).threads;
    const threads = Array.from({ length: 30 }, (_, f) => [
      { ...root, id: `thr_${f}` },
      ...Array.from({ length: 25 }, (_, c) => ({
        ...child!,
        id: `thr_${f}_${c}`,
        parentThreadId: `thr_${f}`,
      })),
    ]).flat();
    const world = pastWorld({ ...familyWith({}), threads: [threads[0]!, ...threads.slice(1)] });
    let cascades = 0;
    world.sdk.threads.experimental_listCascade = async () => {
      cascades++;
      return { threads: [] };
    };
    await withService(world, async ({ sweep }) => {
      for (const checked of [25, 5, 0]) assert.equal((await sweep()).kept.length, checked);
    });
    assert.equal(cascades, 0);
  });
});

describe("auto-settle while Source Control or a machine is away", () => {
  it("reads no reply and holds no thread while Source Control isn't running", async () => {
    const world = pastWorld(abandoned());
    let isRunning = false;
    let replies = 0;
    const { callRpc } = world.sdk.plugins;
    world.sdk.plugins.callRpc = async (call) => (isRunning ? callRpc(call) : offline());
    const { output } = world.sdk.threads;
    world.sdk.threads.output = async (args) => {
      replies++;
      return output(args);
    };
    await withService(world, async ({ sweep }) => {
      assert.deepEqual(await sweep(), { settled: [], kept: [] });
      assert.equal(replies, 0);
      isRunning = true;
      assert.deepEqual((await sweep()).settled, ["thr_root"]);
    });
  });

  it("stops waiting for one call at its own limit", async () => {
    const asleep = () => new Promise((resolve) => setTimeout(resolve, 1_000));
    await assert.rejects(within(new AbortController().signal, 50, asleep), {
      name: "TimeoutError",
    });
  });

  it("ends a sweep at its deadline, and gets to the other threads in the next one", async () => {
    const [root] = abandoned().threads;
    const world = pastWorld({ ...abandoned(), threads: [{ ...root, id: "thr_asleep" }, root] });
    answer(world, "refreshThread", (input) =>
      (input as { threadId: string }).threadId === "thr_asleep"
        ? new Promise((resolve) => setTimeout(resolve, 1_000))
        : { ok: true },
    );
    await withService(
      world,
      async ({ sweep }) => {
        const started = performance.now();
        assert.deepEqual(await sweep(), {
          settled: [],
          kept: [{ threadId: "thr_asleep", reason: "unreadable" }],
        });
        assert.ok(performance.now() - started < 800);
        assert.deepEqual((await sweep()).settled, ["thr_root"]);
      },
      { deadlineMs: 120 },
    );
    assert.ok(SWEEP_DEADLINE_MS < AUTO_SETTLE_SWEEP_INTERVAL_MS);
  });
});

const stackOf = (...names: string[]): WorkspaceValue["stacks"] => [
  {
    key: names.at(-1)!,
    branches: names.map((name) => ({
      name,
      head: "c0ffee",
      remote: { ref: `origin/${name}`, name },
      status: "pushed",
      push: "none",
      ahead: 0,
      behind: 0,
      newUpstream: 0,
      reviewId: null,
      commits: [],
      moreCommits: 0,
      upstreamCommits: [],
    })),
  },
];
const WORKSPACE: WorkspaceValue = {
  provider: "git",
  path: "/repo",
  commonDir: "/repo/.git",
  checkedOut: "work",
  github: { repo: { owner: "acme", name: "client" }, headOwner: "acme" },
  uncommitted: [],
  moreUncommitted: 0,
  conflicted: [],
  stacks: stackOf("work"),
  target: null,
};
const STACKED: WorkspaceValue = { ...WORKSPACE, stacks: stackOf("work", "base") };
const PULL_REQUEST: Omit<PullRequest, "state" | "isDraft"> = {
  number: 1,
  url: "https://github.com/acme/client/pull/1",
  title: "Tidy the settings page",
  headRefOid: "c0ffee",
  baseRef: "main",
  reviewDecision: null,
  approvals: 0,
  mergeable: "mergeable",
  additions: 412,
  deletions: 96,
  changedFiles: 14,
  commits: 3,
  checks: { passed: 4, failed: 0, pending: 0 },
};

/** A checkout and its pull request, as Source Control's own schema has them. */
const checkout =
  (change: Partial<CheckoutChange> = {}) =>
  () => ({
    thr_root: threadChangeSchema.parse({
      state: "checkout",
      placement: { hostId: "h", hostName: "laptop", path: "/repo", environmentId: "env" },
      readOnly: false,
      branch: "work",
      key: "gh:acme/client:acme:work",
      local: succeeded(WORKSPACE, NOW),
      forge: succeeded(null, NOW),
      ...change,
    }),
  });
const pr = (state: "open" | "merged" | "closed", isDraft = false) => ({
  ...PULL_REQUEST,
  state,
  isDraft,
});
const away: Problem = { kind: "host-offline", host: "laptop" };
const read = checkout()().thr_root as CheckoutChange;
const local = { key: "local:h:/repo/.git:main" as CheckoutChange["key"], forge: EMPTY_FACET };
/** Source Control finds no checkout, and bb says what the thread was given. */
const noCheckout = (world: World, environment: { isGitRepo?: boolean } | null) => {
  answer(world, "changeForThread", () => ({
    thr_root: { state: "none", reason: "This thread's environment is destroyed." },
  }));
  world.sdk.threads.get = async ({ threadId }) => ({ id: threadId, environment });
};
const change = (rows: () => unknown) => (world: World) => answer(world, "changeForThread", rows);

describe("what keeps an idle thread with nothing open in its row or reply", () => {
  const held: [what: string, reason: KeepReason, arrange: (world: World) => void][] = [
    [
      "watches a pull request",
      "open pull request",
      (world) => answer(world, "prWatches", () => ({ thr_root: { watches: [{ ended: false }] } })),
    ],
    [
      "has an open pull request",
      "open pull request",
      change(checkout({ forge: succeeded(pr("open"), NOW) })),
    ],
    [
      "has a draft pull request",
      "open pull request",
      change(checkout({ forge: succeeded(pr("open", true), NOW) })),
    ],
    [
      "has another branch in its stack, whose pull request was never read",
      "unreadable",
      change(checkout({ local: succeeded(STACKED, NOW) })),
    ],
    [
      "has another branch in its stack, whose pull request was read some time ago",
      "unreadable",
      change(checkout({ local: succeeded(STACKED, NOW), stackForges: { base: pr("merged") } })),
    ],
    [
      "has a last reply bb can't read",
      "unreadable",
      (world) => {
        world.sdk.threads.output = offline;
      },
    ],
    [
      "has no last reply",
      "unreadable",
      (world) => {
        world.sdk.threads.output = async () => ({ output: null });
      },
    ],
    [
      "shows a card for other work",
      "shows a change",
      (world) => {
        world.sdk.threads.output = async () => ({ output: '::source-control{pr="acme/web#1"}' });
      },
    ],
    [
      "has a family bb can't list",
      "unreadable",
      (world) => {
        world.sdk.threads.experimental_listCascade = offline;
      },
    ],
    [
      "has a row bb can't read again",
      "unreadable",
      (world) => {
        world.sdk.threads.list = async ({ threadIds }) => (threadIds ? offline() : []);
      },
    ],
    [
      "has a checkout Source Control can't refresh",
      "unreadable",
      (world) => answer(world, "refreshThread", offline),
    ],
    ["has a branch Source Control can't read", "unreadable", change(offline)],
    ["has a branch Source Control leaves out", "unreadable", change(() => ({}))],
    ["has a branch not read yet", "unreadable", change(() => ({ thr_root: { state: "pending" } }))],
    [
      "is on a machine that went offline after a read of main",
      "unreadable",
      change(checkout({ ...local, local: failed(read.local, away) })),
    ],
    ["has a checkout never read", "unreadable", change(checkout({ local: EMPTY_FACET }))],
    [
      "has a checkout whose refresh failed without saying so",
      "unreadable",
      change(checkout({ ...local, local: succeeded(read.local.read!.value, NOW - 1) })),
    ],
    [
      "has a pull request GitHub wouldn't show again",
      "unreadable",
      change(checkout({ forge: failed(succeeded(pr("merged"), NOW), away) })),
    ],
    ["has a pull request not read yet", "unreadable", change(checkout({ forge: EMPTY_FACET }))],
    [
      "has a pull request read before the refresh",
      "unreadable",
      change(checkout({ forge: succeeded(pr("merged"), NOW - 1) })),
    ],
    [
      "has a checkout on no branch",
      "unreadable",
      change(checkout({ branch: null, key: null, forge: EMPTY_FACET })),
    ],
    [
      "has a checkout that lists no branches",
      "unreadable",
      change(
        checkout({
          branch: null,
          key: null,
          local: succeeded({ ...WORKSPACE, stacks: [] }, NOW),
          forge: EMPTY_FACET,
        }),
      ),
    ],
    [
      "has a checkout or machine that was removed",
      "unreadable",
      (world) => noCheckout(world, { isGitRepo: true }),
    ],
    [
      "has a workspace bb can't describe",
      "unreadable",
      (world) => {
        noCheckout(world, null);
        world.sdk.threads.get = offline;
      },
    ],
    ["has an environment bb has forgotten", "unreadable", (world) => noCheckout(world, null)],
    [
      "has an environment bb says nothing of git about",
      "unreadable",
      (world) => noCheckout(world, {}),
    ],
    [
      "has a workspace bb leaves out",
      "unreadable",
      (world) => {
        noCheckout(world, null);
        world.sdk.threads.get = async ({ threadId }) => ({ id: threadId }) as never;
      },
    ],
  ];
  for (const [what, reason, arrange] of held) {
    it(`keeps a thread that ${what}`, async () => {
      const world = pastWorld(abandoned());
      arrange(world);
      await withService(world, async ({ sweep }) => {
        assert.deepEqual(await sweep(), { settled: [], kept: [{ threadId: "thr_root", reason }] });
      });
      assert.deepEqual(world.archived, []);
    });
  }

  it("keeps a family whose child's watches Source Control leaves out", async () => {
    const world = pastWorld(familyWith({}));
    answer(world, "prWatches", () => ({ thr_root: { watches: [{ ended: true }] } }));
    await withService(world, async ({ sweep }) => {
      assert.deepEqual((await sweep()).kept, [{ threadId: "thr_root", reason: "unreadable" }]);
    });
  });
});

describe("an idle thread whose work is done", () => {
  const settled: [what: string, arrange: (world: World) => void][] = [
    ["has no pull request", change(checkout())],
    ["has a merged pull request", change(checkout({ forge: succeeded(pr("merged"), NOW) }))],
    ["has a closed pull request", change(checkout({ forge: succeeded(pr("closed"), NOW) }))],
    ["has nothing on GitHub", change(checkout(local))],
    ["never had a repository", (world) => noCheckout(world, { isGitRepo: false })],
  ];
  for (const [what, arrange] of settled) {
    it(`settles a thread that ${what}`, async () => {
      const world = pastWorld(abandoned());
      arrange(world);
      await withService(world, async ({ sweep }) => {
        assert.deepEqual(await sweep(), { settled: ["thr_root"], kept: [] });
      });
    });
  }
});

describe("auto-settle while threads change", () => {
  // Each family is checked after the archives before it, and again after its
  // own slow reads, so a change at either time keeps it.
  const races: [what: string, change: (race: Race) => void][] = [
    ["the child opts out", ({ overrides }) => overrides.set("thr_child", "never")],
    ["the child starts work", ({ child }) => child.activity.activeWorkflowCount++],
    ["the child needs attention", ({ child }) => (child.hasPendingInteraction = true)],
    ["the child replies", ({ child }) => (child.statusChangedAt = NOW)],
    ["the child goes away", ({ world }) => world.rows.splice(1, 1)],
    ["the parent is pinned", ({ parent }) => (parent.pinnedAt = NOW)],
    ["the parent is marked unread", ({ parent }) => (parent.lastReadAt = null)],
    [
      "the parent is snoozed",
      ({ snoozes }) =>
        snoozes.push({ threadId: "thr_root", snoozedAt: NOW, snoozedUntil: NOW + DAY_MS }),
    ],
    [
      "the limit holds a turn of the child",
      ({ world }) => world.queue.push(heldMessage("thr_child")),
    ],
    ["the parent marks itself blocked", ({ blocked }) => blocked.add("thr_root")],
    ["the setting goes off", ({ config }) => (config.idleDays = 0)],
    ["a child appears", ({ world }) => world.unlisted.push("thr_unseen")],
  ];
  function race() {
    const world = pastWorld(familyWith({}));
    const [parent, child] = world.rows;
    return {
      world,
      parent: parent!,
      child: child!,
      overrides: new Map<string, "never">(),
      snoozes: [] as { threadId: string; snoozedAt: number; snoozedUntil: number }[],
      blocked: new Set<string>(),
      config: { idleDays: 7 },
    };
  }
  type Race = ReturnType<typeof race>;
  const sweepRace = async (state: Race) => {
    await withService(state.world, async ({ sweep }) => void (await sweep()), {
      readConfig: async () => state.config,
      readSnoozes: () => state.snoozes,
      readAutoSettleOverrides: () => new Map(state.overrides),
      readBlockedIds: () => state.blocked,
    });
    return state.world.archived;
  };
  for (const [what, change] of races) {
    it(`keeps a family when ${what} after the list was read`, async () => {
      const state = race();
      const listed = state.world.sdk.threads.sidebarPage;
      state.world.sdk.threads.sidebarPage = async () => {
        const page = structuredClone(await listed());
        change(state);
        return page;
      };
      assert.deepEqual(await sweepRace(state), []);
    });
    it(`keeps a family when ${what} while GitHub is being read`, async () => {
      const state = race();
      answer(state.world, "refreshThread", () => {
        change(state);
        return { ok: true };
      });
      assert.deepEqual(await sweepRace(state), []);
    });
  }
  it("reads what threads wait for once a family passes on its rows, and again before it settles", async () => {
    const state = race();
    let reads = 0;
    const { queue } = state.world.sdk.threads;
    const { list } = queue;
    queue.list = async () => {
      reads++;
      return list();
    };
    state.parent.pinnedAt = NOW;
    assert.deepEqual(await sweepRace(state), []);
    assert.equal(reads, 0);
    state.parent.pinnedAt = null;
    assert.deepEqual(await sweepRace(state), ["thr_root", "thr_child"]);
    assert.equal(reads, 2);
  });
  it("passes over a held family without reading its replies", async () => {
    const state = race();
    state.world.queue.push(heldMessage("thr_child"));
    let replies = 0;
    state.world.sdk.threads.output = async () => {
      replies++;
      return { output: "Done." };
    };
    assert.deepEqual(await sweepRace(state), []);
    assert.equal(replies, 0);
  });
  it("settles the same family when nothing changes", async () => {
    const state = race();
    assert.deepEqual(await sweepRace(state), ["thr_root", "thr_child"]);
  });

  it("starts and stops the background service cleanly", async () => {
    const world = pastWorld(abandoned());
    await withService(world, async ({ service }) => {
      const controller = new AbortController();
      const running = service.start(controller.signal);
      controller.abort();
      await running;
    });
    assert.deepEqual(world.archived, []);
  });

  it("archives nothing once stopped in the middle of a family's reads", async () => {
    const world = pastWorld(abandoned());
    const controller = new AbortController();
    answer(world, "refreshThread", () => {
      controller.abort();
      return { ok: true };
    });
    await withService(world, async ({ sweep }) => void (await sweep(controller.signal)));
    assert.deepEqual(world.archived, []);
  });
});

describe("auto-settle settings, RPCs and nextActionThread", () => {
  it("registers the idle setting and service, and no merge setting", async () => {
    await withGtdPlugin(async ({ harness }) => {
      const { settingsDescriptors, services } = harness.inspection.registrations;
      assert.equal(settingsDescriptors.autoSettleIdleDays?.default, "7");
      assert.equal(settingsDescriptors.autoSettleOnPrMerge, undefined);
      assert.equal(settingsDescriptors.enableThreadGroups?.default, true);
      assert.equal(
        services.some((service) => service.name === "auto-settle"),
        true,
      );
    });
  });

  for (const stored of [true, false]) {
    it(`loads and reloads over a stored autoSettleOnPrMerge of ${stored}`, async () => {
      await withGtdPlugin(
        { settings: { autoSettleOnPrMerge: stored, autoSettleIdleDays: "3" } },
        async ({ harness: initial }) => {
          const { harness } = await initial.lifecycle.reload(plugin);
          for (const { inspection } of [initial, harness])
            assert.equal(
              inspection.registrations.settingsDescriptors.autoSettleOnPrMerge,
              undefined,
            );
          assert.deepEqual(await harness.behavior.callRpc("listAutoSettle", {}), { overrides: {} });
        },
      );
    });
  }

  it("persists per-thread autoSettleBehavior overrides, invalidates cache, and cleans up on delete", async () => {
    await withGtdPlugin(async ({ harness }) => {
      assert.deepEqual(await harness.behavior.callRpc("listAutoSettle", {}), { overrides: {} });

      const setNever = await harness.behavior.callRpc("setAutoSettle", {
        threadId: "thr_a",
        behavior: "never",
      });
      assert.deepEqual(setNever, { ok: true, threadId: "thr_a", behavior: "never" });
      assert.deepEqual(await harness.behavior.callRpc("listAutoSettle", {}), {
        overrides: { thr_a: "never" },
      });

      await harness.behavior.callRpc("setAutoSettle", {
        threadId: "thr_b",
        behavior: "never",
      });

      // Reset thr_a to default removes it.
      await harness.behavior.callRpc("setAutoSettle", {
        threadId: "thr_a",
        behavior: "default",
      });
      assert.deepEqual(await harness.behavior.callRpc("listAutoSettle", {}), {
        overrides: { thr_b: "never" },
      });

      // Deleting thr_b cleans up its row.
      await harness.behavior.emitThreadEvent("thread.deleted", {
        thread: makeThreadResponse({ id: "thr_b" }),
      });
      assert.deepEqual(await harness.behavior.callRpc("listAutoSettle", {}), { overrides: {} });
      assert.ok(
        harness.inspection.experimental_rpcInvalidations.some(
          (tags) => tags !== null && tags.includes("autoSettle"),
        ),
      );
    });
  });

  it("opts a thread out of auto-settle when it is un-settled, until the user opts back in", async () => {
    const world = pastWorld(abandoned());
    await withGtdPlugin({ sdk: world.sdk }, async ({ bb, harness }) => {
      const overrides = async () =>
        (
          (await harness.behavior.callRpc("listAutoSettle", {})) as {
            overrides: Record<string, "default" | "never">;
          }
        ).overrides;
      const sweep = async () => {
        const stored = new Map(Object.entries(await overrides()));
        const service = createAutoSettleService({
          bb,
          now: () => NOW,
          readConfig: async () => ({ idleDays: 7 }),
          readSnoozes: () => [],
          readAutoSettleOverrides: () => stored,
          readBlockedIds: () => new Set(),
        });
        return (await service.sweep()).settled;
      };
      const unarchive = (id: string, visibility: "visible" | "hidden" = "visible") =>
        harness.behavior.emitThreadEvent("thread.unarchived", {
          thread: makeThreadResponse({ id, visibility }),
        });

      // Hidden threads unarchived by infrastructure are ignored.
      await unarchive("thr_hidden", "hidden");
      assert.deepEqual(await overrides(), {});

      const invalidations = () => harness.inspection.experimental_rpcInvalidations.length;
      const before = invalidations();
      await unarchive("thr_root");
      assert.deepEqual(await overrides(), { thr_root: "never" });
      const afterFirst = invalidations();
      assert.ok(afterFirst > before);
      // The same event again changes nothing.
      await unarchive("thr_root");
      assert.equal(invalidations(), afterFirst);

      assert.deepEqual(await sweep(), []);
      await harness.behavior.callRpc("setAutoSettle", {
        threadId: "thr_root",
        behavior: "default",
      });
      assert.deepEqual(await overrides(), {});
      assert.deepEqual(await sweep(), ["thr_root"]);
    });
  });

  it("offers an idle thread with a running command without auto-settling it", async () => {
    const row = {
      ...makeThreadResponse({ id: "thr_preview", status: "idle" }),
      activity: {
        activeBackgroundAgentCount: 0,
        activeBackgroundCommandCount: 1,
        activePlanModeCount: 0,
        activeWorkflowCount: 0,
      },
      hasPendingInteraction: false,
      queuedWork: "none" as const,
      statusChangedAt: 100,
    };
    await withGtdPlugin(
      { sdk: { threads: { sidebarPage: async () => ({ nextCursor: null, threads: [row] }) } } },
      async ({ bb, harness }) => {
        const [thread] = await fetchActiveSweepThreads(bb);
        assert.ok(thread);
        assert.equal(
          rowKeepReason(thread, {
            now: NOW,
            idleDays: 7,
            snoozeByThreadId: new Map(),
            autoSettleBehaviorByThreadId: new Map(),
            blockedIds: new Set(),
            waitingIds: new Set(),
          }),
          "working",
        );
        assert.deepEqual(await harness.behavior.callRpc("nextActionThread", {}), {
          threadId: row.id,
        });
      },
    );
  });

  it("passes over what waits in line, or for a hidden advisor that does", async () => {
    const row = (id: string, overrides: object) => ({
      ...makeThreadResponse({ id, ...overrides }),
      activity: {
        activeBackgroundAgentCount: 0,
        activeBackgroundCommandCount: 0,
        activePlanModeCount: 0,
        activeWorkflowCount: 0,
      },
      hasPendingInteraction: false,
      queuedWork: "none" as const,
      statusChangedAt: 100,
    });
    let queue = [heldMessage("held"), heldMessage("advisor")];
    let isAway = false;
    const threads = {
      sidebarPage: async () => ({
        nextCursor: null,
        threads: [
          row("held", { latestAttentionAt: 400 }),
          row("parent", { latestAttentionAt: 300 }),
          row("free", { latestAttentionAt: 200 }),
        ],
      }),
      list: async ({ originPluginId }: { originPluginId?: string }) =>
        originPluginId === "scott-advisor" ? [worker("advisor", "idle")] : [],
      queue: { list: async () => (isAway ? new Promise(() => {}) : queue) },
    };
    await withGtdPlugin({ sdk: { threads: threads as never } }, async ({ harness }) => {
      const next = () => harness.behavior.callRpc("nextActionThread", {});
      assert.deepEqual(await next(), { threadId: "free" });
      queue = [heldMessage("held")];
      assert.deepEqual(await next(), { threadId: "parent" });
      queue = [];
      assert.deepEqual(await next(), { threadId: "held" });
      // A queue that never answers ends the call at bb's own read limit.
      const limits: number[] = [];
      const timeout = vi.spyOn(AbortSignal, "timeout").mockImplementation((ms) => {
        limits.push(ms);
        const late = new AbortController();
        setTimeout(() => late.abort(new Error("too late")), 5);
        return late.signal;
      });
      try {
        isAway = true;
        await assert.rejects(next(), /too late/);
        assert.deepEqual(limits, [5_000]);
      } finally {
        timeout.mockRestore();
      }
    });
  });

  it("exposes nextActionThread RPC returning the next visible Next Action thread", async () => {
    const base = {
      activity: {
        activeBackgroundAgentCount: 0,
        activeBackgroundCommandCount: 0,
        activePlanModeCount: 0,
        activeWorkflowCount: 0,
      },
      hasPendingInteraction: false,
      queuedWork: "none" as const,
      statusChangedAt: 100,
    };

    await withGtdPlugin(
      {
        sdk: {
          threads: {
            sidebarPage: async () => ({
              nextCursor: null,
              threads: [
                // Pinned: excluded from Next Action
                {
                  ...makeThreadResponse({ id: "thr_pinned", pinnedAt: 10, latestAttentionAt: 500 }),
                  ...base,
                },
                // Working: in Waiting, not Next Action
                {
                  ...makeThreadResponse({
                    id: "thr_working",
                    status: "active",
                    latestAttentionAt: 450,
                  }),
                  ...base,
                },
                // Next Action #1 (newest)
                { ...makeThreadResponse({ id: "thr_na_1", latestAttentionAt: 400 }), ...base },
                // Next Action #2
                { ...makeThreadResponse({ id: "thr_na_2", latestAttentionAt: 300 }), ...base },
                // Next Action #3 (working but awaiting user input -> Next Action!)
                {
                  ...makeThreadResponse({
                    id: "thr_na_3",
                    status: "active",
                    latestAttentionAt: 200,
                  }),
                  ...base,
                  hasPendingInteraction: true,
                },
              ],
            }),
          },
        },
      },
      async ({ harness }) => {
        assert.deepEqual(await harness.behavior.callRpc("nextActionThread", {}), {
          threadId: "thr_na_1",
        });
        assert.deepEqual(
          await harness.behavior.callRpc("nextActionThread", { excludeThreadId: "thr_na_1" }),
          { threadId: "thr_na_2" },
        );
        assert.deepEqual(
          await harness.behavior.callRpc("nextActionThread", { excludeThreadId: "thr_na_2" }),
          { threadId: "thr_na_3" },
        );
        // Last item falls back to previous so caller leaves it.
        assert.deepEqual(
          await harness.behavior.callRpc("nextActionThread", { excludeThreadId: "thr_na_3" }),
          { threadId: "thr_na_2" },
        );
        // Absent exclude returns the first Next Action thread.
        assert.deepEqual(
          await harness.behavior.callRpc("nextActionThread", { excludeThreadId: "thr_other" }),
          { threadId: "thr_na_1" },
        );
      },
    );
  });
});
