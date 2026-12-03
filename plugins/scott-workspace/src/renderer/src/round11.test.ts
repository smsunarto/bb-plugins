// BBP-250 round 11's repros that still apply, in real tabs (testing/windows.ts), as round 13 left them: Undo runs only
// with no write out, and a press meanwhile does nothing. A same-title resave takes no history step. A save that wasn't
// confirmed is dropped by the Undo that reaches it.
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { Client } from "./data";
import { closeToast, getUI, holdToast, toast } from "./store";
import { pause, resetServer, server, settle, window } from "./testing/windows";

const make = (title: string) => ({
  title,
  notes: "",
  status: "todo" as const,
  priority: 0,
  tags: [],
  length: 60,
  link: "",
});

beforeEach(() => void vi.useFakeTimers());
afterEach(() => void vi.useRealTimers());

type Tab = Awaited<ReturnType<typeof window>>;
const renamed = (w: Tab) => ({
  sent: (p: Parameters<typeof w.data.undoable>[0]) => w.data.undoable(p, "Renamed"),
});
const clientOf = (w: Tab): Client => (w as unknown as { client(): Client }).client();
const task = (id: string) =>
  server()
    .snapshot()
    .tasks.find((t) => t._id === id)!;
const NOT_CONFIRMED = "Can't undo: that save wasn't confirmed";

/** A rename whose reply is held, then the same title saved again: the reviewer's resave. */
async function renameTwice(w: Tab, id: string, title: string) {
  w.mode = "holdReply";
  w.saver.save(id, "title", title, w.seen(id, "title"), renamed(w));
  await settle();
  w.saver.save(id, "title", title, w.saver.shownOf(id, "title", "rename"), renamed(w));
  w.mode = "online";
  await w.release();
  await w.sync();
  await pause();
}

it("round 11, finding 1 (capacity): 41 renames, each saved again, are 41 undos back to the first title", async () => {
  const id = resetServer().run({ kind: "createTask", task: make("Base") }).taskId!;
  const w = await window("A");
  for (let i = 1; i <= 41; i++) await renameTwice(w, id, `T${i}`);
  let count = 0;
  while (await w.data.undo()) count++;
  expect(count).toBe(41);
  expect(task(id).title).toBe("Base");
});

for (const rapid of [false, true])
  it(`round 11, finding 1: two presses after a rename saved again undo the rename, then the action before it (${rapid ? "pressed together" : "one after the other"})`, async () => {
    const id = resetServer().run({ kind: "createTask", task: make("Base") }).taskId!;
    const w = await window("A");
    await w.data.act({ kind: "setPriority", ids: [id], priority: 3 });
    await renameTwice(w, id, "Mine");
    const u1 = w.data.undo();
    if (!rapid) await u1;
    const u2 = w.data.undo();
    // Round 13: pressed while the first undo is out, the second does nothing; one more press then undoes the priority.
    expect(await Promise.all([u1, u2])).toEqual([true, !rapid]);
    if (rapid) expect(await w.data.undo()).toBe(true);
    expect(task(id)).toMatchObject({ title: "Base", priority: 0 });
  });

it("round 11, finding 1 (low 4): a peer's edit after a rename saved again doesn't cost the undo of another task", async () => {
  const ws = resetServer();
  const a = ws.run({ kind: "createTask", task: make("Base") }).taskId!;
  const b = ws.run({ kind: "createTask", task: make("Base") }).taskId!;
  const w = await window("A"),
    peer = await window("B");
  w.mode = "holdReply";
  w.saver.save(b, "title", "Mine", w.seen(b, "title"), renamed(w));
  await settle();
  w.saver.save(b, "title", "Mine", w.saver.shownOf(b, "title", "rename"), renamed(w));
  w.mode = "online";
  await w.data.act({ kind: "setPriority", ids: [a], priority: 3 });
  await w.release();
  await w.sync();
  await pause();
  await peer.sync();
  peer.saver.save(b, "title", "Peer", peer.seen(b, "title"));
  await pause();
  expect(await w.data.undo()).toBe(true);
  expect(task(a).priority).toBe(0);
  expect(task(b).title).toBe("Peer");
});

it("round 11, finding 2: a title typed while its rename's undo is out is kept for Keep mine or Use theirs", async () => {
  // The reviewer's compound-title repro: the rename's undo goes before "Newer" is typed, over the renamed title.
  const ws = resetServer();
  const id = ws.run({ kind: "createTask", task: make("Base") }).taskId!;
  const w = await window("A");
  const c = clientOf(w);
  let restores = 0,
    finishRestore!: () => void,
    finishSave!: () => void;
  w.data.connect({
    ...c,
    restore: async (entries, wid) => {
      const r = await c.restore(entries, wid);
      if (++restores === 1) await new Promise<void>((done) => (finishRestore = done));
      return r;
    },
    run: async (op, wid) => {
      if (op.kind === "updateTask" && op.patch.title === "Newer" && !finishSave)
        await new Promise<void>((done) => (finishSave = done));
      return c.run(op, wid);
    },
  });
  await settle();
  await renameTwice(w, id, "Mine");
  const shown = w.seen(id, "title");
  const undone = w.data.undo();
  await settle();
  expect(restores).toBe(1);
  w.saver.save(id, "title", "Newer", shown, renamed(w));
  await settle();
  finishRestore();
  expect(await undone).toBe(true);
  expect(restores).toBe(1);
  finishSave();
  await settle();
  await pause();
  await w.sync();
  expect(task(id).title).toBe("Base");
  expect(w.saver.draftOf(id, "title")).toMatchObject({ notes: "Newer", conflict: true });
  await w.saver.keepMine(id, "title");
  await pause();
  expect(task(id).title).toBe("Newer");
});

it("round 11, finding 3: Undo after a rename lost its reply restores the page's own deletion", async () => {
  const id = resetServer().run({ kind: "createTask", task: make("Base") }).taskId!;
  const w = await window("A");
  const c = clientOf(w);
  let lose!: (e: Error) => void;
  let sent = 0;
  w.data.connect({
    ...c,
    run: async (op, wid) => {
      const r = await c.run(op, wid);
      if (op.kind === "updateTask" && ++sent === 1)
        await new Promise((_, reject) => (lose = reject));
      return r;
    },
  });
  await settle();
  w.saver.save(id, "title", "Mine", w.seen(id, "title"), renamed(w));
  await settle();
  await w.data.act({ kind: "deleteTask", id });
  await w.sync();
  expect(server().snapshot().tasks.length).toBe(0);
  lose(new Error("Connection reset"));
  await settle();
  expect(await w.data.undo()).toBe(true);
  expect(server().snapshot().tasks.length).toBe(1);
});

it("round 11, finding 3 (parked draft): Undo on another row runs while a draft that lost its reply waits", async () => {
  const ws = resetServer();
  const id = ws.run({ kind: "createTask", task: make("Base") }).taskId!;
  const b = ws.run({ kind: "createTask", task: make("B") }).taskId!;
  const w = await window("A");
  const c = clientOf(w);
  let lose!: () => void;
  let n = 0;
  w.data.connect({
    ...c,
    run: async (op, wid) => {
      if (op.kind === "updateTask" && ++n === 1) {
        await c.run(op, wid);
        return new Promise((_, reject) => (lose = () => reject(new Error("Disconnected"))));
      }
      return c.run(op, wid);
    },
  });
  await settle();
  const prior = w.seen(id, "title");
  const stale = { ...prior };
  w.saver.save(id, "title", "Mine", prior, renamed(w));
  await settle();
  w.saver.edit(id, "title", "Other", stale, { editing: true });
  lose();
  await settle();
  w.saver.cancel(id, "title", stale);
  await settle();
  await w.data.act({ kind: "setPriority", ids: [b], priority: 2 });
  expect(await w.data.undo()).toBe(true);
  expect(task(b).priority).toBe(0);
});

it("round 13: ⌘Z pressed three times during a save shows one busy note", () => {
  for (let i = 0; i < 3; i++) holdToast("Saving… press Undo again when it's done");
  expect(getUI().toasts.map((x) => x.msg)).toEqual(["Saving… press Undo again when it's done"]);
  closeToast(getUI().toasts[0]!.id);
  vi.advanceTimersByTime(1_000);
  expect(getUI().toasts).toEqual([]);
});

it("round 11, finding 5 (as of round 13): the busy note has no countdown; it stays until every write is answered", () => {
  const held = holdToast("Saving… press Undo again when it's done");
  toast("Renamed");
  vi.advanceTimersByTime(120_000);
  expect(getUI().toasts.map((x) => x.msg)).toEqual(["Saving… press Undo again when it's done"]);
  closeToast(held);
  vi.advanceTimersByTime(1_000);
  expect(getUI().toasts).toEqual([]);
});

it("round 11, finding 1: a title saved as it already was, with no rename in history, leaves earlier steps undoable", async () => {
  const id = resetServer().run({ kind: "createTask", task: make("Base") }).taskId!;
  const w = await window("A");
  await w.data.act({ kind: "setPriority", ids: [id], priority: 2 });
  const rev = task(id)._rev;
  w.saver.save(id, "title", "Base", w.seen(id, "title"), renamed(w));
  await settle();
  await pause();
  await w.sync();
  // The save went, and moved the task to a new version.
  expect(task(id)._rev).not.toBe(rev);
  expect(await w.data.undo()).toBe(true);
  expect(task(id).priority).toBe(0);
});

it("round 11, finding 3: a save the server refused wrote nothing, so Undo doesn't call it unconfirmed", async () => {
  const id = resetServer().run({ kind: "createTask", task: make("Base") }).taskId!;
  const w = await window("A"),
    peer = await window("B");
  w.saver.save(id, "title", "Mine", w.seen(id, "title"), renamed(w));
  await settle();
  await w.sync();
  // Saved again, reaching the server only after a peer's title.
  w.mode = "holdRequest";
  w.saver.save(id, "title", "Mine!", w.saver.shownOf(id, "title", "rename"), renamed(w));
  await settle();
  await peer.sync();
  peer.saver.save(id, "title", "Peer", peer.seen(id, "title"));
  await pause();
  w.mode = "online";
  await w.release();
  await w.sync();
  await pause();
  expect(w.saver.draftOf(id, "title")?.conflict).toBe(true);
  w.saver.discard(id, "title");
  await w.data.undo();
  expect(w.said()).not.toContain(NOT_CONFIRMED);
  expect(task(id).title).toBe("Peer");
});
