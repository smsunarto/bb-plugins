// The Blocked marks: who can make one, what ends it, and what outlives a restart.
// Where a marked thread is drawn is in blocked-list.test.ts.
import assert from "node:assert/strict";
import { afterEach, describe, it, vi } from "vite-plus/test";
import {
  makePluginAgentConfigurationContext,
  makeThreadResponse,
} from "@get-bb/plugin-sdk/testing";
import plugin from "../server.ts";
import { type BlockedMark } from "../lib/blocked-line.ts";
import { deferred, type GtdPluginHost, withGtdPlugin } from "./helpers.ts";

type Harness = GtdPluginHost["harness"];
interface StoredEvent {
  seq: number;
  type: string;
  data: { parentToolCallId?: string };
}
interface EventsArgs {
  threadId: string;
  types?: string[];
  afterSeq?: number;
  order?: "asc" | "desc";
  limit: number;
  signal?: AbortSignal;
}

/** bb as the marks read it: its threads, and each one's stored events. */
function makeWorld(...ids: string[]) {
  const threads = ids.map((id) => makeThreadResponse({ id, title: `Title of ${id}` }));
  const events = new Map<string, StoredEvent[]>();
  let seq = 0;
  const world = {
    threads,
    offline: false,
    /** Runs while a read of the events is out. */
    duringEvents: async (_args: EventsArgs) => {},
    thread: (id: string) => threads.find((thread) => thread.id === id)!,
    record(threadId: string, type: string, data: StoredEvent["data"] = {}) {
      events.set(threadId, [...(events.get(threadId) ?? []), { seq: ++seq, type, data }]);
    },
    sdk: {
      threads: {
        get: async ({ threadId }: { threadId: string }) => world.thread(threadId),
        list: async (args: {
          threadIds?: string[];
          archived?: boolean;
          parentThreadId?: string;
        }) => {
          if (world.offline) throw new Error("offline");
          return threads.filter(
            (thread) =>
              (args.threadIds?.includes(thread.id) ?? true) &&
              (args.parentThreadId === undefined ||
                thread.parentThreadId === args.parentThreadId) &&
              (args.archived !== false || thread.archivedAt === null),
          );
        },
        events: {
          list: async (args: EventsArgs) => {
            const { threadId, types, afterSeq = 0, order, limit } = args;
            if (world.offline) throw new Error("offline");
            const found = (events.get(threadId) ?? []).filter(
              (event) => event.seq > afterSeq && (types?.includes(event.type) ?? true),
            );
            await world.duringEvents(args);
            return (order === "desc" ? found.reverse() : found).slice(0, limit);
          },
        },
      },
    },
  };
  return world;
}
type World = ReturnType<typeof makeWorld>;

const withWorld = (world: World, run: (harness: Harness) => Promise<void>) =>
  withGtdPlugin(
    { agentSkillIds: ["configure-gtd-naming"], sdk: world.sdk as never },
    ({ harness }) => run(harness),
  );

afterEach(() => void vi.useRealTimers());
/** Lets every promise already under way finish, under fake timers too. */
const settle = async () => {
  for (let round = 0; round < 200; round++) await Promise.resolve();
};

const mark = (harness: Harness, threadId: string, reason: string) =>
  harness.behavior.callAgentTool("mark_blocked", { reason }, { threadId });
const marks = async (harness: Harness) =>
  ((await harness.behavior.callRpc("listBlocked", {})) as { marks: BlockedMark[] }).marks;
const reasons = async (harness: Harness) =>
  Object.fromEntries((await marks(harness)).map(({ threadId, reason }) => [threadId, reason]));

/** A turn starts: bb stores its start, then says the thread is active. */
async function startTurn(world: World, harness: Harness, threadId: string) {
  world.record(threadId, "turn/started");
  await harness.behavior.emitThreadEvent("thread.active", { thread: world.thread(threadId) });
}
const endTurn = async (world: World, harness: Harness, threadId: string) => {
  world.record(threadId, "turn/completed");
  await harness.behavior.emitThreadEvent("thread.idle", {
    thread: world.thread(threadId),
    lastAssistantText: null,
  });
};

/** Runs the service that checks the marks, and lets its first round end. */
async function checkOnce(harness: Harness) {
  const service = harness.behavior.runService("blocked-marks");
  await new Promise((resolve) => setTimeout(resolve, 20));
  service.controller.abort();
  await service.done;
}

/** A thread that marked itself in its first turn, which then ended. */
async function block(world: World, harness: Harness, threadId = "thr_a", reason = "A review") {
  await startTurn(world, harness, threadId);
  await mark(harness, threadId, reason);
  await endTurn(world, harness, threadId);
}

describe("mark_blocked", () => {
  it("is left out of a hidden thread, which the sidebar never lists", async () => {
    const world = makeWorld("thr_hidden", "thr_a");
    world.thread("thr_hidden").visibility = "hidden";
    await withWorld(world, async (harness) => {
      const offered = async (id: string) => {
        const { tools } = await harness.behavior.resolveAgentConfiguration(
          makePluginAgentConfigurationContext({ thread: { id } }),
        );
        return tools.map(({ name }) => name);
      };
      for (const thread of world.threads)
        await harness.behavior.emitThreadEvent("thread.created", { thread });
      assert.deepEqual(await offered("thr_hidden"), []);
      assert.deepEqual(await offered("thr_a"), ["mark_blocked"]);
    });
  });
});

describe("a mark", () => {
  for (const [what, later, left] of [
    ["replacement", "The deploy", { thr_a: "The deploy" }],
    ["withdrawal", "", {}],
  ] as const) {
    it(`gives way to a later ${what}, however late the earlier call lands`, async () => {
      const world = makeWorld("thr_a", "thr_b");
      await withWorld(world, async (harness) => {
        await block(world, harness, "thr_a", "Before");
        const release = deferred();
        world.duringEvents = async () => {
          world.duringEvents = async () => {};
          await release.promise;
        };
        const slow = mark(harness, "thr_a", "A review");
        await mark(harness, "thr_a", later);
        await mark(harness, "thr_b", "Its own");
        release.resolve();
        assert.match(String(await slow), /^Not marked/);
        assert.deepEqual(await reasons(harness), { ...left, thr_b: "Its own" });
      });
    });
  }

  it("goes with a snooze of its family, and waking does not bring it back", async () => {
    const world = makeWorld("thr_a", "thr_child", "thr_other");
    world.thread("thr_child").parentThreadId = "thr_a";
    await withWorld(world, async (harness) => {
      for (const { id } of world.threads) await block(world, harness, id);
      await harness.behavior.callRpc("snooze", {
        threadId: "thr_a",
        snoozedUntil: Date.now() + 60_000,
      });
      assert.deepEqual(Object.keys(await reasons(harness)), ["thr_other"]);
      await harness.behavior.callRpc("unsnooze", { threadId: "thr_a" });
      assert.deepEqual(Object.keys(await reasons(harness)), ["thr_other"]);
    });
  });

  it("goes on a restart when a turn, an archive or a delete happened meanwhile", async () => {
    const world = makeWorld("thr_a", "thr_turn", "thr_archived", "thr_deleted");
    await withWorld(world, async (first) => {
      for (const { id } of world.threads) await block(world, first, id);
      world.record("thr_turn", "turn/started");
      world.thread("thr_archived").archivedAt = 5;
      world.threads.pop();
      const { harness } = await first.lifecycle.reload(plugin);
      await checkOnce(harness);
      assert.deepEqual(Object.keys(await reasons(harness)), ["thr_a"]);
    });
  });

  it("stays when its own check fails, which is tried again without another turn", async () => {
    const world = makeWorld("thr_a", "thr_b", "thr_c");
    await withWorld(world, async (harness) => {
      for (const { id } of world.threads) await block(world, harness, id);
      world.record("thr_a", "turn/started");
      world.record("thr_b", "turn/started");
      // The thread list answers; one thread's events don't, once.
      let failures = 0;
      world.duringEvents = async () => {
        if (failures++ === 0) throw new Error("offline");
      };
      vi.useFakeTimers();
      const service = harness.behavior.runService("blocked-marks");
      await settle();
      assert.equal((await marks(harness)).length, 2);
      vi.advanceTimersByTime(30_000);
      await settle();
      assert.deepEqual(Object.keys(await reasons(harness)), ["thr_c"]);

      // The same for the check a turn's own start makes, long after the first round.
      world.record("thr_c", "turn/started");
      world.offline = true;
      await harness.behavior.emitThreadEvent("thread.active", { thread: world.thread("thr_c") });
      await settle();
      assert.deepEqual(Object.keys(await reasons(harness)), ["thr_c"]);
      world.offline = false;
      vi.advanceTimersByTime(30_000);
      await settle();
      assert.deepEqual(await reasons(harness), {});
      service.controller.abort();
      await service.done;
    });
  });

  it("is left unchecked, without a warning, once the plugin stops", async () => {
    const world = makeWorld("thr_a", "thr_b");
    await withWorld(world, async (harness) => {
      for (const { id } of world.threads) await block(world, harness, id);
      for (const { id } of world.threads) world.record(id, "turn/started");
      const read: string[] = [];
      const service = harness.behavior.runService("blocked-marks");
      const done = deferred();
      // bb's own client rejects a call whose signal ends; `signal` must reach it.
      world.duringEvents = async ({ threadId, signal }) => {
        read.push(threadId);
        await new Promise((_, reject) => {
          signal!.addEventListener("abort", () => reject(signal!.reason));
          done.resolve();
        });
      };
      await done.promise;
      service.controller.abort();
      await service.done;
      assert.equal(read.length, 1);
      assert.equal((await marks(harness)).length, 2);
      assert.deepEqual(
        harness.inspection.logEntries.filter(({ level }) => level === "warn"),
        [],
      );
    });
  });
});

describe("bb gtd-sidebar blocked", () => {
  it("lists the blocked threads, newest first, with their reasons", async () => {
    const world = makeWorld("thr_a", "thr_b");
    await withWorld(world, async (harness) => {
      const run = () => harness.behavior.runCli(["blocked"]);
      assert.equal((await run()).stdout, "No blocked threads.\n");
      await block(world, harness, "thr_a", "A review");
      await new Promise((resolve) => setTimeout(resolve, 2));
      await block(world, harness, "thr_b", "The deploy");
      const { exitCode, stdout } = await run();
      assert.equal(exitCode, 0);
      assert.equal(stdout, "thr_b  Title of thr_b: The deploy\nthr_a  Title of thr_a: A review\n");
      world.thread("thr_b").title = "  ";
      assert.match((await run()).stdout!, /^thr_b {2}Untitled: The deploy\n/);
    });
  });
});
