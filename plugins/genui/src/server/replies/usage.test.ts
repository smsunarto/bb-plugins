import { createFakePluginHost, makeThreadResponse } from "@get-bb/plugin-sdk/testing";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { USAGE_TAG } from "../../contract/tags";
import { createDatabase, createUsage } from "../../../test/server";
import { usageText } from "./usage-text";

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
  const scans = { started: 0 };
  /** Every thread bb was asked to list. */
  const listed = new Set<string>();
  /** Timelines being read now, and the most there were at once: a count reads two. */
  const reading = { now: 0, most: 0 };
  /** Runs once, as bb is about to read a thread's timeline. */
  let onRead: (() => void) | null = null;
  let failing: string | null = null;
  let status = 500;
  let hold: Promise<void> | null = null;
  const host = createFakePluginHost({
    pluginId: "genui",
    sdk: {
      threads: {
        list: async (args: {
          offset?: number;
          limit: number;
          includeHidden?: boolean;
          originPluginId?: string;
          threadIds?: readonly string[];
        }) => {
          if (failing === "list") throw new Error("bb is restarting");
          const { offset = 0, limit, includeHidden, originPluginId, threadIds } = args;
          if (threadIds === undefined && originPluginId === undefined && offset === 0)
            scans.started += 1;
          const page = [...threads.values()]
            .map(({ thread }) => thread)
            .filter((thread) => includeHidden === true || thread.visibility === "visible")
            .filter((thread) => threadIds === undefined || threadIds.includes(thread.id))
            .filter(
              (thread) => originPluginId === undefined || thread.originPluginId === originPluginId,
            )
            .slice(offset, offset + limit);
          for (const { id } of page) listed.add(id);
          return page;
        },
        timeline: async ({
          threadId,
          beforeAnchorSeq,
        }: {
          threadId: string;
          beforeAnchorSeq?: number;
        }) => {
          reads.push(threadId);
          const run = onRead;
          onRead = null;
          run?.();
          reading.most = Math.max(reading.most, ++reading.now);
          await (hold ?? new Promise((resolve) => setImmediate(resolve)));
          reading.now -= 1;
          if (failing === threadId) throw Object.assign(new Error("unreadable"), { status });
          if (!threads.has(threadId)) throw Object.assign(new Error("gone"), { status: 404 });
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
    scans,
    listed,
    reading,
    onRead: (run: () => void) => (onRead = run),
    usage: createUsage(host.bb, createDatabase(host.bb)),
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
    /** Puts `text` in the thread's newest reply `id`, as a turn does while it runs. */
    write(id: string, reply: string, text: string, status: Thread["status"]) {
      const entry = threads.get(id)!;
      const at = entry.replies.findIndex((one) => one.id === reply);
      entry.replies.splice(at === -1 ? entry.replies.length : at, 1, {
        id: reply,
        text,
        createdAt: clock,
      });
      this.touch(id, status);
    },
    touch(id: string, status: Thread["status"] = "idle") {
      clock += 10;
      const entry = threads.get(id)!;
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

  it("doesn't take a reply for counted when it was read while being written", async () => {
    bb.thread("a", ["Before."]);
    // Idle when listed; its next turn starts before its timeline is read, or runs all through.
    for (const status of ["active", "idle"] as const) {
      const id = `${status}-reply`;
      bb.onRead(() => bb.write("a", id, "Here:\n\n```ui\nCard(", status));
      bb.touch("a");
      expect(await blocks()).toEqual(status === "active" ? {} : { Card: 1 });
      bb.write("a", id, block('Card("Done", [])'), "idle");
      expect((await bb.usage.count({ force: false })).report!.blocks).toMatchObject({
        ui: status === "active" ? 1 : 2,
        broken: 0,
      });
    }
  });

  it("counts side chats, and no other hidden thread", async () => {
    bb.thread("a", [block('Card("A")')]);
    const hidden = { visibility: "hidden", originKind: "fork" } as const;
    bb.thread("chat", [block('Text("Chat")')], {
      ...hidden,
      originPluginId: "side-chat",
      createdAt: 1,
    });
    bb.thread("worker", [block('Badge("Job")')], { ...hidden, originPluginId: "workflows" });
    const { report } = await bb.usage.count({ force: false });
    expect(report).toMatchObject({ threads: 2, blocks: { ui: 2 } });
    expect(await blocks()).toEqual({ Card: 1, Text: 1 });
    expect([...bb.listed]).toEqual(["a", "chat"]);
    // One moved into the sidebar is on both lists, and counts once.
    bb.thread("chat", [block('Text("Chat")')], { originPluginId: "side-chat" });
    expect((await bb.usage.count({ force: false })).report!.blocks.ui).toBe(2);
  });

  it("counts a thread with a block nothing can parse, as broken", async () => {
    bb.thread("a", [
      block('Card("A", [])'),
      block("`${".repeat(6_000)),
      block("x".repeat(500_000)),
    ]);
    const { report, error } = await bb.usage.count({ force: false });
    expect(error).toBeNull();
    expect(report!.blocks).toMatchObject({ ui: 3, broken: 2 });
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

describe("one count at a time", () => {
  /** A held count of two threads, and what lets it go on. */
  function holdCount() {
    bb.thread("a", [block('Card("A")')]);
    bb.thread("b", [block('Card("B")')]);
    let release!: () => void;
    bb.hold(new Promise((resolve) => (release = resolve)));
    void bb.usage.read({ refresh: false });
    return release;
  }

  it("has open Usage pages read again when it starts, goes on and ends", async () => {
    const told = bb.host.harness.inspection.experimental_rpcInvalidations;
    const release = holdCount();
    await vi.waitFor(() => expect(told).toEqual([[USAGE_TAG]]));
    release();
    await bb.usage.count({ force: false });
    // Two threads read within a second: only the end is worth another read.
    expect(told).toEqual([[USAGE_TAG], [USAGE_TAG]]);
  });

  it("is shared by everyone who asks while it runs", async () => {
    const release = holdCount();
    const counts = [1, 2, 3].map(() => bb.usage.count({ force: false }));
    void bb.usage.read({ refresh: true });
    release();
    for (const { report } of await Promise.all(counts)) expect(report!.blocks.ui).toBe(2);
    expect(bb.scans.started).toBe(1);
    expect([...bb.reads].sort()).toEqual(["a", "b"]);
  });

  it("is followed by a forced one, never joined by it", async () => {
    const release = holdCount();
    const forced = [1, 2].map(() => bb.usage.count({ force: true }));
    await expect.poll(() => bb.reads.length).toBe(2);
    expect(bb.scans.started).toBe(1);
    release();
    await Promise.all(forced);
    expect(bb.scans.started).toBe(3);
    expect(bb.reading.most).toBe(2);
  });

  it("answers with what it couldn't read, though a forced one waits for it", async () => {
    bb.thread("a", [block('Card("A")')]);
    bb.thread("b", [block('Card("B")')]);
    bb.fail("b");
    const first = bb.usage.count({ force: false });
    const forced = bb.usage.count({ force: true });
    const { report, scan, error } = await first;
    expect(error).toBe("1 of 2 threads couldn't be read");
    expect(scan).toBeNull();
    expect(report!.blocks.ui).toBe(1);
    bb.fail(null);
    await forced;
  });
});

describe("what the page is told", () => {
  it("keeps the last numbers until the next are complete", async () => {
    const many = Array.from({ length: 60 }, (_, index) => `t${index}`);
    for (const id of many) bb.thread(id, [block('Card("A")')]);
    await blocks();
    for (const id of many) bb.reply(id, block('Text("New")'));
    let release!: () => void;
    let read = 0;
    const waitAt55 = () => {
      read += 1;
      if (read === 55) bb.hold(new Promise((resolve) => (release = resolve)));
      bb.onRead(waitAt55);
    };
    bb.onRead(waitAt55);
    const counting = bb.usage.count({ force: false });
    await expect.poll(() => read).toBeGreaterThanOrEqual(55);
    const meanwhile = await bb.usage.read({ refresh: false });
    expect(meanwhile.scan!.done).toBeGreaterThan(50);
    expect(meanwhile.report!.blocks.ui).toBe(60);
    // A thread deleted meanwhile leaves the numbers with the next ones, not halfway.
    bb.remove("t59");
    bb.usage.forget("t59");
    expect((await bb.usage.read({ refresh: false })).report!.blocks.ui).toBe(60);
    release();
    expect((await counting).report!.blocks.ui).toBe(118);
  });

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

  it("tells a page that waits why its count failed, and counts again for the next", async () => {
    const ask = () => bb.usage.read({ refresh: false });
    bb.thread("a", [block('Card("A")')]);
    bb.fail("a");
    expect((await ask()).scan).not.toBeNull();
    await expect.poll(async () => (await ask()).error).toContain("couldn't be read");
    expect(bb.scans.started).toBe(1);
    bb.fail(null);
    expect((await ask()).scan).not.toBeNull();
    await expect.poll(async () => (await ask()).report?.blocks.ui).toBe(1);
    expect(bb.scans.started).toBe(2);
  });

  it("counts for a page opened just after a count in the terminal failed", async () => {
    bb.fail("list");
    await bb.usage.count({ force: false });
    bb.fail(null);
    expect((await bb.usage.read({ refresh: false })).scan).not.toBeNull();
    await expect.poll(async () => (await bb.usage.read({ refresh: false })).scan).toBeNull();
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
