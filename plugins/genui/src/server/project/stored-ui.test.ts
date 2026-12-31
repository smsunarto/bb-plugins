import { createFakePluginHost, makeThreadResponse } from "@get-bb/plugin-sdk/testing";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { createDatabase } from "../database";
import { createStoredUis } from "./stored-ui";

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

describe("a stored UI", () => {
  it("reads back in the thread that rendered it, in the order rendered", async () => {
    bb.thread("a");
    const first = await save("a", "One — ünïcode");
    const second = (await bb.save("a", { source: "<p>Two</p>", language: "app" }))!;
    const one = await bb.read("a", first);
    const two = await bb.read("a", second);
    expect(one).toMatchObject(ui("One — ünïcode"));
    expect(two).toMatchObject({ source: "<p>Two</p>", language: "app" });
    expect(two!.order).toBeGreaterThan(one!.order);
  });

  it("is hidden from a thread that repeats another's line", async () => {
    bb.thread("a");
    bb.thread("b");
    const id = await save("a", "Private");
    expect(await bb.read("b", id)).toBeNull();
    expect(await bb.read("a", "0000000000")).toBeNull();
    expect(await bb.read("a", "not an id")).toBeNull();
  });

  it("goes with its thread, and leaves other threads' alone", async () => {
    bb.thread("a");
    bb.thread("b");
    await save("a", "Gone");
    const kept = await save("b", "Kept");
    await bb.remove("a");
    expect(await bb.read("b", kept)).toMatchObject(ui("Kept"));
    expect(bb.stored()).toBe(1);
  });

  it("goes when its thread was deleted while the plugin was off", async () => {
    bb.thread("a");
    bb.thread("b");
    await save("a", "Gone");
    const kept = await save("b", "Kept");
    bb.stop();
    await bb.remove("a");
    await bb.start();
    expect(bb.stored()).toBe(1);
    expect(await bb.read("b", kept)).not.toBeNull();
  });

  it("is refused, dropping nothing, once the thread's space is used up", async () => {
    await bb.host.harness.lifecycle.dispose();
    bb = world(400);
    bb.thread("a");
    bb.thread("b");
    const noise = () => Array.from({ length: 200 }, () => Math.random().toString(36)[2]).join("");
    const first = (await bb.save("a", ui(noise())))!;
    const saved = [first];
    for (let id = await bb.save("a", ui(noise())); id !== null;) {
      saved.push(id);
      id = await bb.save("a", ui(noise()));
    }
    expect(saved.length).toBeLessThan(5);
    for (const id of saved) expect(await bb.read("a", id)).not.toBeNull();
    expect(await bb.save("b", ui("Another thread"))).not.toBeNull();
  });

  it("of the show_ui pilot reads in any thread, as it always did", async () => {
    bb.thread("a");
    await bb.host.bb.storage.kv.set("ui:pilot00001", ui("Pilot"));
    expect(await bb.read("a", "pilot00001")).toMatchObject({ ...ui("Pilot"), order: 0 });
  });
});

describe("a fork or side chat", () => {
  it("shows what its source had when it was made, and nothing later", async () => {
    bb.thread("a");
    const early = await save("a", "Early");
    bb.thread("fork", "a");
    const late = await save("a", "Late");
    expect(await bb.read("fork", early)).toMatchObject(ui("Early"));
    expect(await bb.read("fork", late)).toBeNull();
    expect(await bb.has("fork", early)).toBe(true);
    expect(await bb.has("fork", late)).toBe(false);
  });

  it("works for a hidden side chat, also one made while the plugin was off", async () => {
    const hidden = { visibility: "hidden", originPluginId: "side-chat" } as const;
    bb.thread("a");
    const id = await save("a", "One");
    bb.thread("chat", "a", hidden);
    bb.stop();
    bb.thread("later chat", "a", hidden);
    await bb.start();
    expect(await bb.read("chat", id)).toMatchObject(ui("One"));
    expect(await bb.read("later chat", id)).toMatchObject(ui("One"));
  });

  it("shares nothing back, nor with an unrelated thread or fork", async () => {
    bb.thread("a");
    const id = await save("a", "Private");
    bb.thread("b");
    const others = await save("b", "Other");
    bb.thread("fork", "b");
    const own = await save("fork", "Own");
    expect(await bb.read("fork", id)).toBeNull();
    expect(await bb.read("b", own)).toBeNull();
    expect(await bb.read("a", others)).toBeNull();
    expect(await bb.read("fork", others)).toMatchObject(ui("Other"));
  });

  it("goes with its last thread", async () => {
    bb.thread("a");
    const id = await save("a", "One");
    bb.thread("fork", "a");
    await bb.remove("a");
    expect(await bb.read("fork", id)).toMatchObject(ui("One"));
    await bb.remove("fork");
    expect(bb.stored()).toBe(0);
  });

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
    const expectBoth = async () => {
      expect(await bb.read("c", one)).toMatchObject(ui("One"));
      expect(await bb.read("c", two)).toMatchObject(ui("Two"));
      expect(bb.stored()).toBe(2);
    };

    it.each([
      ["a", "b"],
      ["b", "a"],
    ])("%s before %s, still shows what both had", async (first, second) => {
      await bb.remove(first);
      await bb.remove(second);
      await expectBoth();
    });

    it("both at once", async () => {
      await Promise.all([bb.remove("b"), bb.remove("a")]);
      await expectBoth();
    });

    it.each([
      ["a", "b"],
      ["b", "a"],
    ])("%s while the plugin is off and %s after", async (first, second) => {
      bb.stop();
      await bb.remove(first);
      await bb.start();
      await bb.remove(second);
      await expectBoth();
    });

    it("both while the plugin is off", async () => {
      bb.stop();
      await bb.remove("b");
      await bb.remove("a");
      await bb.start();
      await expectBoth();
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

  it("made during the catch-up, from a fork that waits for it too, shows its UIs", async () => {
    bb.thread("a");
    const id = await save("a", "One");
    bb.stop();
    bb.thread("b", "a");
    const release = bb.hold("forks");
    const started = bb.start();
    bb.thread("c", "b");
    const early = bb.read("c", id);
    release();
    await started;
    expect(await early).toMatchObject(ui("One"));
    expect(await bb.read("c", id)).toMatchObject(ui("One"));
  });

  it("shows a UI saved in the millisecond it was made", async () => {
    bb.thread("a");
    const id = await save("a", "One");
    bb.thread("fork", "a", { createdAt: Date.now() });
    expect(await bb.read("fork", id)).toMatchObject(ui("One"));
  });

  it("finds nothing for a missing id without asking bb", async () => {
    bb.thread("a");
    await save("a", "One");
    bb.thread("fork", "a");
    expect(await bb.read("fork", "0000000000")).toBeNull();
    expect(bb.host.harness.inspection.sdk.callsTo("threads.get")).toEqual([]);
    expect(bb.host.harness.inspection.sdk.callsTo("threads.list")).toEqual([]);
  });
});

describe("catching up after a start", () => {
  it("doesn't keep a line without a UI waiting for its deletions", async () => {
    bb.thread("a");
    await save("a", "One");
    const release = bb.hold("byId");
    const started = bb.start();
    const waited = new Promise((resolve) => setTimeout(resolve, 200, "waited"));
    expect(await Promise.race([bb.read("a", "0000000000"), waited])).toBeNull();
    release();
    await started;
  });

  it("lists the forks once and each full page of threads once, however many were deleted", async () => {
    for (let index = 0; index < 200; index += 1) {
      bb.thread(`t${index}`);
      await save(`t${index}`, "One");
    }
    await bb.start();
    expect(bb.lists()).toBe(2);
    bb.stop();
    for (const id of ["t0", "t1", "t2"]) await bb.remove(id);
    await bb.start();
    expect(bb.stored()).toBe(197);
    // The forks, and a page that came back short of the threads that are gone.
    expect(bb.lists()).toBe(4);
  });

  it("copies to every fork or to none", async () => {
    bb.thread("a");
    const id = await save("a", "One");
    bb.stop();
    bb.thread("fork", "a");
    bb.thread("unusable", "a", { createdAt: { valueOf: () => Infinity } as never });
    await expect(bb.start()).rejects.toThrow();
    expect(await bb.has("fork", id)).toBe(false);
  });
});
