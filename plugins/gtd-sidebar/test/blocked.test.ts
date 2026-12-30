// The Blocked marks: who can make one, what ends it, and what outlives a restart.
// Where a marked thread is drawn is in blocked-list.test.ts.
import assert from "node:assert/strict";
import { afterEach, describe, it, jest } from "bun:test";
import {
  createFakePluginHost,
  makePluginAgentConfigurationContext,
  makeThreadResponse,
} from "@get-bb/plugin-sdk/testing";
import plugin from "../server.ts";
import { registerMarkBlocked } from "../lib/blocked-agent.ts";
import { BLOCKED_MIGRATIONS, createBlockedMarks } from "../lib/blocked-marks.ts";
import { plainLine, type BlockedMark } from "../lib/blocked-line.ts";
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

afterEach(() => void jest.useRealTimers());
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
  it("is always listed, for agents that defer tools behind a search", () => {
    let tool: { experimental_alwaysListed?: boolean } | undefined;
    registerMarkBlocked(
      { agents: { registerTool: (registered: typeof tool) => (tool = registered) } } as never,
      {} as never,
    );
    assert.equal(tool?.experimental_alwaysListed, true);
  });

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

  it("is offered to every thread, root or not, on every provider", async () => {
    await withWorld(makeWorld(), async (harness) => {
      for (const parentThreadId of [null, "thr_parent"]) {
        for (const id of ["claude-code", "codex", "acp-antigravity"]) {
          const { tools } = await harness.behavior.resolveAgentConfiguration(
            makePluginAgentConfigurationContext({ thread: { parentThreadId }, provider: { id } }),
          );
          assert.deepEqual(
            tools.map(({ name }) => name),
            ["mark_blocked"],
          );
          assert.match(tools[0]!.instructions ?? "", /`mark_blocked`/);
        }
      }
    });
  });

  it("marks the calling thread, replaces its line, and takes it back", async () => {
    const world = makeWorld("thr_a", "thr_b");
    await withWorld(world, async (harness) => {
      const told = () => harness.inspection.experimental_rpcInvalidations;
      assert.equal(
        await mark(harness, "thr_a", "A review of #12"),
        "Blocked once this turn ends: A review of #12",
      );
      assert.deepEqual(await reasons(harness), { thr_a: "A review of #12" });
      await mark(harness, "thr_a", "The deploy");
      assert.deepEqual(await reasons(harness), { thr_a: "The deploy" });
      assert.equal(await mark(harness, "thr_b", " "), "Was not blocked.");
      assert.equal(told().length, 2);
      assert.equal(await mark(harness, "thr_a", ""), "No longer blocked.");
      assert.deepEqual(await reasons(harness), {});
      // Every window reads again after each change.
      assert.deepEqual(told(), [["blocked"], ["blocked"], ["blocked"]]);
    });
  });

  it("takes no other thread's id, and nothing else can make a mark", async () => {
    const world = makeWorld("thr_a", "thr_b");
    await withWorld(world, async (harness) => {
      await harness.behavior.callAgentTool(
        "mark_blocked",
        { reason: "A review", threadId: "thr_b" },
        { threadId: "thr_a" },
      );
      assert.deepEqual(await reasons(harness), { thr_a: "A review" });
      assert.deepEqual(
        harness.inspection.registrations.rpcMethods.filter((method) => /block/i.test(method)),
        ["listBlocked", "clearBlocked"],
      );
    });
  });

  it("keeps the reason one plain line of at most 200 characters", async () => {
    const world = makeWorld("thr_a");
    await withWorld(world, async (harness) => {
      await mark(harness, "thr_a", "  **A**\n\n<b>review</b>\t\u0000of\u202E #12  ");
      assert.deepEqual(await reasons(harness), { thr_a: "**A** <b>review</b> of #12" });
      await assert.rejects(async () => mark(harness, "thr_a", "x".repeat(201)));
      await assert.rejects(async () =>
        harness.behavior.callAgentTool("mark_blocked", {}, { threadId: "thr_a" }),
      );
      assert.deepEqual(await reasons(harness), { thr_a: "**A** <b>review</b> of #12" });
    });
  });
});

describe("a reason", () => {
  it("has no character nobody sees, and keeps the joiner inside an emoji", () => {
    for (const blank of ["\u200b", " \u2060\ufeff ", "\u200d", "\u00ad\u200c\n"])
      assert.equal(plainLine(blank), "");
    assert.equal(plainLine("re\u200bview\u200d of\u2028#12"), "review of #12");
    for (const emoji of ["👩‍👩‍👧", "🧑🏽‍💻", "❤️‍🔥"])
      assert.equal(plainLine(`Ask ${emoji}\u200d`), `Ask ${emoji}`);
  });
});

describe("a mark", () => {
  it("lasts through its own turn's end, a steer, a reconnect and a subagent's turn", async () => {
    const world = makeWorld("thr_a");
    await withWorld(world, async (harness) => {
      await startTurn(world, harness, "thr_a");
      await mark(harness, "thr_a", "A review");
      world.record("thr_a", "client/turn/requested");
      world.record("thr_a", "turn/started", { parentToolCallId: "call_1" });
      await harness.behavior.emitThreadEvent("thread.active", { thread: world.thread("thr_a") });
      await endTurn(world, harness, "thr_a");
      assert.deepEqual(await reasons(harness), { thr_a: "A review" });
    });
  });

  it("goes when a new turn starts, and the agent can make another", async () => {
    const world = makeWorld("thr_a", "thr_b");
    await withWorld(world, async (harness) => {
      await block(world, harness);
      await block(world, harness, "thr_b", "The deploy");
      await startTurn(world, harness, "thr_a");
      assert.deepEqual(await reasons(harness), { thr_b: "The deploy" });
      await mark(harness, "thr_a", "Still the review");
      await endTurn(world, harness, "thr_a");
      assert.deepEqual(await reasons(harness), { thr_a: "Still the review", thr_b: "The deploy" });
    });
  });

  it("goes when the turn's start is only seen at its end", async () => {
    const world = makeWorld("thr_a");
    await withWorld(world, async (harness) => {
      await block(world, harness);
      // Behind more subagent turns than one page holds.
      for (let i = 0; i < 150; i++)
        world.record("thr_a", "turn/started", { parentToolCallId: `call_${i}` });
      world.record("thr_a", "turn/started");
      await endTurn(world, harness, "thr_a");
      assert.deepEqual(await reasons(harness), {});
    });
  });

  it("made while an older one is being checked stays", async () => {
    const world = makeWorld("thr_a");
    await withWorld(world, async (harness) => {
      await block(world, harness);
      const reading = deferred();
      const release = deferred();
      world.duringEvents = async () => {
        world.duringEvents = async () => {};
        reading.resolve();
        await release.promise;
      };
      const checked = startTurn(world, harness, "thr_a");
      await reading.promise;
      await mark(harness, "thr_a", "Something new");
      release.resolve();
      await checked;
      assert.deepEqual(await reasons(harness), { thr_a: "Something new" });
    });
  });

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

  it("still on its way gives way to a removal, though there was nothing to remove", async () => {
    const world = makeWorld("thr_a");
    await withWorld(world, async (harness) => {
      const release = deferred();
      world.duringEvents = () => release.promise;
      const slow = mark(harness, "thr_a", "A review");
      await harness.behavior.callRpc("clearBlocked", { threadId: "thr_a" });
      release.resolve();
      await slow;
      assert.deepEqual(await reasons(harness), {});
    });
  });

  it("is not made by a call that was stopped", async () => {
    const world = makeWorld("thr_a");
    await withWorld(world, async (harness) => {
      const controller = new AbortController();
      world.duringEvents = async () => controller.abort();
      await assert.rejects(async () =>
        harness.behavior.callAgentTool(
          "mark_blocked",
          { reason: "A review" },
          { threadId: "thr_a", signal: controller.signal },
        ),
      );
      assert.deepEqual(await reasons(harness), {});
    });
  });

  it("goes at once when the user takes it back, once however often they click", async () => {
    const world = makeWorld("thr_a", "thr_b");
    await withWorld(world, async (harness) => {
      await block(world, harness);
      await block(world, harness, "thr_b");
      const told = harness.inspection.experimental_rpcInvalidations.length;
      for (let click = 0; click < 2; click++)
        await harness.behavior.callRpc("clearBlocked", { threadId: "thr_a" });
      assert.deepEqual(Object.keys(await reasons(harness)), ["thr_b"]);
      assert.equal(harness.inspection.experimental_rpcInvalidations.length, told + 1);
    });
  });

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

  it("stays, with no snooze written, when the two can't be written together", async () => {
    const world = makeWorld("thr_a");
    await withGtdPlugin({ sdk: world.sdk as never }, async ({ bb, harness }) => {
      await block(world, harness);
      bb.storage.database().exec(
        `CREATE TRIGGER keep BEFORE DELETE ON thread_blocked
           BEGIN SELECT RAISE(ABORT, 'disk full'); END`,
      );
      const told = harness.inspection.experimental_rpcInvalidations.length;
      const release = deferred();
      world.duringEvents = () => release.promise;
      const replacement = mark(harness, "thr_a", "The deploy");
      const snoozedUntil = Date.now() + 60_000;
      await assert.rejects(async () =>
        harness.behavior.callRpc("snooze", { threadId: "thr_a", snoozedUntil }),
      );
      await assert.rejects(async () =>
        harness.behavior.callRpc("clearBlocked", { threadId: "thr_a" }),
      );
      assert.deepEqual(await harness.behavior.callRpc("listLifecycle", {}), { rows: [] });
      assert.deepEqual(await reasons(harness), { thr_a: "A review" });
      assert.equal(harness.inspection.experimental_rpcInvalidations.length, told);
      // Nor do they stop a mark that was on its way.
      release.resolve();
      await replacement;
      assert.deepEqual(await reasons(harness), { thr_a: "The deploy" });
    });
  });

  // Settling is bb's archive, so this is Settle, Archive and Delete alike.
  for (const event of ["thread.archived", "thread.deleted"] as const) {
    it(`goes with ${event}`, async () => {
      const world = makeWorld("thr_a", "thr_b");
      await withWorld(world, async (harness) => {
        await block(world, harness);
        await block(world, harness, "thr_b");
        await harness.behavior.emitThreadEvent(event, { thread: world.thread("thr_a") });
        assert.deepEqual(Object.keys(await reasons(harness)), ["thr_b"]);
      });
    });
  }

  it("costs an unmarked thread's archive no write", () => {
    const wrote: string[] = [];
    const { bb } = createFakePluginHost({ pluginId: "gtd-sidebar" });
    const db = bb.storage.database();
    db.exec(BLOCKED_MIGRATIONS[0]!);
    const counted = {
      prepare(sql: string) {
        const statement = db.prepare(sql);
        return {
          all: (...args: unknown[]) => statement.all(...args),
          get: (...args: unknown[]) => statement.get(...args),
          run(...args: unknown[]) {
            wrote.push(sql.trim().split(" ")[0]!);
            return statement.run(...args);
          },
        };
      },
      transaction(work: () => void) {
        const run = db.transaction(work);
        return (...args: []) => {
          wrote.push("transaction");
          return run(...args);
        };
      },
    };
    const marks = createBlockedMarks(bb, counted as never, () => {});
    assert.equal(marks.clear(["thr_a", "thr_b"]), false);
    assert.deepEqual(wrote, []);
    let snoozed = false;
    assert.equal(
      marks.clear(["thr_a"], () => (snoozed = true)),
      false,
    );
    assert.ok(snoozed);
    assert.deepEqual(wrote, ["transaction"]);
    db.exec("INSERT INTO thread_blocked VALUES ('thr_b', 'A review', 1, 1)");
    wrote.length = 0;
    assert.equal(marks.clear(["thr_a", "thr_b"]), true);
    assert.deepEqual(wrote, ["transaction", "DELETE"]);
  });

  it("keeps its reason, time and order across a restart", async () => {
    const world = makeWorld("thr_a", "thr_b", "thr_c");
    await withWorld(world, async (first) => {
      for (const { id } of world.threads) {
        await block(world, first, id, `Reason of ${id}`);
        await new Promise((resolve) => setTimeout(resolve, 2));
      }
      const before = await marks(first);
      assert.deepEqual(
        before.map(({ threadId }) => threadId),
        ["thr_c", "thr_b", "thr_a"],
      );
      const { harness } = await first.lifecycle.reload(plugin);
      await checkOnce(harness);
      assert.deepEqual(await marks(harness), before);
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
      jest.useFakeTimers();
      const service = harness.behavior.runService("blocked-marks");
      await settle();
      assert.equal((await marks(harness)).length, 2);
      jest.advanceTimersByTime(30_000);
      await settle();
      assert.deepEqual(Object.keys(await reasons(harness)), ["thr_c"]);

      // The same for the check a turn's own start makes, long after the first round.
      world.record("thr_c", "turn/started");
      world.offline = true;
      await harness.behavior.emitThreadEvent("thread.active", { thread: world.thread("thr_c") });
      await settle();
      assert.deepEqual(Object.keys(await reasons(harness)), ["thr_c"]);
      world.offline = false;
      jest.advanceTimersByTime(30_000);
      await settle();
      assert.deepEqual(await reasons(harness), {});
      service.controller.abort();
      await service.done;
    });
  });

  it("is checked with one word to the windows a round, and none when nothing changed", async () => {
    const world = makeWorld("thr_a", "thr_b", "thr_archived", "thr_c");
    await withWorld(world, async (harness) => {
      for (const { id } of world.threads) await block(world, harness, id);
      world.record("thr_a", "turn/started");
      world.record("thr_b", "turn/started");
      world.thread("thr_archived").archivedAt = 5;
      const told = harness.inspection.experimental_rpcInvalidations.length;
      await checkOnce(harness);
      assert.deepEqual(Object.keys(await reasons(harness)), ["thr_c"]);
      assert.equal(harness.inspection.experimental_rpcInvalidations.length, told + 1);

      const { harness: next } = await harness.lifecycle.reload(plugin);
      await checkOnce(next);
      assert.deepEqual(Object.keys(await reasons(next)), ["thr_c"]);
      assert.equal(next.inspection.experimental_rpcInvalidations.length, 0);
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

  it("stops being checked at once when the plugin stops during an outage", async () => {
    const world = makeWorld("thr_a");
    await withWorld(world, async (harness) => {
      await block(world, harness);
      world.offline = true;
      await checkOnce(harness);
      assert.deepEqual(Object.keys(await reasons(harness)), ["thr_a"]);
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
