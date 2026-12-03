// BBP-250 round 8 review: the reviewer's repros, in real tabs (testing/windows.ts), as of round 10's Undo on settled
// state: a rename saved again as it was is a step that changed nothing, undone on the way to the one below; an undo
// waits for every reply, so a failed action leaves no step and an unanswered one holds Undo; and an undo builds its
// revision lookup once.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { pause, resetServer, server, settle, window } from "./testing/windows";

const make = (title: string, notes = "") => ({
  title,
  notes,
  status: "todo" as const,
  priority: 0,
  tags: [],
  length: 60,
  link: "",
});

beforeEach(() => void vi.useFakeTimers());
afterEach(() => void vi.useRealTimers());

const row = () => server().snapshot().tasks[0]!;
type Tab = Awaited<ReturnType<typeof window>>;
const renamed = (w: Tab) => ({
  sent: (p: Parameters<typeof w.data.undoable>[0]) => w.data.undoable(p, "Renamed"),
});

describe("round 8, finding 1: a rename saved again carries the row's own transition", () => {
  it("undoes a priority action made before an unanswered same-title resave, then the rename", async () => {
    // The reviewer's repro.
    const task = resetServer().run({ kind: "createTask", task: make("Base") }).taskId!;
    const tab = await window("review");
    tab.mode = "holdReply";
    tab.saver.save(task, "title", "Mine", tab.seen(task, "title"), renamed(tab));
    await settle();
    tab.saver.save(task, "title", "Mine", tab.saver.shownOf(task, "title", "rename"), renamed(tab));
    tab.mode = "online";
    await tab.data.act({ kind: "setPriority", ids: [task], priority: 3 });
    await tab.release();
    await tab.sync();
    await pause();
    expect([row().title, row().priority]).toEqual(["Mine", 3]);
    expect(await tab.data.undo()).toBe(true);
    expect([row().title, row().priority]).toEqual(["Mine", 0]);
    expect(await tab.data.undo()).toBe(true);
    expect([row().title, row().priority]).toEqual(["Base", 0]);
  });

  it("undoes the rename after the resave's reply arrives later than an undo (found on both heads)", async () => {
    // The reviewer's repro.
    const id = resetServer().run({ kind: "createTask", task: make("Base") }).taskId!;
    const w = await window("review");
    w.mode = "holdReply";
    w.saver.save(id, "title", "Mine", w.seen(id, "title"), renamed(w));
    await settle();
    w.saver.save(id, "title", "Mine", w.saver.shownOf(id, "title", "rename"), renamed(w));
    await w.release();
    await w.sync();
    await pause();
    expect(w.held.length).toBe(1);
    w.mode = "online";
    await w.data.act({ kind: "setPriority", ids: [id], priority: 3 });
    // Round 13: a press while the resave is out does nothing; after its answer, Undo undoes the priority.
    expect(await w.data.undo()).toBe(false);
    expect(row().priority).toBe(3);
    await w.release();
    await settle();
    expect(await w.data.undo()).toBe(true);
    expect(row().priority).toBe(0);
    await w.sync();
    expect(await w.data.undo()).toBe(true);
    expect(row().title).toBe("Base");
  });
});

describe("round 8, finding 2, as of round 13: a failed step goes; a press while a write is out does nothing", () => {
  it("after offline, the failed action leaves nothing to undo however many undos follow", async () => {
    const ws = resetServer();
    const id = ws.run({ kind: "createTask", task: make("A") }).taskId!;
    const other = ws.run({ kind: "createTask", task: make("B", "x".repeat(4096)) }).taskId!;
    const w = await window("review");
    w.mode = "offline";
    expect(await w.data.act({ kind: "setPriority", ids: [id], priority: 2 })).toBeNull();
    w.mode = "online";
    for (let i = 0; i < 90; i++) {
      await w.data.act({ kind: "setStatus", ids: [other], status: "done" });
      expect(await w.data.undo()).toBe(true);
    }
    expect(await w.data.undo()).toBe(false);
    expect(ws.snapshot().tasks.find((t) => t._id === id)?.priority).toBe(0);
  });

  it("after holdReply, a press does nothing and says to press again; once answered, Undo undoes it", async () => {
    const ws = resetServer();
    const id = ws.run({ kind: "createTask", task: make("A") }).taskId!;
    const w = await window("review");
    w.mode = "holdReply";
    const pending = w.data.act({ kind: "setPriority", ids: [id], priority: 2 });
    await settle();
    w.mode = "online";
    expect(await w.data.undo()).toBe(false);
    expect(w.toasts.map((t) => t[0])).toContain("Saving… press Undo again when it's done");
    expect(ws.snapshot().tasks.find((t) => t._id === id)?.priority).toBe(2);
    await w.release();
    await pending;
    expect(await w.data.undo()).toBe(true);
    expect(ws.snapshot().tasks.find((t) => t._id === id)?.priority).toBe(0);
  });
});

describe("round 8, finding 3: a bulk undo builds its revision lookup once", () => {
  it("adds one lookup entry per document it put back, with a full history", async () => {
    // The reviewer's repro: counts insertions of revision pairs (a version, or `{ from, to }`) keyed by document.
    const ws = resetServer();
    const ids = Array.from(
      { length: 400 },
      (_, i) => ws.run({ kind: "createTask", task: make(`T${i}`) }).taskId!,
    );
    const w = await window("review");
    for (let i = 0; i < 79; i++)
      await w.data.act({ kind: "setPriority", ids: [ids[i]!], priority: 2 });
    await w.data.act({ kind: "setStatus", ids, status: "done" });
    const set = vi.spyOn(Map.prototype, "set");
    let calls: unknown[][];
    try {
      expect(await w.data.undo()).toBe(true);
    } finally {
      calls = [...set.mock.calls];
      set.mockRestore();
    }
    // The page's: `{ from, to }` by document (before), or a version by `document@version` (`same`). The in-process
    // server's own map of versions by document isn't the page's work.
    const inserts = calls.filter(
      ([k, v]) =>
        typeof k === "string" &&
        k.startsWith("tasks:") &&
        (typeof (v as { from?: unknown } | null)?.from === "number" ||
          (typeof v === "number" && k.includes("@"))),
    ).length;
    expect(inserts).toBeLessThanOrEqual(400);
  });
});
