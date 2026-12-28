import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { makeThreadResponse } from "@get-bb/plugin-sdk/testing";
import {
  abandonedFamilies,
  createAutoSettleService,
  HELD_RECHECK_MS,
  parseAutoSettleIdleDays,
  rowKeepReason,
  selectNextActionThread,
  type AutoSettleServiceDeps,
  type KeepContext,
  type KeepReason,
  type SweepThread,
} from "../lib/auto-settle.ts";
import plugin from "../server.ts";
import { withGtdPlugin } from "./helpers.ts";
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
    createdAt: 1_000,
    updatedAt: 1_000,
    latestAttentionAt: 1_000,
    lastReadAt: 1_000,
    statusChangedAt: 1_000,
    ...overrides,
  };
}

type World = ReturnType<typeof pastWorld>;

/** Runs `body` with the auto-settle service of a plugin over `world`. */
async function withService(
  world: World,
  body: (service: ReturnType<typeof createAutoSettleService>) => Promise<void>,
  deps: Partial<AutoSettleServiceDeps> = {},
) {
  await withGtdPlugin({ sdk: world.sdk }, async ({ bb }) => {
    await body(
      createAutoSettleService({
        bb,
        now: () => NOW,
        readConfig: async () => ({ idleDays: 7 }),
        readSnoozes: () => [],
        readAutoSettleOverrides: () => new Map(),
        ...deps,
      }),
    );
  });
}

/** One finished, read thread, idle for eight days, with nothing open. */
const abandoned = (overrides: Partial<PastThread> = {}): PastFamily => {
  const { threads, ...family } = familyWith({});
  return { ...family, threads: [{ ...threads[0], ...overrides }] };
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
    };
    assert.equal(selectNextActionThread([makeSweepThread("a")], context), null);
    assert.equal(
      selectNextActionThread([makeSweepThread("a", { hasPendingInteraction: true })], context),
      "a",
    );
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
    ["failed", { status: "error" }],
    ["waiting on the user", { hasPendingInteraction: true }],
    ["waiting on the user", { hasPendingInteraction: null }],
    ["stays open", { originPluginId: "captain" }],
    ["snoozed", { id: "snoozed" }],
    ["opted out", { id: "never" }],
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
    assert.deepEqual(abandonedFamilies(threads, context), ["done", "busy-fork", "crew"]);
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

  const offline = () => {
    throw new Error("offline");
  };
  const change = (forge: string, state: string | null) => () => ({
    thr_root: {
      state: "change",
      forge: { state: forge },
      pullRequest: state && { number: 1, state },
    },
  });
  const held: [what: string, reason: KeepReason, arrange: (world: World) => void][] = [
    [
      "watches a pull request",
      "open pull request",
      (world) => answer(world, "prWatches", () => ({ thr_root: { watches: [{ ended: false }] } })),
    ],
    [
      "has an open pull request",
      "open pull request",
      (world) => answer(world, "statusForThread", change("read", "open")),
    ],
    [
      "has a draft pull request",
      "open pull request",
      (world) => answer(world, "statusForThread", change("read", "draft")),
    ],
    [
      "names an open pull request",
      "open pull request",
      (world) =>
        answer(world, "landedCard", () => ({ ok: true, landed: { prs: [{ state: "open" }] } })),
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
      "shows a card for a branch it doesn't name",
      "unreadable",
      (world) => {
        world.sdk.threads.output = async () => ({
          output: '::source-control{path="/tmp/x" branch="scott/x"}',
        });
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
        world.sdk.threads.list = offline;
      },
    ],
    [
      "has no Source Control to ask",
      "unreadable",
      (world) => {
        world.sdk.plugins.callRpc = offline;
      },
    ],
    [
      "has watches Source Control can't read",
      "unreadable",
      (world) => answer(world, "prWatches", offline),
    ],
    [
      "has watches Source Control leaves out",
      "unreadable",
      (world) => answer(world, "prWatches", () => ({})),
    ],
    [
      "has a checkout Source Control can't refresh",
      "unreadable",
      (world) => answer(world, "refreshThread", offline),
    ],
    [
      "has a branch Source Control can't read",
      "unreadable",
      (world) => answer(world, "statusForThread", offline),
    ],
    [
      "has a branch Source Control leaves out",
      "unreadable",
      (world) => answer(world, "statusForThread", () => ({})),
    ],
    [
      "has a branch not read yet",
      "unreadable",
      (world) => answer(world, "statusForThread", () => ({ thr_root: { state: "pending" } })),
    ],
    [
      "has a pull request not read yet",
      "unreadable",
      (world) => answer(world, "statusForThread", change("unread", null)),
    ],
    [
      "has a pull request GitHub wouldn't show",
      "unreadable",
      (world) => answer(world, "statusForThread", change("failed", "merged")),
    ],
    [
      "names a pull request GitHub wouldn't show",
      "unreadable",
      (world) =>
        answer(world, "landedCard", () => ({ ok: false, message: "Not found", away: false })),
    ],
    [
      "names a pull request Source Control leaves out",
      "unreadable",
      (world) => answer(world, "landedCard", () => ({ ok: true, landed: { prs: [] } })),
    ],
  ];
  for (const [what, reason, arrange] of held) {
    it(`keeps an idle thread that ${what}`, async () => {
      const world = pastWorld(abandoned());
      arrange(world);
      await withService(world, async ({ sweep }) => {
        assert.deepEqual(await sweep(), { settled: [], kept: [{ threadId: "thr_root", reason }] });
      });
      assert.deepEqual(world.archived, []);
    });
  }

  it("keeps an idle thread whose last reply asks something", async () => {
    const world = pastWorld(abandoned({ reply: "Done. Should I deploy it?" }));
    await withService(world, async ({ sweep }) => {
      assert.deepEqual((await sweep()).kept, [{ threadId: "thr_root", reason: "asks the user" }]);
    });
    assert.deepEqual(world.archived, []);
  });

  it("settles a thread whose pull requests are closed, or not on GitHub", async () => {
    for (const status of [change("read", "closed"), change("unsupported", null)]) {
      const world = pastWorld(abandoned());
      answer(world, "statusForThread", status);
      await withService(world, async ({ sweep }) => {
        assert.deepEqual((await sweep()).settled, ["thr_root"]);
      });
    }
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
        assert.deepEqual((await sweep()).settled, children === 24 ? ["thr_root"] : []);
      });
      assert.equal(world.archived.length, children === 24 ? 25 : 0);
    });
  }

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
      config: { idleDays: 7 },
    };
  }
  type Race = ReturnType<typeof race>;
  const sweepRace = async (state: Race) => {
    await withService(state.world, async ({ sweep }) => void (await sweep()), {
      readConfig: async () => state.config,
      readSnoozes: () => state.snoozes,
      readAutoSettleOverrides: () => new Map(state.overrides),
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
      answer(state.world, "landedCard", () => {
        change(state);
        return { ok: true, landed: { prs: [{ state: "merged" }] } };
      });
      assert.deepEqual(await sweepRace(state), []);
    });
  }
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
    answer(world, "landedCard", () => {
      controller.abort();
      return { ok: true, landed: { prs: [{ state: "merged" }] } };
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
          for (const { inspection, behavior } of [initial, harness]) {
            assert.equal(
              inspection.registrations.settingsDescriptors.autoSettleOnPrMerge,
              undefined,
            );
            if (behavior === harness.behavior)
              assert.deepEqual(await behavior.callRpc("listAutoSettle", {}), { overrides: {} });
          }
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
