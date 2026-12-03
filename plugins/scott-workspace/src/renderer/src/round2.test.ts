// BBP-250 round 2 review: the reviewer's repros, in real tabs (testing/windows.ts), named after the finding each
// reproduces. The version model they test: one revision per field, raised by every accepted save; a save names that
// revision only; write ids only make resends safe, and a resend gets its first run's result back. The inline rename's
// (finding 6): round2row.test.tsx. The server's (3, 4, 9): src/server/consistency.test.ts and migrations.test.ts.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  pause,
  resetServer,
  server,
  serverText,
  settle,
  storedTexts,
  window,
} from "./testing/windows";

let task: string;
beforeEach(() => {
  vi.useFakeTimers();
  task = resetServer().run({
    kind: "createTask",
    task: {
      title: "Base",
      status: "todo",
      priority: 0,
      tags: [],
      length: 60,
      notes: "base",
      link: "",
    },
  }).taskId!;
});
afterEach(() => void vi.useRealTimers());

describe("round 2, finding 1: an earlier save of the same editor can't confirm a newer revert", () => {
  it("keeps a revert over two acknowledged saves while the second read is offline", async () => {
    const a = await window("A");
    let shown = a.type(task, "title", "First");
    await pause();
    await a.sync();
    expect(a.data.confirmedTask(task)?.title).toBe("First");
    a.mode = "holdReply";
    shown = a.type(task, "title", "Second", shown);
    await pause();
    expect(serverText(task).title).toBe("Second");
    a.mode = "offline";
    await a.release();
    a.type(task, "title", "First", shown);
    await pause();
    expect(storedTexts()).toContain("First");
    await a.reconnect();
    await pause();
    expect(serverText(task).title).toBe("First");
    expect(a.saver.draftOf(task, "title")).toBeUndefined();
  });

  it("an older snapshot of its own save can't confirm the revert that follows it", async () => {
    const a = await window("A");
    a.mode = "holdReply";
    let shown = a.type(task, "title", "First");
    await pause();
    await a.sync();
    expect(a.data.confirmedTask(task)!.title).toBe("First");
    shown = a.type(task, "title", "Second", shown);
    await a.release();
    await pause();
    expect(serverText(task).title).toBe("Second");
    a.mode = "offline";
    a.type(task, "title", "First", shown);
    await a.release();
    await pause();
    expect(a.data.confirmedTask(task)!.title).toBe("First");
    expect(storedTexts()).toContain("First");
  });
});

describe("round 2, finding 2: a request arriving late can't overwrite what was saved after it", () => {
  it("a reopened revert survives the previous page's request arriving late", async () => {
    const a = await window("A");
    a.mode = "holdRequest";
    const shown = a.type(task, "title", "First");
    await pause();
    a.type(task, "title", "Base", shown);
    a.close();
    const b = await window("B");
    await pause();
    await b.sync();
    expect(serverText(task).title).toBe("Base");
    await a.release();
    await b.sync();
    await pause();
    expect(serverText(task).title === "Base" || storedTexts().includes("Base")).toBe(true);
    expect(serverText(task).title).toBe("Base");
  });
});

describe("round 2, finding 3: a resent restore learns what its first run did", () => {
  it("a replayed restore returns the revision it restored, after a peer edit", () => {
    const ws = server();
    const a = ws.run({ kind: "setPriority", ids: [task], priority: 2 });
    const first = ws.restore(a.undo, "w_restore001");
    ws.run({
      kind: "updateTask",
      id: task,
      patch: { notes: "peer notes" },
      from: { notes: [ws.snapshot().tasks[0]!._v!.notes] },
    });
    const replay = ws.restore(a.undo, "w_restore001");
    expect(replay.revs).toEqual(first.revs);
  });
});

describe("round 2, finding 5: saves of the text already there don't cost the editor its revision", () => {
  it("lands a change after four acknowledged saves of the same text", async () => {
    const a = await window("A");
    let shown = a.seen(task, "title");
    for (let i = 0; i < 4; i++) {
      shown = a.type(task, "title", "Base!", shown);
      shown = a.type(task, "title", "Base", shown);
      await pause();
      await a.sync();
    }
    a.type(task, "title", "Changed", shown);
    await pause();
    expect(serverText(task).title).toBe("Changed");
  });
});

describe("round 2, finding 8: nothing is kept for drafts and editors that are done", () => {
  it("leaves the saver's tables empty once every save is answered and the editor is gone", async () => {
    const a = await window("A");
    let shown = a.seen(task, "title");
    for (let i = 0; i < 20; i++) {
      shown = a.type(task, "title", `Title ${i}`, shown);
      await pause();
      await a.sync();
    }
    expect(a.saver.retained()).toEqual({
      drafts: 0,
      timers: 0,
      inFlight: 0,
      listeners: 0,
      hooks: 0,
      told: 0,
      locals: 0,
      localSent: 0,
      localSources: 0,
      localAlso: 0,
      sources: 0,
    });
    expect(a.data.retained()).toEqual({ pending: 0, creating: 0 });
  });
});

describe("round 2, finding 6: an inline rename committed when its row goes follows the submit rules", () => {
  it("a blank title is never saved; it stays a draft", async () => {
    const a = await window("A");
    const opened = { ...a.seen(task, "title") };
    a.saver.edit(task, "title", "   ", a.seen(task, "title"), { editing: true });
    a.saver.release(task, "title", opened);
    await pause();
    expect(serverText(task).title).toBe("Base");
    expect(a.saver.draftOf(task, "title")).toMatchObject({ invalid: true });
  });
});

describe("round 2, finding 6: an inline rename left open when the page reloads", () => {
  it("is saved trimmed by the next page, with Undo", async () => {
    const a = await window("A");
    a.saver.edit(task, "title", "  Reloaded  ", a.seen(task, "title"), { editing: true });
    a.close();
    const b = await window("B");
    await pause();
    await b.sync();
    expect(serverText(task).title).toBe("Reloaded");
    expect(await b.data.undo()).toBe(true);
    await pause();
    expect(serverText(task).title).toBe("Base");
  });

  it("a blank one isn't saved; the next page keeps it as a draft", async () => {
    const a = await window("A");
    a.saver.edit(task, "title", " ", a.seen(task, "title"), { editing: true });
    a.close();
    const b = await window("B");
    await pause();
    await b.sync();
    expect(serverText(task).title).toBe("Base");
    expect(b.saver.draftOf(task, "title")).toMatchObject({ invalid: true });
  });
});

describe("Keep mine and an earlier save whose outcome wasn't known", () => {
  it("replaces whatever that save did, never settling on its old answer", async () => {
    const a = await window("A", false),
      b = await window("B", false);
    // A's save lands but its reply is lost; B (no Web Locks) copies A's draft and asks about it.
    a.mode = "holdReply";
    a.type(task, "title", "From A");
    await pause();
    expect(serverText(task).title).toBe("From A");
    a.close();
    const c = await window("C", false);
    void b;
    await pause();
    // Meanwhile another window saves over it.
    const d = await window("D", false);
    d.type(task, "title", "From D");
    await pause();
    await c.sync();
    expect(c.saver.draftOf(task, "title")).toMatchObject({ notes: "From A", conflict: true });
    await c.saver.keepMine(task, "title");
    await pause();
    expect(serverText(task).title).toBe("From A");
    expect(c.saver.draftOf(task, "title")).toBeUndefined();
  });
});

describe("a save of the same text and an older undo", () => {
  it("an autosave that typed and reverted the title changed nothing, so an older undo still runs (round 13)", async () => {
    const a = await window("A");
    await a.data.act({ kind: "setPriority", ids: [task], priority: 2 });
    let shown = a.seen(task, "title");
    shown = a.type(task, "title", "Base!", shown);
    a.type(task, "title", "Base", shown);
    await pause();
    await a.sync();
    expect(await a.data.undo()).toBe(true);
    await settle();
    expect(serverText(task).title).toBe("Base");
    expect(server().snapshot().tasks[0]!.priority).toBe(0);
  });
});
