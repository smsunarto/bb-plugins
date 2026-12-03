// BBP-250 round 4 review: the reviewer's repros, in real tabs (testing/windows.ts), named after the finding each
// reproduces. A reply to an earlier edit settles nothing until a read after it; an inline rename recovered after a
// reload restores the draft it opened on, blank or unchanged, with its Undo; an open rename stored by format 4 is asked
// about; a reply's revisions reach a row this page put back; an undo refused only for its read's age stays.
// The server's (7, 8, 9): src/server/round4.test.ts.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  pause,
  resetServer,
  server,
  serverText,
  shared,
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

describe("round 4, finding 1: a reply to an earlier edit settles nothing until a read after it", () => {
  it("keeps the same text typed again when the read after the late reply fails and the field is left", async () => {
    const a = await window("A"),
      b = await window("B");
    a.mode = "holdReply";
    let shown = a.type(task, "title", "First");
    await pause();
    await a.sync();
    await b.sync();
    expect(a.data.confirmedTask(task)?.title).toBe("First");
    b.type(task, "title", "Peer");
    await pause();
    shown = a.type(task, "title", "Second", shown);
    a.type(task, "title", "First", shown);
    await pause();
    a.mode = "offline";
    await a.release();
    a.saver.flush(task, "title");
    await pause();
    expect(storedTexts()).toContain("First");
    expect(a.saver.draftOf(task, "title")?.notes).toBe("First");
    // Back online, the read finds Peer: asked about, not settled.
    await a.reconnect();
    await pause();
    expect(a.saver.draftOf(task, "title")).toMatchObject({ notes: "First", conflict: true });
    expect(serverText(task).title).toBe("Peer");
  });
});

describe("round 4, finding 2: a blank inline rename recovered after a reload restores the failed rename it opened on", () => {
  it("keeps the failed title and sends it", async () => {
    const a = await window("A");
    a.mode = "offline";
    a.saver.save(task, "title", "Keep this draft", a.seen(task, "title"));
    await pause();
    const shown = a.saver.shownOf(task, "title", "rename");
    a.saver.edit(task, "title", "   ", shown, { editing: true });
    a.close();
    const b = await window("B");
    await b.sync();
    await pause();
    expect(
      serverText(task).title === "Keep this draft" || storedTexts().includes("Keep this draft"),
    ).toBe(true);
    expect(serverText(task).title).toBe("Keep this draft");
  });
});

describe("round 4, finding 3: an open rename stored by the format-4 saver is kept and asked about", () => {
  it("recovers a pending title left by the round-3 tab during the upgrade", async () => {
    const base = Number(server().snapshot().tasks[0]!._v!.title.slice(1));
    shared.set(
      `scott-workspace.draft:w_previous:${task}:title`,
      JSON.stringify({
        at: 1,
        base,
        failed: "Failed to fetch",
        gen: "old-gen",
        notes: "Unsent rename",
        opened: "Unsent rename",
        unsubmitted: true,
        v: 4,
      }),
    );
    const a = await window("new page");
    await a.sync();
    await pause();
    expect(
      serverText(task).title === "Unsent rename" || storedTexts().includes("Unsent rename"),
    ).toBe(true);
    expect(a.saver.draftOf(task, "title")).toMatchObject({
      notes: "Unsent rename",
      conflict: true,
    });
    await a.saver.keepMine(task, "title");
    await pause();
    expect(serverText(task).title).toBe("Unsent rename");
  });
});

describe("round 4, finding 4: a reply's revision reaches a row this page put back", () => {
  it("edits an undone title over the undo's revision while the read after it is delayed", async () => {
    const a = await window("A");
    a.saver.save(task, "title", "Renamed", a.seen(task, "title"), {
      sent: (p) => a.data.undoable(p, "Renamed"),
    });
    await pause();
    await a.sync();
    a.mode = "holdReply";
    const undone = a.data.undo();
    await pause();
    a.mode = "offline";
    await a.release();
    expect(await undone).toBe(true);
    const shown = a.seen(task, "title");
    expect(shown.text).toBe("Base");
    a.type(task, "title", "After undo", shown);
    a.mode = "online";
    await pause();
    expect(serverText(task).title).toBe("After undo");
  });
});

describe("round 4, finding 5: an undo refused only because its read was too old stays", () => {
  it("undoes after the read the refusal starts", async () => {
    const a = await window("A");
    await a.data.act({ kind: "setPriority", ids: [task], priority: 2 });
    await a.sync();
    const ws = server();
    ws.docs.transaction(() => ws.docs.setCounter("revision", ws.docs.revision() + 50001));
    expect(await a.data.undo()).toBe(false);
    await a.sync();
    expect(await a.data.undo()).toBe(true);
    await pause();
    expect(server().snapshot().tasks[0]!.priority).toBe(0);
  });
});

describe("round 4, finding 6: an unchanged rename recovered over a failed rename lands", () => {
  it("lands from the next tab, which has no step for it (round 13: a resend never makes one)", async () => {
    const a = await window("A");
    a.mode = "offline";
    a.saver.save(task, "title", "Mine", a.seen(task, "title"), {
      sent: (p) => a.data.undoable(p, "Renamed"),
    });
    await pause();
    const s = a.saver.shownOf(task, "title", "rename");
    const next = a.saver.edit(task, "title", "Minex", s, { editing: true })!;
    a.saver.edit(task, "title", "Mine", next, { editing: true });
    a.close();
    const b = await window("B");
    await b.sync();
    await pause();
    expect(serverText(task).title).toBe("Mine");
    expect(await b.data.undo()).toBe(false);
    await pause();
    expect(serverText(task).title).toBe("Mine");
  });
});
