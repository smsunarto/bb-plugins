import { createFakePluginHost, makeThreadResponse } from "@get-bb/plugin-sdk/testing";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { createDatabase } from "../db";
import { createStoredUis } from "./stored-ui";

type Thread = ReturnType<typeof makeThreadResponse>;

/** A bb with these threads. `turns` holds when each thread's turns completed, copied ones included. */
function world(maxThreadBytes?: number) {
  const threads = new Map<string, Thread>();
  const turns = new Map<string, number[]>();
  const gone = () => Object.assign(new Error("Thread not found"), { status: 404 });
  const host = createFakePluginHost({
    pluginId: "genui",
    sdk: {
      threads: {
        get: async ({ threadId }: { threadId: string }) => {
          const thread = threads.get(threadId);
          if (thread === undefined) throw gone();
          return thread;
        },
        list: async (args: { sourceThreadId?: string; threadIds?: readonly string[] }) =>
          [...threads.values()].filter(
            (thread) =>
              (args.sourceThreadId === undefined ||
                thread.sourceThreadId === args.sourceThreadId) &&
              (args.threadIds === undefined || args.threadIds.includes(thread.id)),
          ),
        events: {
          list: async ({ threadId, beforeSeq }: { threadId: string; beforeSeq?: number }) => {
            if (!threads.has(threadId)) throw gone();
            return (turns.get(threadId) ?? [])
              .map((createdAt, index) => ({ type: "turn/completed", seq: index + 1, createdAt }))
              .filter((event) => beforeSeq === undefined || event.seq < beforeSeq)
              .reverse()
              .slice(0, 100);
          },
        },
      },
    } as never,
  });
  const database = createDatabase(host.bb);
  const uis = createStoredUis(host.bb, database, maxThreadBytes);
  return {
    host,
    uis,
    database,
    thread(id: string, sourceThreadId: string | null = null, completed: number[] = []) {
      const thread = makeThreadResponse({ id, sourceThreadId, createdAt: Date.now() });
      threads.set(id, thread);
      turns.set(id, completed);
      return thread;
    },
    async remove(id: string) {
      const thread = threads.get(id)!;
      threads.delete(id);
      await uis.release(thread);
    },
    forget: (id: string) => threads.delete(id),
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
  const id = await bb.uis.save(threadId, ui(text));
  if (id === null) throw new Error("the thread is full");
  return id;
}

describe("a stored UI", () => {
  it("reads back in the thread that rendered it, in the order rendered", async () => {
    bb.thread("a");
    const first = await save("a", "One — ünïcode");
    const second = (await bb.uis.save("a", { source: "<p>Two</p>", language: "app" }))!;
    const one = await bb.uis.read("a", first);
    const two = await bb.uis.read("a", second);
    expect(one).toMatchObject(ui("One — ünïcode"));
    expect(two).toMatchObject({ source: "<p>Two</p>", language: "app" });
    expect(two!.order).toBeGreaterThan(one!.order);
  });

  it("is hidden from a thread that repeats another's line", async () => {
    bb.thread("a");
    bb.thread("b");
    const id = await save("a", "Private");
    expect(await bb.uis.read("b", id)).toBeNull();
    expect(await bb.uis.read("a", "0000000000")).toBeNull();
    expect(await bb.uis.read("a", "not an id")).toBeNull();
  });

  it("goes with its thread, and leaves other threads' alone", async () => {
    bb.thread("a");
    bb.thread("b");
    await save("a", "Gone");
    const kept = await save("b", "Kept");
    await bb.remove("a");
    expect(await bb.uis.read("b", kept)).toMatchObject(ui("Kept"));
    expect(bb.database().prepare("SELECT COUNT(*) AS n FROM stored_ui").get()).toEqual({ n: 1 });
  });

  it("goes when its thread was deleted while the plugin was off", async () => {
    bb.thread("a");
    bb.thread("b");
    await save("a", "Gone");
    const kept = await save("b", "Kept");
    bb.forget("a");
    await bb.uis.sweep();
    expect(bb.database().prepare("SELECT COUNT(*) AS n FROM stored_ui").get()).toEqual({ n: 1 });
    expect(await bb.uis.read("b", kept)).not.toBeNull();
  });

  it("is refused, dropping nothing, once the thread's space is used up", async () => {
    await bb.host.harness.lifecycle.dispose();
    bb = world(400);
    bb.thread("a");
    bb.thread("b");
    const noise = () => Array.from({ length: 200 }, () => Math.random().toString(36)[2]).join("");
    const first = (await bb.uis.save("a", ui(noise())))!;
    const saved = [first];
    for (let id = await bb.uis.save("a", ui(noise())); id !== null;) {
      saved.push(id);
      id = await bb.uis.save("a", ui(noise()));
    }
    expect(saved.length).toBeLessThan(5);
    for (const id of saved) expect(await bb.uis.read("a", id)).not.toBeNull();
    expect(await bb.uis.save("b", ui("Another thread"))).not.toBeNull();
  });

  it("of the show_ui pilot reads in any thread, as it always did", async () => {
    bb.thread("a");
    await bb.host.bb.storage.kv.set("ui:pilot00001", ui("Pilot"));
    expect(await bb.uis.read("a", "pilot00001")).toMatchObject({ ...ui("Pilot"), order: 0 });
  });
});

describe("a fork or side chat", () => {
  /** A source with a UI from its first turn (ends at 2,000) and one from its second (ends at 3,000). */
  async function source() {
    bb.thread("source", null, [2_000, 3_000]);
    const early = await save("source", "Early");
    vi.setSystemTime(2_500);
    const late = await save("source", "Late");
    vi.setSystemTime(4_000);
    return { early, late };
  }

  it("shows the UIs in the replies it copied", async () => {
    const { early, late } = await source();
    bb.thread("fork", "source", [2_000, 3_000, 5_000]);
    expect(await bb.uis.read("fork", early)).toMatchObject(ui("Early"));
    expect(await bb.uis.read("fork", late)).toMatchObject(ui("Late"));
  });

  it("from an earlier turn doesn't show what came after it", async () => {
    const { early, late } = await source();
    bb.thread("fork", "source", [2_000, 5_000]);
    expect(await bb.uis.read("fork", early)).toMatchObject(ui("Early"));
    expect(await bb.uis.read("fork", late)).toBeNull();
  });

  it("finds its last copied turn behind many of its own", async () => {
    const { early, late } = await source();
    const own = Array.from({ length: 250 }, (_, index) => 5_000 + index);
    bb.thread("fork", "source", [2_000, ...own]);
    expect(await bb.uis.read("fork", early)).toMatchObject(ui("Early"));
    expect(await bb.uis.read("fork", late)).toBeNull();
  });

  it("keeps them once the source is deleted, read before or not", async () => {
    const { early, late } = await source();
    bb.thread("fork", "source", [2_000]);
    await bb.remove("source");
    expect(await bb.uis.read("fork", early)).toMatchObject(ui("Early"));
    expect(await bb.uis.read("fork", late)).toBeNull();
    await bb.remove("fork");
    expect(bb.database().prepare("SELECT COUNT(*) AS n FROM stored_ui").get()).toEqual({ n: 0 });
  });

  it("of a fork shows what both copied", async () => {
    const { early, late } = await source();
    bb.thread("fork", "source", [2_000, 3_000]);
    vi.setSystemTime(6_000);
    bb.thread("fork of fork", "fork", [2_000]);
    expect(await bb.uis.read("fork of fork", early)).toMatchObject(ui("Early"));
    expect(await bb.uis.read("fork of fork", late)).toBeNull();
  });

  it("doesn't share its own UIs with its source", async () => {
    await source();
    bb.thread("fork", "source", [2_000]);
    const own = await save("fork", "Own");
    expect(await bb.uis.read("source", own)).toBeNull();
  });
});
