import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { makeThreadResponse } from "@get-bb/plugin-sdk/testing";
import {
  createAutoSettleService,
  evaluateAutoSettleCandidates,
  hasLandedTitleMarker,
  parseAutoSettleIdleDays,
  selectNextActionThread,
  type SweepThread,
} from "../lib/auto-settle.ts";
import { withGtdPlugin } from "./helpers.ts";

const DAY_MS = 24 * 60 * 60 * 1000;

function sweepRows<Row extends { id: string }>(rows: Row[]) {
  return {
    sidebarPage: async () => ({ nextCursor: null, threads: rows }),
    list: async ({ threadIds, limit }: { threadIds?: readonly string[]; limit: number }) => {
      assert.ok(threadIds && threadIds.length > 0 && threadIds.length <= 200);
      assert.equal(limit, threadIds.length);
      return rows.filter((row) => threadIds.includes(row.id));
    },
  };
}

async function independentThreads({ threadIds }: { threadIds: readonly string[] }) {
  return { threads: threadIds.map((threadId) => ({ threadId, cascadeThreadIds: [] as string[] })) };
}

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
    statusChangedAt: 1_000,
    ...overrides,
  };
}

describe("auto-settle pure rules", () => {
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

  it("detects landed rocket title marker", () => {
    assert.equal(hasLandedTitleMarker("🚀 Fix login bug"), true);
    assert.equal(hasLandedTitleMarker("  🚀 Shipped"), true);
    assert.equal(hasLandedTitleMarker("Fix login bug"), false);
    assert.equal(hasLandedTitleMarker(null), false);
  });

  it("settles idle and PR-merged threads while respecting every safety guard", () => {
    const now = 100 * DAY_MS;
    const oldTs = now - 10 * DAY_MS;
    const recentTs = now - 1 * DAY_MS;

    const threads: SweepThread[] = [
      // Eligible: idle > 7 days
      makeSweepThread("thr_idle_old", {
        updatedAt: oldTs,
        latestAttentionAt: oldTs,
        statusChangedAt: oldTs,
      }),
      // Eligible: recent but PR merged via source-control
      makeSweepThread("thr_pr_merged", {
        updatedAt: recentTs,
        latestAttentionAt: recentTs,
        statusChangedAt: recentTs,
      }),
      // Eligible: recent with 🚀 landed title marker
      makeSweepThread("thr_rocket", {
        title: "🚀 Landed PR",
        updatedAt: recentTs,
        latestAttentionAt: recentTs,
        statusChangedAt: recentTs,
      }),
      // Ineligible: recent and not merged
      makeSweepThread("thr_recent", {
        updatedAt: recentTs,
        latestAttentionAt: recentTs,
        statusChangedAt: recentTs,
      }),
      // Guard: pinned
      makeSweepThread("thr_pinned", {
        pinnedAt: oldTs,
        updatedAt: oldTs,
        latestAttentionAt: oldTs,
        statusChangedAt: oldTs,
      }),
      // Guard: working status
      makeSweepThread("thr_working", {
        status: "active",
        updatedAt: oldTs,
        latestAttentionAt: oldTs,
        statusChangedAt: oldTs,
      }),
      // Guard: background workflow activity
      makeSweepThread("thr_bg_work", {
        isWorkingActivity: true,
        updatedAt: oldTs,
        latestAttentionAt: oldTs,
        statusChangedAt: oldTs,
      }),
      // Guard: pending user interaction / approval
      makeSweepThread("thr_pending_input", {
        hasPendingInteraction: true,
        updatedAt: oldTs,
        latestAttentionAt: oldTs,
        statusChangedAt: oldTs,
      }),
      // Guard: long-lived Captain root
      makeSweepThread("thr_captain", {
        originPluginId: "captain",
        parentThreadId: null,
        updatedAt: oldTs,
        latestAttentionAt: oldTs,
        statusChangedAt: oldTs,
      }),
      // Guard: snoozed
      makeSweepThread("thr_snoozed", {
        updatedAt: oldTs,
        latestAttentionAt: oldTs,
        statusChangedAt: oldTs,
      }),
      // Guard: watching a PR
      makeSweepThread("thr_watching_pr", {
        title: "🚀 Watching follow-up PR",
        updatedAt: oldTs,
        latestAttentionAt: oldTs,
        statusChangedAt: oldTs,
      }),
      // Guard: per-thread opt-out (never)
      makeSweepThread("thr_opt_out", {
        title: "🚀 Keep open",
        updatedAt: oldTs,
        latestAttentionAt: oldTs,
        statusChangedAt: oldTs,
      }),
      // Guard: parent of an ineligible (working) child
      makeSweepThread("thr_parent_blocked", {
        updatedAt: oldTs,
        latestAttentionAt: oldTs,
        statusChangedAt: oldTs,
      }),
      makeSweepThread("thr_child_working", {
        parentThreadId: "thr_parent_blocked",
        status: "active",
        updatedAt: oldTs,
        latestAttentionAt: oldTs,
        statusChangedAt: oldTs,
      }),
    ];

    const candidates = evaluateAutoSettleCandidates(
      threads,
      { idleDays: 7, onPrMerge: true },
      {
        now,
        snoozeByThreadId: new Map([
          [
            "thr_snoozed",
            { threadId: "thr_snoozed", snoozedAt: oldTs, snoozedUntil: now + DAY_MS },
          ],
        ]),
        autoSettleBehaviorByThreadId: new Map([["thr_opt_out", "never"]]),
        watchingPrThreadIds: new Set(["thr_watching_pr"]),
        mergedPrThreadIds: new Set(["thr_pr_merged"]),
      },
    );

    assert.deepEqual(candidates, [
      { threadId: "thr_idle_old", reason: "idle" },
      { threadId: "thr_pr_merged", reason: "pr-merged" },
      { threadId: "thr_rocket", reason: "pr-merged" },
    ]);
  });

  it("disables idle auto-settle when idleDays is 0 while still allowing PR merge", () => {
    const now = 100 * DAY_MS;
    const oldTs = now - 30 * DAY_MS;
    const candidates = evaluateAutoSettleCandidates(
      [
        makeSweepThread("thr_idle", { updatedAt: oldTs, latestAttentionAt: oldTs }),
        makeSweepThread("thr_merged", { updatedAt: now, latestAttentionAt: now }),
      ],
      { idleDays: 0, onPrMerge: true },
      {
        now,
        snoozeByThreadId: new Map(),
        autoSettleBehaviorByThreadId: new Map(),
        watchingPrThreadIds: new Set(),
        mergedPrThreadIds: new Set(["thr_merged"]),
      },
    );
    assert.deepEqual(candidates, [{ threadId: "thr_merged", reason: "pr-merged" }]);
  });
});

describe("auto-settle server RPCs, settings, sweep service, and nextActionThread", () => {
  for (const scenario of [
    "inventory",
    "missing watch",
    "unlisted child",
    "child opts out",
    "child starts work",
    "parent pinned",
    "parent loses marker",
    "child needs attention",
    "child missing",
    "child watched",
    "disabled",
    "new child",
    "opt in",
    "snooze",
    "safe",
  ]) {
    it(`checks the full archive family after watch reads and earlier writes (${scenario})`, async () => {
      const now = 10 * DAY_MS;
      const overrides = new Map<string, "never">();
      if (scenario === "opt in") overrides.set("parent", "never");
      const archived: string[] = [];
      const snoozes: { threadId: string; snoozedAt: number; snoozedUntil: number }[] = [];
      const row = (id: string, parentThreadId: string | null = null) => ({
        ...makeThreadResponse({
          id,
          parentThreadId,
          latestAttentionAt: now - 10,
          title: parentThreadId ? "Fresh" : "🚀 Done",
        }),
        activity: {
          activeBackgroundAgentCount: 0,
          activeBackgroundCommandCount: 0,
          activePlanModeCount: 0,
          activeWorkflowCount: 0,
        },
        hasPendingInteraction: false,
        queuedWork: "none",
      });
      const rows = [row("first"), row("parent"), row("child", "parent")];
      const current = () => archived.length > 0;
      await withGtdPlugin(
        {
          sdk: {
            plugins: {
              list: async () => {
                if (scenario === "inventory") throw new Error("offline");
                return { plugins: [{ id: "source-control", enabled: true, status: "running" }] };
              },
              callRpc: async ({ method, input }: { method: string; input?: unknown }) => {
                if (method !== "prWatches") return {};
                if (scenario === "opt in") overrides.clear();
                if (scenario === "snooze")
                  snoozes.push({
                    threadId: "parent",
                    snoozedAt: now,
                    snoozedUntil: now + DAY_MS,
                  });
                const { keys } = input as { keys: string[] };
                return Object.fromEntries(
                  keys
                    .filter((id) => scenario !== "missing watch" || id !== "parent")
                    .map((id) => [
                      id,
                      {
                        watches:
                          current() && scenario === "child watched" && id === "child"
                            ? [{ ended: false }]
                            : [],
                      },
                    ]),
                );
              },
            },
            threads: {
              ...sweepRows(rows),
              experimental_listCascade: async ({
                threadIds,
              }: {
                threadIds: readonly string[];
              }) => ({
                threads: threadIds.map((threadId) => ({
                  threadId,
                  cascadeThreadIds:
                    threadId === "parent"
                      ? scenario === "unlisted child" || (current() && scenario === "new child")
                        ? ["child", "unseen"]
                        : ["child"]
                      : [],
                })),
              }),
              archive: async ({ threadId }: { threadId: string }) => {
                archived.push(threadId);
                if (scenario === "child starts work") rows[2]!.activity.activeWorkflowCount++;
                if (scenario === "parent pinned") rows[1]!.pinnedAt = now;
                if (scenario === "parent loses marker") rows[1]!.title = "Reopened";
                if (scenario === "child needs attention") rows[2]!.hasPendingInteraction = true;
                if (scenario === "child missing") rows.pop();
                if (scenario === "child opts out") overrides.set("child", "never");
                return { ok: true, archivedThreadIds: [threadId] };
              },
            },
          },
        },
        async ({ bb }) => {
          const result = await createAutoSettleService({
            bb,
            now: () => now,
            readConfig: async () => ({
              idleDays: 0,
              onPrMerge: !(current() && scenario === "disabled"),
            }),
            readAutoSettleOverrides: () => new Map(overrides),
            readSnoozes: () => snoozes,
          }).sweep();
          const failed = scenario === "inventory" || scenario === "missing watch";
          assert.equal(result.skippedDueToWatchReadFailure, failed);
          assert.deepEqual(
            archived,
            failed ? [] : scenario === "safe" ? ["first", "parent"] : ["first"],
          );
        },
      );
    });
  }

  for (const children of [24, 25]) {
    it(`counts all ${children} children against the 25-thread archive budget`, async () => {
      const members = Array.from({ length: children }, (_, i) => `child-${i}`);
      const ids = ["parent", ...members];
      const rows = ids.map((id) => ({
        ...makeThreadResponse({
          id,
          title: id === "parent" ? "🚀 Done" : "Fresh",
          parentThreadId: id === "parent" ? null : "parent",
        }),
        activity: {
          activeBackgroundAgentCount: 0,
          activeBackgroundCommandCount: 0,
          activePlanModeCount: 0,
          activeWorkflowCount: 0,
        },
        hasPendingInteraction: false,
      }));
      const written: string[] = [];
      await withGtdPlugin(
        {
          sdk: {
            plugins: { list: async () => ({ plugins: [] }) },
            threads: {
              ...sweepRows(rows),
              experimental_listCascade: async () => ({
                threads: [{ threadId: "parent", cascadeThreadIds: members }],
              }),
              archive: async ({ threadId }) => {
                written.push(threadId);
                return { ok: true, archivedThreadIds: ids };
              },
            },
          },
        },
        async ({ bb }) => {
          await createAutoSettleService({
            bb,
            readConfig: async () => ({ idleDays: 0, onPrMerge: true }),
            readAutoSettleOverrides: () => new Map(),
            readSnoozes: () => [],
          }).sweep();
        },
      );
      assert.deepEqual(written, children === 24 ? ["parent"] : []);
    });
  }

  it("registers settings defaults and auto-settle background service", async () => {
    await withGtdPlugin(async ({ harness }) => {
      const descriptors = harness.inspection.registrations.settingsDescriptors;
      assert.equal(descriptors.autoSettleIdleDays?.default, "7");
      assert.equal(descriptors.autoSettleOnPrMerge?.default, true);
      assert.equal(descriptors.enableThreadGroups?.default, true);
      assert.equal(
        harness.inspection.registrations.services.some((s) => s.name === "auto-settle"),
        true,
      );
    });
  });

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

  it("opts a thread out of auto-settle when manually un-settled (thread.unarchived)", async () => {
    const now = 50 * DAY_MS;
    const oldTs = now - 10 * DAY_MS;
    const archived: string[] = [];

    await withGtdPlugin(
      {
        sdk: {
          plugins: { list: async () => ({ plugins: [] }) },
          threads: {
            experimental_listCascade: independentThreads,
            ...sweepRows([
              {
                ...makeThreadResponse({
                  id: "thr_unsettled",
                  title: "🚀 Landed PR",
                  updatedAt: oldTs,
                  latestAttentionAt: oldTs,
                }),
                activity: {
                  activeBackgroundAgentCount: 0,
                  activeBackgroundCommandCount: 0,
                  activePlanModeCount: 0,
                  activeWorkflowCount: 0,
                },
                hasPendingInteraction: false,
                queuedWork: "none",
                statusChangedAt: oldTs,
              },
            ]),
            archive: async ({ threadId }: { threadId: string }) => {
              archived.push(threadId);
              return { ok: true, archivedThreadIds: [threadId] };
            },
          },
        },
      },
      async ({ bb, harness }) => {
        // Hidden threads unarchived by infrastructure are ignored.
        await harness.behavior.emitThreadEvent("thread.unarchived", {
          thread: makeThreadResponse({ id: "thr_hidden", visibility: "hidden" }),
        });
        assert.deepEqual(await harness.behavior.callRpc("listAutoSettle", {}), { overrides: {} });

        const invalidationsBefore = harness.inspection.experimental_rpcInvalidations.length;
        await harness.behavior.emitThreadEvent("thread.unarchived", {
          thread: makeThreadResponse({ id: "thr_unsettled", title: "🚀 Landed PR" }),
        });
        assert.deepEqual(await harness.behavior.callRpc("listAutoSettle", {}), {
          overrides: { thr_unsettled: "never" },
        });
        const invalidationsAfterFirst = harness.inspection.experimental_rpcInvalidations.length;
        assert.ok(invalidationsAfterFirst > invalidationsBefore);

        // Repeating thread.unarchived is idempotent and does not redundantly invalidate.
        await harness.behavior.emitThreadEvent("thread.unarchived", {
          thread: makeThreadResponse({ id: "thr_unsettled", title: "🚀 Landed PR" }),
        });
        assert.equal(
          harness.inspection.experimental_rpcInvalidations.length,
          invalidationsAfterFirst,
        );

        // Subsequent sweeps never re-settle the un-settled thread (even idle + 🚀).
        const overrides = (await harness.behavior.callRpc("listAutoSettle", {})) as {
          overrides: Record<string, "default" | "never">;
        };
        const svc = createAutoSettleService({
          bb,
          readConfig: async () => ({ idleDays: 7, onPrMerge: true }),
          readSnoozes: () => [],
          readAutoSettleOverrides: () => new Map(Object.entries(overrides.overrides)),
          now: () => now,
        });
        const firstSweep = await svc.sweep();
        assert.deepEqual(firstSweep.settled, []);
        assert.deepEqual(archived, []);

        // User can still explicitly re-enable Auto-settle → Default.
        await harness.behavior.callRpc("setAutoSettle", {
          threadId: "thr_unsettled",
          behavior: "default",
        });
        assert.deepEqual(await harness.behavior.callRpc("listAutoSettle", {}), { overrides: {} });
        const afterReset = (await harness.behavior.callRpc("listAutoSettle", {})) as {
          overrides: Record<string, "default" | "never">;
        };
        const svcAfterReset = createAutoSettleService({
          bb,
          readConfig: async () => ({ idleDays: 7, onPrMerge: true }),
          readSnoozes: () => [],
          readAutoSettleOverrides: () => new Map(Object.entries(afterReset.overrides)),
          now: () => now,
        });
        const secondSweep = await svcAfterReset.sweep();
        assert.deepEqual(secondSweep.settled, [{ threadId: "thr_unsettled", reason: "pr-merged" }]);
        assert.deepEqual(archived, ["thr_unsettled"]);
      },
    );
  });

  it("honors a mid-sweep opt-out that lands while Source Control RPCs are in flight", async () => {
    const now = 50 * DAY_MS;
    const oldTs = now - 10 * DAY_MS;
    const archived: string[] = [];
    const overrides = new Map<string, "default" | "never">();

    await withGtdPlugin(
      {
        sdk: {
          plugins: {
            list: async () => ({
              plugins: [{ id: "source-control", enabled: true, status: "running" }],
            }),
            callRpc: async ({ method, input }: { method: string; input?: unknown }) => {
              const keys = (input as { keys: string[] }).keys;
              if (method === "prWatches") {
                // Simulate the user un-settling / opting out thr_race during the RPC wait.
                overrides.set("thr_race", "never");
                return Object.fromEntries(keys.map((id) => [id, { watches: [] }]));
              }
              if (method === "statusForThread") {
                return Object.fromEntries(keys.map((id) => [id, { state: "none" }]));
              }
              throw new Error(`Unexpected RPC ${method}`);
            },
          },
          threads: {
            experimental_listCascade: independentThreads,
            ...sweepRows([
              {
                ...makeThreadResponse({
                  id: "thr_race",
                  updatedAt: oldTs,
                  latestAttentionAt: oldTs,
                }),
                activity: {
                  activeBackgroundAgentCount: 0,
                  activeBackgroundCommandCount: 0,
                  activePlanModeCount: 0,
                  activeWorkflowCount: 0,
                },
                hasPendingInteraction: false,
                queuedWork: "none",
                statusChangedAt: oldTs,
              },
            ]),
            archive: async ({ threadId }: { threadId: string }) => {
              archived.push(threadId);
              return { ok: true, archivedThreadIds: [threadId] };
            },
          },
        },
      },
      async ({ bb }) => {
        const svc = createAutoSettleService({
          bb,
          readConfig: async () => ({ idleDays: 7, onPrMerge: true }),
          readSnoozes: () => [],
          readAutoSettleOverrides: () => new Map(overrides),
          now: () => now,
        });
        const result = await svc.sweep();
        assert.deepEqual(result.settled, []);
        assert.deepEqual(archived, []);
      },
    );
  });

  it("runs a bounded sweep against source-control RPCs and disposes cleanly on abort", async () => {
    const now = 50 * DAY_MS;
    const oldTs = now - 10 * DAY_MS;
    const recentTs = now - 60_000;
    const archived: string[] = [];

    await withGtdPlugin(
      {
        sdk: {
          plugins: {
            list: async () => ({
              plugins: [{ id: "source-control", enabled: true, status: "running" }],
            }),
            callRpc: async ({ method, input }: { method: string; input?: unknown }) => {
              const keys = (input as { keys: string[] }).keys;
              if (method === "prWatches") {
                return Object.fromEntries(
                  keys.map((id) => [
                    id,
                    { watches: id === "thr_watched" ? [{ ended: false }] : [] },
                  ]),
                );
              }
              if (method === "statusForThread") {
                return Object.fromEntries(
                  keys.map((id) => [
                    id,
                    id === "thr_merged"
                      ? { state: "change", pullRequest: { state: "merged" } }
                      : { state: "none" },
                  ]),
                );
              }
              throw new Error(`Unexpected RPC ${method}`);
            },
          },
          threads: {
            experimental_listCascade: independentThreads,
            ...sweepRows([
              {
                ...makeThreadResponse({
                  id: "thr_idle",
                  updatedAt: oldTs,
                  latestAttentionAt: oldTs,
                }),
                activity: {
                  activeBackgroundAgentCount: 0,
                  activeBackgroundCommandCount: 0,
                  activePlanModeCount: 0,
                  activeWorkflowCount: 0,
                },
                hasPendingInteraction: false,
                queuedWork: "none",
                statusChangedAt: oldTs,
              },
              {
                ...makeThreadResponse({
                  id: "thr_merged",
                  updatedAt: recentTs,
                  latestAttentionAt: recentTs,
                }),
                activity: {
                  activeBackgroundAgentCount: 0,
                  activeBackgroundCommandCount: 0,
                  activePlanModeCount: 0,
                  activeWorkflowCount: 0,
                },
                hasPendingInteraction: false,
                queuedWork: "none",
                statusChangedAt: recentTs,
              },
              {
                ...makeThreadResponse({
                  id: "thr_watched",
                  title: "🚀 Watched PR",
                  updatedAt: oldTs,
                  latestAttentionAt: oldTs,
                }),
                activity: {
                  activeBackgroundAgentCount: 0,
                  activeBackgroundCommandCount: 0,
                  activePlanModeCount: 0,
                  activeWorkflowCount: 0,
                },
                hasPendingInteraction: false,
                queuedWork: "none",
                statusChangedAt: oldTs,
              },
            ]),
            archive: async ({ threadId }: { threadId: string }) => {
              archived.push(threadId);
              return { ok: true, archivedThreadIds: [threadId] };
            },
          },
        },
      },
      async ({ bb }) => {
        const svc = createAutoSettleService({
          bb,
          readConfig: async () => ({ idleDays: 7, onPrMerge: true }),
          readSnoozes: () => [],
          readAutoSettleOverrides: () => new Map(),
          now: () => now,
          initialDelayMs: 60_000,
          intervalMs: 60_000,
        });

        const result = await svc.sweep();
        assert.equal(result.skippedDueToWatchReadFailure, false);
        assert.deepEqual(archived, ["thr_idle", "thr_merged"]);

        // Background service starts and resolves cleanly on abort.
        const controller = new AbortController();
        const running = svc.service.start(controller.signal);
        controller.abort();
        await running;
      },
    );
  });

  it("fails closed when source-control is running but prWatches throws", async () => {
    const now = 50 * DAY_MS;
    const oldTs = now - 10 * DAY_MS;
    const archived: string[] = [];

    await withGtdPlugin(
      {
        sdk: {
          plugins: {
            list: async () => ({
              plugins: [{ id: "source-control", enabled: true, status: "running" }],
            }),
            callRpc: async () => {
              throw new Error("timeout");
            },
          },
          threads: {
            sidebarPage: async () => ({
              nextCursor: null,
              threads: [
                {
                  ...makeThreadResponse({
                    id: "thr_old",
                    updatedAt: oldTs,
                    latestAttentionAt: oldTs,
                  }),
                  activity: {
                    activeBackgroundAgentCount: 0,
                    activeBackgroundCommandCount: 0,
                    activePlanModeCount: 0,
                    activeWorkflowCount: 0,
                  },
                  hasPendingInteraction: false,
                  queuedWork: "none",
                  statusChangedAt: oldTs,
                },
              ],
            }),
            archive: async ({ threadId }: { threadId: string }) => {
              archived.push(threadId);
              return { ok: true, archivedThreadIds: [threadId] };
            },
          },
        },
      },
      async ({ bb }) => {
        const svc = createAutoSettleService({
          bb,
          readConfig: async () => ({ idleDays: 7, onPrMerge: true }),
          readSnoozes: () => [],
          readAutoSettleOverrides: () => new Map(),
          now: () => now,
        });
        const result = await svc.sweep();
        assert.equal(result.skippedDueToWatchReadFailure, true);
        assert.deepEqual(archived, []);
      },
    );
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
