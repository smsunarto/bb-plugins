import { createFakePluginHost, makeThreadResponse } from "@get-bb/plugin-sdk/testing";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { createDatabase } from "../db";
import { uiDirective } from "../core/reply";
import { createStoredUis } from "./stored-ui";

type Thread = ReturnType<typeof makeThreadResponse>;

/** One reply: the id of the UI whose line it holds, and when bb recorded it. */
type Line = readonly [ui: string, createdAt: number];

/** A bb with these threads and their replies, copied ones included. */
function world(maxThreadBytes?: number) {
  const threads = new Map<string, Thread>();
  const replies = new Map<string, readonly Line[]>();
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
        timeline: async (args: { threadId: string; beforeAnchorSeq?: number }) => {
          if (!threads.has(args.threadId)) throw gone();
          const all = replies.get(args.threadId) ?? [];
          const end = args.beforeAnchorSeq ?? all.length;
          const start = Math.max(0, end - 100);
          return {
            rows: all.slice(start, end).map(([ui, createdAt], index) => ({
              kind: "conversation",
              role: "assistant",
              id: `row-${start + index}`,
              text: `Done.\n\n${uiDirective(ui, false)}`,
              createdAt,
            })),
            timelinePage: {
              olderCursor: start === 0 ? null : { anchorId: `a${start}`, anchorSeq: start },
            },
          };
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
    thread(id: string, sourceThreadId: string | null = null, lines: readonly Line[] = []) {
      const thread = makeThreadResponse({ id, sourceThreadId, createdAt: Date.now() });
      threads.set(id, thread);
      replies.set(id, lines);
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
  /** A source with a UI in its first reply (at 2,000) and one in its second (at 3,000). */
  async function source() {
    bb.thread("source");
    const early = await save("source", "Early");
    vi.setSystemTime(2_500);
    const late = await save("source", "Late");
    vi.setSystemTime(4_000);
    return { early, late };
  }

  it("shows the UIs in the replies it copied", async () => {
    const { early, late } = await source();
    bb.thread("fork", "source", [
      [early, 2_000],
      [late, 3_000],
    ]);
    expect(await bb.uis.read("fork", early)).toMatchObject(ui("Early"));
    expect(await bb.uis.read("fork", late)).toMatchObject(ui("Late"));
  });

  it("from an earlier turn doesn't show what came after it", async () => {
    const { early, late } = await source();
    bb.thread("fork", "source", [[early, 2_000]]);
    expect(await bb.uis.read("fork", early)).toMatchObject(ui("Early"));
    expect(await bb.uis.read("fork", late)).toBeNull();
  });

  it("doesn't show a UI its source edited away before the fork", async () => {
    const { early, late } = await source();
    bb.thread("fork", "source", [[late, 3_000]]);
    expect(await bb.uis.read("fork", late)).toMatchObject(ui("Late"));
    expect(await bb.uis.read("fork", early)).toBeNull();
  });

  it("can't get one of its source's by writing its line itself", async () => {
    const { late } = await source();
    bb.thread("fork", "source", [[late, 5_000]]);
    expect(await bb.uis.read("fork", late)).toBeNull();
  });

  it("can't show another thread's whose line its source only repeated", async () => {
    await source();
    bb.thread("other");
    const others = await save("other", "Private");
    bb.thread("fork", "source", [[others, 3_000]]);
    expect(await bb.uis.read("fork", others)).toBeNull();
  });

  it("finds the replies it copied behind many of its own", async () => {
    const { early, late } = await source();
    const own = Array.from({ length: 250 }, (_, index): Line => ["own0000000", 5_000 + index]);
    bb.thread("fork", "source", [[early, 2_000], ...own]);
    expect(await bb.uis.read("fork", early)).toMatchObject(ui("Early"));
    expect(await bb.uis.read("fork", late)).toBeNull();
  });

  it("keeps them once the source is deleted, read before or not", async () => {
    const { early, late } = await source();
    bb.thread("fork", "source", [[early, 2_000]]);
    await bb.remove("source");
    expect(await bb.uis.read("fork", early)).toMatchObject(ui("Early"));
    expect(await bb.uis.read("fork", late)).toBeNull();
    await bb.remove("fork");
    expect(bb.database().prepare("SELECT COUNT(*) AS n FROM stored_ui").get()).toEqual({ n: 0 });
  });

  it("of a fork shows what both copied", async () => {
    const { early, late } = await source();
    bb.thread("fork", "source", [
      [early, 2_000],
      [late, 3_000],
    ]);
    vi.setSystemTime(6_000);
    bb.thread("fork of fork", "fork", [[early, 2_000]]);
    expect(await bb.uis.read("fork of fork", early)).toMatchObject(ui("Early"));
    expect(await bb.uis.read("fork of fork", late)).toBeNull();
  });

  it("of a deleted fork nobody opened still shows what it copied", async () => {
    const { early } = await source();
    bb.thread("fork", "source", [[early, 2_000]]);
    bb.thread("fork of fork", "fork", [[early, 2_000]]);
    await bb.remove("fork");
    await bb.remove("source");
    expect(await bb.uis.read("fork of fork", early)).toMatchObject(ui("Early"));
  });

  it.each(["there", "deleted"])(
    "of a fork can't show what that fork only wrote the line of, with the fork %s",
    async (middle) => {
      bb.thread("source");
      const early = await save("source", "Early");
      vi.setSystemTime(2_500);
      const late = await save("source", "Late");
      // Forked before Late, the middle one then writes Late's line itself.
      vi.setSystemTime(2_100);
      const lines: Line[] = [
        [early, 2_000],
        [late, 2_600],
      ];
      bb.thread("fork", "source", lines);
      vi.setSystemTime(3_000);
      bb.thread("fork of fork", "fork", lines);
      if (middle === "deleted") await bb.remove("fork");
      expect(await bb.uis.read("fork of fork", late)).toBeNull();
      expect(await bb.uis.read("fork of fork", early)).toMatchObject(ui("Early"));
    },
  );

  it("doesn't share its own UIs with its source", async () => {
    const { early } = await source();
    bb.thread("fork", "source", [[early, 2_000]]);
    const own = await save("fork", "Own");
    expect(await bb.uis.read("source", own)).toBeNull();
  });
});
