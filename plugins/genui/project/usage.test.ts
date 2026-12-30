import { createFakePluginHost, makeThreadResponse } from "@get-bb/plugin-sdk/testing";
import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";
import { createDatabase } from "../db";
import { usageText } from "../usage-text";
import { createUsage } from "./usage";

type Thread = ReturnType<typeof makeThreadResponse>;
interface Reply {
  readonly id: string;
  readonly text: string;
  readonly createdAt: number;
}

const block = (spec: string) => `Here:\n\n\`\`\`ui\n${spec}\n\`\`\``;
const PAGE = 2;

function world() {
  const threads = new Map<string, { thread: Thread; replies: Reply[] }>();
  const reads: string[] = [];
  let failing: string | null = null;
  let status = 500;
  let hold: Promise<void> | null = null;
  const host = createFakePluginHost({
    pluginId: "genui",
    sdk: {
      threads: {
        list: async ({ offset = 0, limit }: { offset?: number; limit: number }) => {
          if (failing === "list") throw new Error("bb is restarting");
          return [...threads.values()].map(({ thread }) => thread).slice(offset, offset + limit);
        },
        timeline: async ({
          threadId,
          beforeAnchorSeq,
        }: {
          threadId: string;
          beforeAnchorSeq?: number;
        }) => {
          reads.push(threadId);
          await hold;
          if (failing === threadId) throw Object.assign(new Error("unreadable"), { status });
          const { replies } = threads.get(threadId)!;
          const end = beforeAnchorSeq ?? replies.length;
          const start = Math.max(0, end - PAGE);
          return {
            rows: replies.slice(start, end).flatMap((reply) => [
              { kind: "conversation", role: "user", id: `u-${reply.id}`, text: block('Card("x")') },
              { kind: "conversation", role: "assistant", ...reply },
            ]),
            timelinePage: {
              olderCursor: start === 0 ? null : { anchorId: `a${start}`, anchorSeq: start },
            },
          };
        },
      },
    } as never,
  });
  let clock = 1_000;
  return {
    host,
    reads,
    usage: createUsage(host.bb, createDatabase(host.bb), async () => null),
    thread(id: string, replies: string[], overrides: Partial<Thread> = {}) {
      clock += 10;
      threads.set(id, {
        thread: makeThreadResponse({ id, status: "idle", updatedAt: clock, ...overrides }),
        replies: replies.map((text, index) => ({ id: `${id}-${index}`, text, createdAt: clock })),
      });
    },
    reply(id: string, text: string, status: Thread["status"] = "idle") {
      clock += 10;
      const entry = threads.get(id)!;
      entry.replies.push({ id: `${id}-t${clock}`, text, createdAt: clock });
      entry.thread = { ...entry.thread, updatedAt: clock, status };
    },
    /** Edits an earlier message: the replies from `from` on are gone, another takes their place. */
    edit(id: string, from: number, text: string) {
      threads.get(id)!.replies.splice(from);
      this.reply(id, text);
    },
    remove: (id: string) => threads.delete(id),
    fail(what: string | null, code = 500) {
      failing = what;
      status = code;
    },
    hold: (until: Promise<void> | null) => (hold = until),
  };
}

let bb: ReturnType<typeof world>;
beforeEach(() => {
  bb = world();
});
afterEach(() => bb.host.harness.lifecycle.dispose());

async function blocks(force = false) {
  const { report } = await bb.usage.count({ force });
  return Object.fromEntries(
    report!.components.filter((row) => row.blocks > 0).map((row) => [row.name, row.blocks]),
  );
}

describe("counting component use", () => {
  it("adds up every thread's replies, over as many pages as they take", async () => {
    bb.thread(
      "a",
      Array.from({ length: 5 }, () => block('Card("A", [Text("x")])')),
    );
    bb.thread("b", [block('Card("B")'), "Prose only."], { archivedAt: 5 });
    bb.thread("c", ["No UI."]);
    const { report } = await bb.usage.count({ force: false });
    expect(report).toMatchObject({ threads: 3, threadsWithUi: 2, blocks: { ui: 6, app: 0 } });
    expect(report!.components[0]).toEqual({
      name: "Card",
      group: "Layout",
      calls: 6,
      blocks: 6,
      threads: 2,
    });
  });

  it("reads only threads that changed, and those back to the last reply it counted", async () => {
    bb.thread(
      "a",
      Array.from({ length: 5 }, () => block('Card("A")')),
    );
    bb.thread("b", [block('Card("B")')]);
    await blocks();
    bb.reads.length = 0;
    bb.reply("a", block('Text("New")'));
    expect(await blocks()).toEqual({ Card: 6, Text: 1 });
    expect(bb.reads).toEqual(["a"]);
    bb.reads.length = 0;
    expect(await blocks()).toEqual({ Card: 6, Text: 1 });
    expect(bb.reads).toEqual([]);
  });

  it("drops replies an edited message replaced", async () => {
    bb.thread("a", [block('Card("Kept")'), block('Text("Edited away")'), block('Badge("Too")')]);
    expect(await blocks()).toEqual({ Card: 1, Text: 1, Badge: 1 });
    bb.edit("a", 1, block('Metric("After", 1)'));
    expect(await blocks()).toEqual({ Card: 1, Metric: 1 });
  });

  it("leaves a running thread at its last count until its turn ends", async () => {
    bb.thread("a", [block('Card("A")')]);
    await blocks();
    bb.reply("a", block('Text("Half'), "active");
    expect(await blocks()).toEqual({ Card: 1 });
    bb.edit("a", 1, block('Text("Done")'));
    expect(await blocks()).toEqual({ Card: 1, Text: 1 });
  });

  it("counts a fork's own replies, not those it copied", async () => {
    bb.thread("a", [block('Card("A")')]);
    bb.thread("fork", [block('Card("A")')], {
      originKind: "fork",
      sourceThreadId: "a",
      createdAt: 1_025,
    });
    bb.reply("fork", block('Text("Own")'));
    expect(await blocks()).toEqual({ Card: 1, Text: 1 });
  });

  it("still leaves out what a fork copied once the thread it was forked from is deleted", async () => {
    const copied = block('Card("Root")');
    bb.thread("root", [copied]);
    bb.thread("middle", [copied], {
      originKind: "fork",
      sourceThreadId: "root",
      createdAt: 1_025,
    });
    // bb clears the source of a deleted thread's forks.
    bb.thread("leaf", [copied], { originKind: "fork", sourceThreadId: null, createdAt: 1_035 });
    bb.reply("leaf", block('Text("Own")'));
    expect(await blocks()).toEqual({ Card: 1, Text: 1 });
    bb.remove("middle");
    expect(await blocks()).toEqual({ Card: 1, Text: 1 });
    expect(await blocks(true)).toEqual({ Card: 1, Text: 1 });
  });

  it("forgets deleted threads", async () => {
    bb.thread("a", [block('Card("A")')]);
    bb.thread("b", [block('Text("B")')]);
    bb.thread("c", [block('Badge("C")')]);
    await blocks();
    bb.usage.forget("a");
    expect((await bb.usage.read({ refresh: false })).report!.threads).toBe(2);
    bb.remove("a");
    bb.remove("b");
    expect(await blocks()).toEqual({ Badge: 1 });
  });

  it("tries a thread it couldn't read again next time, keeping its count", async () => {
    bb.thread("a", [block('Card("A")')]);
    bb.thread("b", [block('Card("B")')]);
    await blocks();
    bb.reply("a", block('Text("A")'));
    bb.reply("b", block('Text("B")'));
    bb.fail("a");
    expect(await blocks()).toEqual({ Card: 2, Text: 1 });
    expect((await bb.usage.count({ force: false })).error).toBe("1 of 2 threads couldn't be read");
    bb.fail(null);
    expect(await blocks()).toEqual({ Card: 2, Text: 2 });
  });

  it("says a first count is incomplete while a thread can't be read", async () => {
    bb.thread("a", ["No UI."]);
    bb.thread("b", [block('Card("B")')]);
    bb.fail("b");
    const first = await bb.usage.count({ force: false });
    expect(first.error).toBe("1 of 2 threads couldn't be read");
    expect(first.report).toMatchObject({ threads: 1, blocks: { ui: 0 } });
    expect(await bb.host.bb.storage.kv.get("usage:counted")).not.toBe(true);
    bb.fail(null);
    expect(await bb.usage.count({ force: false })).toMatchObject({
      error: null,
      report: { threads: 2, blocks: { ui: 1 } },
    });
  });

  it("doesn't call a count incomplete for a thread deleted meanwhile", async () => {
    bb.thread("a", [block('Card("A")')]);
    bb.thread("b", [block('Card("B")')]);
    bb.fail("b", 404);
    expect((await bb.usage.count({ force: false })).error).toBeNull();
  });

  it("reads every thread again when forced, without counting twice", async () => {
    bb.thread("a", [block('Card("A")')]);
    await blocks();
    bb.reads.length = 0;
    expect(await blocks(true)).toEqual({ Card: 1 });
    expect(bb.reads).toEqual(["a"]);
  });

  it("stores no text", async () => {
    bb.thread("a", [block('Card("Private title", [Text("hunter2")])')]);
    await blocks();
    const rows = bb.host.bb.storage.database().prepare("SELECT * FROM usage_threads").all();
    expect(rows).toHaveLength(1);
    expect(JSON.stringify(rows)).not.toMatch(/Private|hunter2/);
  });
});

describe("what the page is told", () => {
  it("has no numbers until the first count is done, then how far it is", async () => {
    bb.thread("a", [block('Card("A")')]);
    bb.thread("b", [block('Card("B")')]);
    let release!: () => void;
    bb.hold(new Promise((resolve) => (release = resolve)));
    expect(await bb.usage.read({ refresh: false })).toMatchObject({ report: null, error: null });
    await expect
      .poll(async () => (await bb.usage.read({ refresh: false })).scan)
      .toEqual({ done: 0, total: 2 });
    release();
    await expect.poll(async () => (await bb.usage.read({ refresh: false })).scan).toBeNull();
    expect((await bb.usage.read({ refresh: false })).report).toMatchObject({ threads: 2 });
  });

  it("says why a count failed, and keeps the last numbers", async () => {
    bb.fail("list");
    expect(await bb.usage.count({ force: false })).toEqual({
      report: null,
      scan: null,
      error: "bb is restarting",
    });
    bb.fail(null);
    bb.thread("a", [block('Card("A")')]);
    await blocks();
    bb.fail("list");
    const later = await bb.usage.count({ force: false });
    expect(later.error).toBe("bb is restarting");
    expect(later.report).toMatchObject({ threads: 1 });
  });

  it("reads in the terminal, used components only unless asked", async () => {
    bb.thread("a", [block('Card("A", [Text("x")])')]);
    const { report } = await bb.usage.count({ force: false });
    const text = usageText(report!, false);
    expect(text).toContain("1 of 1 threads show UI: 1 ui blocks (0 broken) and 0 apps");
    expect(text).toMatch(/\nCard +Layout +1 +1 +1\n/);
    expect(text).not.toContain("Slider");
    expect(usageText(report!, true)).toMatch(/\nSlider +Inputs +0 +0 +0\n/);
  });
});
