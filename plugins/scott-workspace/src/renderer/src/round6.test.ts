// BBP-250 round 6 review: the reviewer's repros, in real tabs (testing/windows.ts), named after the finding each
// reproduces. No read clears a draft: only the reply to its own save of the edit it holds does. Each undo takes its step
// when it's pressed, and a step put back goes below newer actions. A rename round 4's build converted is kept as a rename.
// The server's (5): src/server/round6.test.ts.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  pause,
  resetServer,
  server,
  serverText,
  settle,
  shared,
  storedTexts,
  window,
} from "./testing/windows";

const make = (title: string) => ({
  title,
  status: "todo" as const,
  priority: 0,
  tags: [],
  length: 60,
  notes: "",
  link: "",
});

let task: string;
beforeEach(() => {
  vi.useFakeTimers();
  task = resetServer().run({
    kind: "createTask",
    task: { ...make("Base"), notes: "base" },
  }).taskId!;
});
afterEach(() => void vi.useRealTimers());

const titleRev = (id: string) =>
  Number(
    server()
      .snapshot()
      .tasks.find((t) => t._id === id)!
      ._v!.title.slice(1),
  );

describe("round 6, finding 1: only a draft's own save clears it", () => {
  it("keeps text typed after a read sent after the previous acknowledgement", async () => {
    // The reviewer's repro.
    const a = await window("A"),
      b = await window("B");
    a.mode = "holdReply";
    let shown = a.type(task, "title", "First");
    await pause();
    await b.sync();
    shown = a.type(task, "title", "Second", shown);
    a.mode = "online";
    await a.release();
    await a.sync();
    expect(a.data.confirmedTask(task)?.title).toBe("First");
    b.saver.save(task, "title", "Peer", b.seen(task, "title"));
    await settle();
    expect(serverText(task).title).toBe("Peer");
    a.mode = "offline";
    a.type(task, "title", "First", shown);
    await pause();
    await a.reconnect();
    await pause();
    expect(storedTexts()).toContain("First");
  });

  it("sends text typed back to what the server holds, and that save's reply clears it", async () => {
    const a = await window("A");
    a.mode = "holdReply";
    let shown = a.type(task, "title", "First");
    await pause();
    const first = titleRev(task);
    shown = a.type(task, "title", "Second", shown);
    a.type(task, "title", "First", shown);
    await pause();
    a.mode = "online";
    await a.release();
    await pause();
    await a.sync();
    expect(serverText(task).title).toBe("First");
    // Its own save went: the field moved past the revision the first save left.
    expect(titleRev(task)).toBeGreaterThan(first);
    expect(a.saver.draftOf(task, "title")).toBeUndefined();
  });

  it("an adopted save with no edit id is resent, then its newest edit is sent, and nothing is left behind", async () => {
    const base = titleRev(task);
    shared.set(
      `scott-workspace.draft:w_gone:${task}:title`,
      JSON.stringify({
        notes: "Adopted",
        base,
        at: Date.now(),
        v: 5,
        gen: "g",
        attempt: {
          wid: `wr_${server().snapshot().revision}_${"1f".repeat(10)}`,
          text: "Adopted",
          base,
        },
      }),
    );
    const a = await window("A");
    await pause();
    await a.sync();
    expect(serverText(task).title).toBe("Adopted");
    expect(a.saver.draftOf(task, "title")).toBeUndefined();
    expect(storedTexts()).not.toContain("Adopted");
  });
});

describe("round 6, finding 2: an undo takes its step when it's pressed", () => {
  it("never undoes an action made after both presses", async () => {
    // The reviewer's repro.
    const a = await window("A");
    const x = await a.data.act({ kind: "createTask", task: make("Second task") });
    const other = x!.taskId!;
    await a.data.act({ kind: "setPriority", ids: [task], priority: 2 });
    await a.data.act({ kind: "setStatus", ids: [task], status: "done" });
    await a.sync();
    a.mode = "holdReply";
    const u1 = a.data.undo();
    const u2 = a.data.undo();
    await settle();
    a.mode = "online";
    await a.data.act({ kind: "setPriority", ids: [other], priority: 3 });
    await a.release();
    // Round 13: the second press came while the first was out, so it did nothing.
    expect(await u1).toBe(true);
    expect(await u2).toBe(false);
    expect(
      server()
        .snapshot()
        .tasks.find((t) => t._id === other)?.priority,
    ).toBe(3);
    expect(
      server()
        .snapshot()
        .tasks.find((t) => t._id === task),
    ).toMatchObject({
      status: "todo",
      priority: 2,
    });
  });
});

describe("round 6, finding 3: a step put back goes below newer actions", () => {
  it("the next undo takes the action made after the refused one", async () => {
    // The reviewer's repro.
    const a = await window("A");
    const x = await a.data.act({ kind: "createTask", task: make("Another") });
    await a.data.act({ kind: "setPriority", ids: [task], priority: 2 });
    await a.sync();
    const ws = server();
    ws.docs.transaction(() => ws.docs.setCounter("revision", ws.docs.revision() + 50001));
    a.mode = "holdReply";
    const old = a.data.undo();
    await settle();
    a.mode = "online";
    await a.sync();
    await a.data.act({ kind: "setPriority", ids: [x!.taskId!], priority: 3 });
    await a.release();
    expect(await old).toBe(false);
    await a.data.undo();
    expect(ws.snapshot().tasks.find((t) => t._id === x!.taskId)?.priority).toBe(0);
    // The refused step is still there, under it.
    expect(await a.data.undo()).toBe(true);
    expect(ws.snapshot().tasks.find((t) => t._id === task)?.priority).toBe(0);
  });
});

// Round 20 (#1) supersedes the newer action here: while the Undo of a row is out, an action on that row is refused, so
// the step put back is the next undo.
describe("round 6, finding 3, on one task: a step put back goes below a newer action on the same row", () => {
  it("an action on the row while its Undo is out is refused; the next undo takes the refused step", async () => {
    const a = await window("A");
    await a.data.act({ kind: "setPriority", ids: [task], priority: 2 });
    await a.sync();
    const ws = server();
    ws.docs.transaction(() => ws.docs.setCounter("revision", ws.docs.revision() + 50001));
    a.mode = "holdReply";
    const old = a.data.undo();
    await settle();
    a.mode = "online";
    await a.sync();
    expect(await a.data.act({ kind: "setPriority", ids: [task], priority: 3 })).toBeNull();
    expect(a.said().at(-1)).toBe("Undo or Redo is saving this task. Try again when it's done");
    await a.release();
    expect(await old).toBe(false);
    expect(ws.snapshot().tasks[0]!.priority).toBe(2);
    expect(await a.data.undo()).toBe(true);
    expect(ws.snapshot().tasks[0]!.priority).toBe(0);
  });
});

describe("round 6, finding 1: a rename typed back while its save is out is one Undo step", () => {
  const renamed = (a: Awaited<ReturnType<typeof window>>) => ({
    sent: (p: Parameters<typeof a.data.undoable>[0]) => a.data.undoable(p, "Renamed"),
  });

  it("typed away and back in the rename: its own save goes, and one Undo returns the title", async () => {
    const a = await window("A");
    a.mode = "holdReply";
    a.saver.save(task, "title", "Mine", a.seen(task, "title"), renamed(a));
    await pause();
    const opened = a.saver.shownOf(task, "title", "rename");
    const at = { ...opened };
    const next = a.saver.edit(task, "title", "Minex", opened, { editing: true })!;
    a.saver.edit(task, "title", "Mine", next, { editing: true });
    a.saver.release(task, "title", at);
    const first = titleRev(task);
    a.mode = "online";
    await a.release();
    await pause();
    await a.sync();
    expect(titleRev(task)).toBeGreaterThan(first);
    expect(a.saver.draftOf(task, "title")).toBeUndefined();
    expect(await a.data.undo()).toBe(true);
    await pause();
    expect(serverText(task).title).toBe("Base");
  });

  it("submitted again with the same text: still one step", async () => {
    const a = await window("A");
    a.mode = "holdReply";
    a.saver.save(task, "title", "Mine", a.seen(task, "title"), renamed(a));
    await pause();
    a.saver.save(task, "title", "Mine", a.saver.shownOf(task, "title", "rename"), renamed(a));
    a.mode = "online";
    await a.release();
    await pause();
    await a.sync();
    expect(a.saver.draftOf(task, "title")).toBeUndefined();
    expect(await a.data.undo()).toBe(true);
    await pause();
    expect(serverText(task).title).toBe("Base");
  });

  it("submitted again after the follow-up save failed offline: the failed save is dropped, then the rename undoes", async () => {
    const a = await window("A");
    a.mode = "holdReply";
    a.saver.save(task, "title", "Mine", a.seen(task, "title"), renamed(a));
    await pause();
    a.saver.save(task, "title", "Mine", a.saver.shownOf(task, "title", "rename"), renamed(a));
    a.mode = "offline";
    await a.release();
    await pause();
    expect(a.saver.draftOf(task, "title")).toMatchObject({ failed: expect.any(String) });
    a.mode = "online";
    a.saver.save(task, "title", "Mine", a.saver.shownOf(task, "title", "rename"), renamed(a));
    await pause();
    await a.sync();
    expect(a.saver.draftOf(task, "title")).toBeUndefined();
    // Round 13: the follow-up save failed, so the Undo that reaches it says so and drops it; its resend adds nothing.
    expect(await a.data.undo()).toBe(false);
    // Round 14: the resubmission landed its text, so it says the change can't be undone.
    expect(a.said().at(-1)).toBe("That change can't be undone");
    expect(await a.data.undo()).toBe(true);
    await pause();
    expect(serverText(task).title).toBe("Base");
  });

  it("a peer's change to the task between the two saves still refuses the Undo", async () => {
    const a = await window("A"),
      b = await window("B");
    a.mode = "holdReply";
    a.saver.save(task, "title", "Mine", a.seen(task, "title"), renamed(a));
    await pause();
    a.saver.save(task, "title", "Mine", a.saver.shownOf(task, "title", "rename"), renamed(a));
    await b.data.act({ kind: "setPriority", ids: [task], priority: 3 });
    a.mode = "online";
    await a.release();
    await pause();
    await a.sync();
    expect(await a.data.undo()).toBe(false);
    await pause();
    expect(server().snapshot().tasks[0]).toMatchObject({ title: "Mine", priority: 3 });
  });
});

describe("round 6, finding 4: a rename round 4's build converted is kept as a rename", () => {
  // What round 4's saver stored for a format-4 inline rename it adopted: format 5, waiting for Keep mine, its markers gone.
  const converted = (at?: number) =>
    JSON.stringify({
      base: titleRev(task),
      gen: "legacy",
      notes: "  New name  ",
      conflict: true,
      v: 5,
      edit: "e",
      ...(at === undefined ? {} : { at }),
    });

  for (const [label, at] of [
    ["typed before format 5 went live", Date.UTC(2026, 11, 3, 1, 30)],
    ["stored with no time", undefined],
  ] as const)
    it(`is trimmed and undoable when kept: ${label}`, async () => {
      shared.set(`scott-workspace.draft:w_r4tab:${task}:title`, converted(at));
      const a = await window("A");
      await pause();
      expect(a.saver.draftOf(task, "title")).toMatchObject({ conflict: true, unsure: true });
      await a.saver.keepMine(task, "title");
      await pause();
      expect(serverText(task).title).toBe("New name");
      expect(await a.data.undo()).toBe(true);
      await pause();
      expect(serverText(task).title).toBe("Base");
    });

  it("a title conflict typed since format 5 went live stays an ordinary save", async () => {
    shared.set(`scott-workspace.draft:w_r5tab:${task}:title`, converted(Date.now()));
    const a = await window("A");
    await pause();
    expect(a.saver.draftOf(task, "title")).toMatchObject({ conflict: true });
    expect(a.saver.draftOf(task, "title")?.unsure).toBeUndefined();
    await a.saver.keepMine(task, "title");
    await pause();
    expect(serverText(task).title).toBe("  New name  ");
  });
});

describe("round 6, finding 5: a page's write ids are in a form no earlier server took", () => {
  it("names the revision read behind a prefix the old validator refused", async () => {
    const a = await window("A");
    const wid = a.data.newWid();
    expect(wid).toMatch(/^wr_\d{1,10}_[0-9a-f]{20}$/);
    // validators.ts writeId on main and at every round of this branch.
    expect(/^w_[0-9a-z]{8,32}$/.test(wid)).toBe(false);
  });
});
