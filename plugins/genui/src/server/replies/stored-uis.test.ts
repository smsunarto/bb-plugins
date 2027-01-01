import { createFakePluginHost, makeThreadResponse } from "@get-bb/plugin-sdk/testing";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { createDatabase, createStoredUis } from "../../../test/server";

type Thread = ReturnType<typeof makeThreadResponse>;

/** A bb with these threads. Reading a timeline fails: no answer may need one. */
function world(maxThreadBytes?: number) {
  const threads = new Map<string, Thread>();
  /** Holds back the answer to a list of forks, or of threads by id. */
  const hold: { forks?: Promise<void>; byId?: Promise<void> } = {};
  const host = createFakePluginHost({
    pluginId: "genui",
    sdk: {
      threads: {
        get: async ({ threadId }: { threadId: string }) => {
          const thread = threads.get(threadId);
          if (thread === undefined)
            throw Object.assign(new Error("Thread not found"), { status: 404 });
          return thread;
        },
        list: async (args: {
          sourceThreadId?: string;
          originKind?: string;
          threadIds?: readonly string[];
          includeHidden?: boolean;
          offset?: number;
          limit: number;
        }) => {
          const page = [...threads.values()]
            .filter(
              (thread) =>
                (args.includeHidden === true || thread.visibility === "visible") &&
                (args.originKind === undefined || thread.originKind === args.originKind) &&
                (args.sourceThreadId === undefined ||
                  thread.sourceThreadId === args.sourceThreadId) &&
                (args.threadIds === undefined || args.threadIds.includes(thread.id)),
            )
            .reverse()
            .slice(args.offset ?? 0, (args.offset ?? 0) + args.limit);
          await (args.threadIds === undefined ? hold.forks : hold.byId);
          return page;
        },
        timeline: async () => {
          throw new Error("read a timeline");
        },
      },
    } as never,
  });
  const database = createDatabase(host.bb);
  let uis = createStoredUis(host.bb, database, maxThreadBytes);
  /** Whether the plugin runs, so bb's events reach it. */
  let on = true;
  /** bb drops a deleted thread and clears it from its forks. */
  const drop = (id: string) => {
    const thread = threads.get(id)!;
    threads.delete(id);
    for (const fork of threads.values()) {
      if (fork.sourceThreadId === id) threads.set(fork.id, { ...fork, sourceThreadId: null });
    }
    return thread;
  };
  return {
    host,
    database,
    read: (threadId: string, id: string) => uis.read(threadId, id),
    save: (threadId: string, block: Parameters<typeof uis.save>[1]) => uis.save(threadId, block),
    has: (threadId: string, id: string) => uis.has(threadId, id),
    /** Makes a thread, or with a source a fork of it. */
    thread(id: string, sourceThreadId: string | null = null, overrides: Partial<Thread> = {}) {
      vi.setSystemTime(Date.now() + 10);
      const thread = makeThreadResponse({
        id,
        sourceThreadId,
        originKind: sourceThreadId === null ? null : "fork",
        createdAt: Date.now(),
        ...overrides,
      });
      threads.set(id, thread);
      if (on) void uis.inherit(thread);
    },
    async remove(id: string) {
      const thread = drop(id);
      if (on) await uis.release(thread);
    },
    stop: () => (on = false),
    /** Starts the plugin again; the promise ends with its sweep. */
    start() {
      on = true;
      uis = createStoredUis(host.bb, database, maxThreadBytes);
      return uis.sweep();
    },
    hold(what: keyof typeof hold) {
      let release!: () => void;
      hold[what] = new Promise((resolve) => (release = resolve));
      return release;
    },
    lists: () => host.harness.inspection.sdk.callsTo("threads.list").length,
    stored: () =>
      (database().prepare("SELECT COUNT(*) AS n FROM stored_ui").get() as { n: number }).n,
  };
}

let bb: ReturnType<typeof world>;
beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"], now: 1_000 });
  bb = world();
});
afterEach(async () => {
  vi.useRealTimers();
  await bb.host.harness.lifecycle.dispose();
});

const ui = (text: string) => ({ source: `Card("${text}", [])`, language: "ui" as const });
async function save(threadId: string, text: string): Promise<string> {
  const id = await bb.save(threadId, ui(text));
  if (id === null) throw new Error("the thread is full");
  return id;
}

describe("a fork or side chat", () => {
  describe("of a fork, whose sources are deleted", () => {
    let one: string;
    let two: string;
    /** a has One; b, forked from it, adds Two; c is forked from b. Nobody opens b or c. */
    beforeEach(async () => {
      bb.thread("a");
      one = await save("a", "One");
      bb.thread("b", "a");
      two = await save("b", "Two");
      bb.thread("c", "b");
    });

    it("while the plugin still catches up on forks made while it was off", async () => {
      bb.stop();
      bb.thread("d", "c");
      bb.thread("e", "d");
      const release = bb.hold("forks");
      const started = bb.start();
      // Asked before the plugin has seen the fork, it waits for that and doesn't answer "gone".
      const early = bb.read("e", one);
      release();
      const removed = ["a", "b"].map((id) => bb.remove(id));
      await Promise.all([started, ...removed]);
      expect(await early).toMatchObject(ui("One"));
      expect(await bb.read("e", two)).toMatchObject(ui("Two"));
    });
  });
});
