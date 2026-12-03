// BBP-250 round 11: the reviewer's repros, in real tabs (testing/windows.ts), as round 12 left them: a press that
// reaches a save that wasn't confirmed stops there, and the next press undoes the step below. A same-title resave takes
// no history step. Every restore waits for the writes sent before it. A save that fails, for any reason, no longer
// holds Undo. A press shows "Waiting for save…" from the press until its restore goes.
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
    expect(await Promise.all([u1, u2])).toEqual([true, true]);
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

it("round 11, finding 2: a save started while presses wait makes the next restore wait for it (round 12: a failed save ends its press)", async () => {
  const ws = resetServer();
  const id = ws.run({ kind: "createTask", task: make("Base") }).taskId!;
  const other = ws.run({ kind: "createTask", task: make("Other") }).taskId!;
  const third = ws.run({ kind: "createTask", task: make("Third") }).taskId!;
  const w = await window("A");
  const c = clientOf(w);
  let lose!: () => void, finishSave!: () => void;
  let restores = 0,
    renames = 0;
  w.data.connect({
    ...c,
    run: async (op, wid) => {
      // The rename lands, its reply is lost, and every resend fails too.
      if (op.kind === "updateTask" && op.id === id) {
        if (++renames > 1) throw new Error("Disconnected");
        await c.run(op, wid);
        return new Promise((_, reject) => (lose = () => reject(new Error("Disconnected"))));
      }
      if (op.kind === "updateTask" && op.id === other)
        await new Promise<void>((done) => (finishSave = done));
      return c.run(op, wid);
    },
    restore: (entries, wid) => (restores++, c.restore(entries, wid)),
  });
  await settle();
  await w.data.act({ kind: "setPriority", ids: [third], priority: 2 });
  w.saver.save(id, "title", "Mine", w.seen(id, "title"), renamed(w));
  await settle();
  const first = w.data.undo(),
    undone = w.data.undo();
  await settle();
  // Typed on another task while the presses wait for the rename.
  w.saver.save(other, "title", "Newer", w.seen(other, "title"), renamed(w));
  await settle();
  lose();
  await settle();
  expect(restores).toBe(0);
  finishSave();
  expect(await first).toBe(false);
  expect(await undone).toBe(true);
  expect(restores).toBe(1);
  expect(task(third).priority).toBe(0);
  expect(task(other).title).toBe("Newer");
  expect(w.said()).toContain(NOT_CONFIRMED);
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

for (const coded of [false, true])
  it(`round 11, finding 3: a rename that fails ${coded ? "with transport_error" : "with no code"} doesn't hold Undo; the press says so, and the next undoes the step below`, async () => {
    const ws = resetServer();
    const id = ws.run({ kind: "createTask", task: make("Base") }).taskId!;
    const b = ws.run({ kind: "createTask", task: make("B") }).taskId!;
    const w = await window("A");
    const c = clientOf(w);
    let lose: (() => void) | undefined;
    w.data.connect({
      ...c,
      run: async (op, wid) => {
        if (op.kind !== "updateTask") return c.run(op, wid);
        if (lose)
          throw Object.assign(new Error("Disconnected"), coded ? { code: "transport_error" } : {});
        await c.run(op, wid);
        return new Promise(
          (_, reject) =>
            (lose = () =>
              reject(
                Object.assign(new Error("Disconnected"), coded ? { code: "transport_error" } : {}),
              )),
        );
      },
    });
    await settle();
    await w.data.act({ kind: "setPriority", ids: [b], priority: 2 });
    w.saver.save(id, "title", "Mine", w.seen(id, "title"), renamed(w));
    await settle();
    const undone = w.data.undo();
    await settle();
    lose!();
    expect(await undone).toBe(false);
    expect(w.said()).toContain(NOT_CONFIRMED);
    expect(task(b).priority).toBe(2);
    expect(await w.data.undo()).toBe(true);
    expect(task(b).priority).toBe(0);
    expect(task(id).title).toBe("Mine");
    // The text is still the draft's, for Retry.
    expect(w.saver.draftOf(id, "title")).toBeDefined();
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

it("round 11, finding 5: a second press behind an undo that's out says it's waiting, for as long as it waits", async () => {
  const id = resetServer().run({ kind: "createTask", task: make("Base") }).taskId!;
  const w = await window("A");
  await w.data.act({ kind: "setPriority", ids: [id], priority: 2 });
  await w.data.act({ kind: "setStatus", ids: [id], status: "done" });
  w.mode = "holdReply";
  const first = w.data.undo();
  await settle();
  const second = w.data.undo();
  await vi.advanceTimersByTimeAsync(1000);
  expect(w.said()).toContain("Waiting for save…");
  w.mode = "online";
  await w.release();
  expect(await Promise.all([first, second])).toEqual([true, true]);
  expect(task(id)).toMatchObject({ status: "todo", priority: 0 });
});

it("round 11, finding 5: the waiting note has no countdown; it stays until the press's restore goes", () => {
  const held = holdToast("Waiting for save…");
  toast("Renamed");
  vi.advanceTimersByTime(120_000);
  expect(getUI().toasts.map((x) => x.msg)).toEqual(["Waiting for save…"]);
  closeToast(held);
  vi.advanceTimersByTime(1_000);
  expect(getUI().toasts).toEqual([]);
});

for (const [again, pressed] of [
  [false, "before"],
  [false, "after"],
  [true, "after"],
] as const)
  it(`round 11, finding 3: a ${again ? "same-text resave" : "first save"} whose reply is lost, pressed ${pressed} the loss: Undo says so; Retry lands what it sent, undoable`, async () => {
    const ws = resetServer();
    const id = ws.run({ kind: "createTask", task: make("Base") }).taskId!;
    const b = ws.run({ kind: "createTask", task: make("B") }).taskId!;
    const w = await window("A");
    const c = clientOf(w);
    let lose!: () => void;
    let sends = 0,
      readsDown = false;
    w.data.connect({
      ...c,
      // Reads can't reach the server, so the saver sends nothing again until Retry.
      snapshot: () => (readsDown ? Promise.reject(new Error("unreachable")) : c.snapshot()),
      changes: (since) => (readsDown ? Promise.reject(new Error("unreachable")) : c.changes(since)),
      run: async (op, wid) => {
        if (op.kind === "updateTask" && op.id === id && ++sends === (again ? 2 : 1)) {
          await c.run(op, wid);
          return new Promise((_, reject) => (lose = () => reject(new Error("Disconnected"))));
        }
        return c.run(op, wid);
      },
    });
    await settle();
    await w.data.act({ kind: "setPriority", ids: [b], priority: 2 });
    if (again) await renameTwice(w, id, "Mine");
    else {
      w.saver.save(id, "title", "Mine", w.seen(id, "title"), renamed(w));
      await settle();
    }
    readsDown = true;
    let undone: Promise<boolean> | undefined;
    if (pressed === "before") undone = w.data.undo();
    await settle();
    lose();
    await settle();
    undone ??= w.data.undo();
    expect(await undone).toBe(false);
    expect(w.said()).toContain(NOT_CONFIRMED);
    expect(task(b).priority).toBe(2);
    readsDown = false;
    w.saver.retryField(id, "title");
    await settle();
    await w.sync();
    await pause();
    expect(w.saver.draftOf(id, "title")).toBeUndefined();
    // The resend's answer is a step again (a rename), or moves the rename's step (a resave that changed nothing).
    expect(await w.data.undo()).toBe(true);
    expect(task(id).title).toBe("Base");
    expect(await w.data.undo()).toBe(true);
    expect(task(b).priority).toBe(0);
  });

it("round 11, finding 3: a failed save ends the first press; the queued presses undo the steps below it, its resends making no new step", async () => {
  const ws = resetServer();
  const a = ws.run({ kind: "createTask", task: make("A") }).taskId!;
  const b = ws.run({ kind: "createTask", task: make("B") }).taskId!;
  const w = await window("A");
  const c = clientOf(w);
  let lose: (() => void) | undefined;
  w.data.connect({
    ...c,
    // The rename never lands, and nothing sent again does either.
    run: async (op, wid) => {
      if (op.kind !== "updateTask") return c.run(op, wid);
      if (lose) throw new Error("Disconnected");
      return new Promise((_, reject) => (lose = () => reject(new Error("Disconnected"))));
    },
  });
  await settle();
  await w.data.act({ kind: "setPriority", ids: [a], priority: 2 });
  await w.data.act({ kind: "setStatus", ids: [a], status: "done" });
  w.saver.save(b, "title", "Mine", w.seen(b, "title"), renamed(w));
  await settle();
  const first = w.data.undo(),
    second = w.data.undo();
  await settle();
  lose!();
  expect(await first).toBe(false);
  expect(await second).toBe(true);
  expect(task(a)).toMatchObject({ status: "todo", priority: 2 });
  expect(await w.data.undo()).toBe(true);
  expect(task(a).priority).toBe(0);
  expect(w.said()).not.toContain("Can't undo: changed since");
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
