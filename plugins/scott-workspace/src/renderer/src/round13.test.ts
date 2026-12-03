// BBP-250 round 13 (Block Undo): Undo runs only while this page has no write out. A press meanwhile changes nothing
// and says "Saving… press Undo again when it's done". A toast's Undo undoes only its own action, while that's still the
// latest and no write is out. A save that failed is dropped by the Undo that reaches it, and a retry never adds it
// back. A save that changed nothing is never a step. The reviewer's data-loss sequences (round 12's two, round 13's
// three) and findings 4–7, in real tabs (testing/windows.ts).
import { setImmediate as tick } from "node:timers/promises";
import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { Client } from "./data";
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

type Tab = Awaited<ReturnType<typeof window>>;
const renamed = (w: Tab) => ({
  sent: (p: Parameters<typeof w.data.undoable>[0]) => w.data.undoable(p, "Renamed"),
});
const clientOf = (w: Tab): Client => (w as unknown as { client(): Client }).client();
const task = (id: string) =>
  server()
    .snapshot()
    .tasks.find((t) => t._id === id);
const BUSY = "Saving… press Undo again when it's done";
const NOT_CONFIRMED = "Can't undo: that save wasn't confirmed";
const transport = (message = "Failed to fetch") =>
  Object.assign(new Error(message), { code: "transport_error" });
/** The Undo a tab's last toast offers, if any. */
const toastUndo = (w: Tab) => {
  const offer = w.toasts.at(-1)?.[1];
  return typeof offer === "function" ? (offer as () => unknown) : undefined;
};

it("round 13, contract: a press while a save is out does nothing and says so; once it's answered, Undo runs", async () => {
  const id = resetServer().run({ kind: "createTask", task: make("Base") }).taskId!;
  const w = await window("A");
  await w.data.act({ kind: "setPriority", ids: [id], priority: 2 });
  w.mode = "holdReply";
  w.saver.save(id, "title", "Mine", w.seen(id, "title"), renamed(w));
  await settle();
  expect(await w.data.undo()).toBe(false);
  expect(w.said()).toContain(BUSY);
  expect(task(id)).toMatchObject({ title: "Mine", priority: 2 });
  const note = w.said().lastIndexOf(BUSY) + 1;
  expect(w.notesClosed).not.toContain(note);
  w.mode = "online";
  await w.release();
  await pause();
  // The note goes once every write is answered.
  expect(w.notesClosed).toContain(note);
  expect(await w.data.undo()).toBe(true);
  expect(task(id)).toMatchObject({ title: "Base", priority: 2 });
  expect(await w.data.undo()).toBe(true);
  expect(task(id)?.priority).toBe(0);
});

it("round 13, contract: a press while an earlier undo is out does nothing", async () => {
  const id = resetServer().run({ kind: "createTask", task: make("Base") }).taskId!;
  const w = await window("A");
  await w.data.act({ kind: "setPriority", ids: [id], priority: 2 });
  await w.data.act({ kind: "setStatus", ids: [id], status: "done" });
  w.mode = "holdReply";
  const first = w.data.undo();
  await settle();
  expect(await w.data.undo()).toBe(false);
  w.mode = "online";
  await w.release();
  expect(await first).toBe(true);
  expect(task(id)).toMatchObject({ status: "todo", priority: 2 });
});

for (const delayed of [true, false])
  it(`round 13, data loss (round 12, 1): saving my title again over a peer's, then Undo, never deletes the task made between (reply ${delayed ? "held" : "prompt"})`, async () => {
    const ws = resetServer();
    const id = ws.run({ kind: "createTask", task: make("Base") }).taskId!;
    const a = await window("A"),
      b = await window("B");
    a.saver.save(id, "title", "Mine", a.seen(id, "title"), renamed(a));
    await pause();
    await b.sync();
    b.saver.save(id, "title", "Peer", b.seen(id, "title"));
    await pause();
    await a.sync();
    const other = (await a.data.act({
      kind: "createTask",
      task: make("Meeting notes", "Only copy of the discussion"),
    }))!.taskId!;
    if (delayed) a.mode = "holdReply";
    a.saver.save(id, "title", "Mine", a.seen(id, "title"), renamed(a));
    await settle();
    if (delayed) {
      expect(await a.data.undo()).toBe(false);
      a.mode = "online";
      await a.release();
      await pause();
    }
    expect(await a.data.undo()).toBe(true);
    expect(task(id)?.title).toBe("Peer");
    expect(task(other)?.notes).toBe("Only copy of the discussion");
  });

for (const landed of [false, true])
  it(`round 13, data loss (round 12, 2): Undo of a rename that failed (${landed ? "landed" : "not landed"}) drops it and keeps the task made before it`, async () => {
    const ws = resetServer();
    const id = ws.run({ kind: "createTask", task: make("Before") }).taskId!;
    const a = await window("A");
    const c = clientOf(a);
    let reject!: () => void;
    a.data.connect({
      ...c,
      run: async (op, wid) => {
        if (op.kind !== "updateTask") return c.run(op, wid);
        if (landed) await c.run(op, wid);
        return new Promise((_, r) => (reject = () => r(transport())));
      },
    });
    await settle();
    const other = (await a.data.act({
      kind: "createTask",
      task: make("Action items", "Only copy"),
    }))!.taskId!;
    a.saver.save(id, "title", "Typed rename", a.seen(id, "title"), renamed(a));
    await settle();
    // While it's out, a press does nothing.
    expect(await a.data.undo()).toBe(false);
    reject();
    await settle();
    expect(await a.data.undo()).toBe(false);
    expect(a.said()).toContain(NOT_CONFIRMED);
    expect(a.saver.draftOf(id, "title")?.notes).toBe("Typed rename");
    expect(task(other)?.notes).toBe("Only copy");
  });

for (const early of [true, false])
  it(`round 13, data loss 1: a second rename submitted behind a held first, then Undo, keeps the task made between (pressed ${early ? "while held" : "after"})`, async () => {
    const ws = resetServer();
    const id = ws.run({ kind: "createTask", task: make("Base") }).taskId!;
    const w = await window("A");
    w.mode = "holdReply";
    w.saver.save(id, "title", "First", w.seen(id, "title"), renamed(w));
    await settle();
    w.mode = "online";
    const other = (await w.data.act({
      kind: "createTask",
      task: make("Meeting", "Only copy of the discussion"),
    }))!.taskId!;
    w.saver.save(id, "title", "Second", w.saver.shownOf(id, "title", "rename"), renamed(w));
    await settle();
    if (early) {
      expect(await w.data.undo()).toBe(false);
      expect(w.said()).toContain(BUSY);
    }
    await w.release();
    await pause();
    expect(await w.data.undo()).toBe(true);
    expect(task(id)?.title).toBe("First");
    expect(task(other)?.notes).toBe("Only copy of the discussion");
  });

it("round 13, data loss 2: a late Renamed toast offers no Undo once another action is on top", async () => {
  const ws = resetServer();
  const id = ws.run({ kind: "createTask", task: make("Old") }).taskId!;
  const w = await window("A");
  w.mode = "holdReply";
  w.actions.renameTitle(id, "New", w.seen(id, "title"));
  await settle();
  w.mode = "online";
  const b = (await w.data.act({ kind: "createTask", task: make("Other", "Only copy") }))!.taskId!;
  await w.release();
  await pause();
  expect(String(w.toasts.at(-1)?.[0])).toBe("Renamed");
  expect(w.toasts.at(-1)?.[1]).toBeFalsy();
  expect(task(b)?.notes).toBe("Only copy");
});

it("round 13, data loss 2: a toast's Undo undoes only its own action, and only while it's the latest", async () => {
  const ws = resetServer();
  const id = ws.run({ kind: "createTask", task: make("Old") }).taskId!;
  const w = await window("A");
  await w.data.act({ kind: "setPriority", ids: [id], priority: 2 }, "Priority set");
  const own = toastUndo(w)!;
  const b = (await w.data.act({ kind: "createTask", task: make("Other", "Only copy") }, "Created"))!
    .taskId!;
  await own();
  expect(task(b)?.notes).toBe("Only copy");
  expect(task(id)?.priority).toBe(2);
  // Its own toast, still the latest, undoes it.
  await toastUndo(w)!();
  expect(task(b)).toBeUndefined();
});

for (const coded of [true, false])
  it(`round 13, data loss 3: a rename Undo dropped as unconfirmed, then retried (${coded ? "transport_error" : "no code"}), never comes back; Undo keeps the task made since`, async () => {
    const ws = resetServer();
    const id = ws.run({ kind: "createTask", task: make("Base") }).taskId!;
    const other = ws.run({ kind: "createTask", task: make("Other") }).taskId!;
    const w = await window("A");
    const c = clientOf(w);
    let readDown = false,
      hold = false,
      succeed = false;
    const releases: (() => void)[] = [];
    w.data.connect({
      ...c,
      changes: (rev) => (readDown ? Promise.reject(new Error("offline read")) : c.changes(rev)),
      run: async (op, wid) => {
        if (op.kind === "updateTask") {
          if (!succeed) throw coded ? transport("no reply") : new Error("no reply");
          return c.run(op, wid);
        }
        const r = await c.run(op, wid);
        if (hold && op.kind === "setPriority")
          await new Promise<void>((done) => releases.push(done));
        return r;
      },
    });
    await settle();
    readDown = true;
    w.saver.save(id, "title", "Mine", w.seen(id, "title"), renamed(w));
    await settle();
    expect(await w.data.undo()).toBe(false);
    expect(w.said()).toContain(NOT_CONFIRMED);
    const created = (await w.data.act({ kind: "createTask", task: make("Meeting", "only copy") }))!
      .taskId!;
    hold = true;
    const pr = w.data.act({ kind: "setPriority", ids: [other], priority: 3 });
    await settle();
    expect(await w.data.undo()).toBe(false);
    w.saver.retryField(id, "title");
    await settle();
    expect(w.saver.draftOf(id, "title")?.failed).toBeTruthy();
    succeed = true;
    w.saver.retryField(id, "title");
    await settle();
    expect(w.saver.draftOf(id, "title")).toBeUndefined();
    expect(task(id)?.title).toBe("Mine");
    hold = false;
    for (const done of releases) done();
    await pr;
    await settle();
    expect(await w.data.undo()).toBe(true);
    expect(task(other)?.priority).toBe(0);
    expect(task(created)?.notes).toBe("only copy");
    // The retried rename isn't history: the next Undo is the creation, not the rename.
    expect(await w.data.undo()).toBe(true);
    expect(task(created)).toBeUndefined();
    expect(task(id)?.title).toBe("Mine");
  });

it("round 13, finding 4 gone: a same-title save that runs after a newer priority change leaves the priority undoable", async () => {
  // The reviewer's arrival repro: the server runs the resave after the priority, the page sent it before.
  const id = resetServer().run({ kind: "createTask", task: make("Base") }).taskId!;
  const w = await window("A");
  const c = clientOf(w);
  let allow!: () => void;
  let renames = 0;
  w.data.connect({
    ...c,
    run: async (op, wid) => {
      if (op.kind === "updateTask" && ++renames === 2) await new Promise<void>((r) => (allow = r));
      return c.run(op, wid);
    },
  });
  await settle();
  w.mode = "holdReply";
  w.saver.save(id, "title", "Mine", w.seen(id, "title"), renamed(w));
  await settle();
  w.saver.save(id, "title", "Mine", w.saver.shownOf(id, "title", "rename"), renamed(w));
  w.mode = "online";
  await w.release();
  await w.sync();
  await pause();
  expect(renames).toBe(2);
  await w.data.act({ kind: "setPriority", ids: [id], priority: 3 });
  await w.sync();
  allow();
  await settle();
  await w.sync();
  expect(task(id)?.priority).toBe(3);
  expect(await w.data.undo()).toBe(true);
  expect(task(id)?.priority).toBe(0);
  expect(await w.data.undo()).toBe(true);
  expect(task(id)?.title).toBe("Base");
});

it("round 13, finding 4 gone: a same-title save answered while a status undo is out leaves the priority undoable", async () => {
  const id = resetServer().run({ kind: "createTask", task: make("Base") }).taskId!;
  const w = await window("A");
  await w.data.act({ kind: "setPriority", ids: [id], priority: 3 });
  await w.data.act({ kind: "setStatus", ids: [id], status: "done" });
  w.mode = "holdReply";
  const first = w.data.undo();
  await settle();
  w.mode = "online";
  w.saver.save(id, "title", "Base", w.seen(id, "title"), renamed(w));
  await settle();
  await w.release();
  expect(await first).toBe(true);
  await settle();
  await w.sync();
  // Round 14: the save was asked about before it was sent (it was typed over the undo's unconfirmed version), so it's
  // a barrier the next press reports and removes; the press after undoes the priority.
  expect(await w.data.undo()).toBe(false);
  expect(w.said().at(-1)).toBe("Can't undo: that save wasn't confirmed");
  expect(await w.data.undo()).toBe(true);
  expect(task(id)?.priority).toBe(0);
});

for (const full of [false, true])
  it(`round 13: a title saved as it already was takes no step (${full ? "80 steps of history" : "one step"})`, async () => {
    const id = resetServer().run({ kind: "createTask", task: make("Base") }).taskId!;
    const w = await window("A");
    for (let i = 0; i < (full ? 80 : 1); i++)
      await w.data.act({ kind: "setPriority", ids: [id], priority: i % 2 === 0 ? 2 : 1 });
    w.mode = "holdReply";
    w.saver.save(id, "title", "Base", w.seen(id, "title"), renamed(w));
    await settle();
    w.mode = "online";
    await w.release();
    await w.sync();
    await pause();
    let count = 0;
    while (await w.data.undo()) count++;
    expect(count).toBe(full ? 80 : 1);
    expect(task(id)?.priority).toBe(0);
  });

it("round 13: 41 renames, each saved again, are 41 undos back to the first title", async () => {
  const id = resetServer().run({ kind: "createTask", task: make("Base") }).taskId!;
  const w = await window("A");
  for (let i = 1; i <= 41; i++) {
    w.mode = "holdReply";
    w.saver.save(id, "title", `T${i}`, w.seen(id, "title"), renamed(w));
    await settle();
    w.saver.save(id, "title", `T${i}`, w.saver.shownOf(id, "title", "rename"), renamed(w));
    w.mode = "online";
    await w.release();
    await w.sync();
    await pause();
  }
  let count = 0;
  while (await w.data.undo()) count++;
  expect(count).toBe(41);
  expect(task(id)?.title).toBe("Base");
});

/** Live before-images from `refs` after three collections. */
async function alive(refs: WeakRef<object>[]): Promise<number> {
  setFlagsFromString("--expose_gc");
  const gc = runInNewContext("gc") as () => void;
  for (let i = 0; i < 3; i++) {
    await tick();
    gc();
  }
  return refs.filter((r) => r.deref()).length;
}

it("round 13, finding 5 gone: a failed rename keeps no task contents from later bulk undos", async () => {
  const ws = resetServer();
  const ids = Array.from(
    { length: 20 },
    (_, i) => ws.run({ kind: "createTask", task: make(`T${i}`, "n".repeat(8192)) }).taskId!,
  );
  const w = await window("A");
  const c = clientOf(w);
  const refs: WeakRef<object>[] = [];
  w.data.connect({
    ...c,
    run: async (op, wid) => {
      if (op.kind === "updateTask") throw new Error("unreachable");
      return c.run(op, wid);
    },
    batch: async (ops, wid) => {
      const r = await c.batch(ops, wid);
      for (const e of r.undo) refs.push(new WeakRef(e.before as object));
      return r;
    },
  });
  await settle();
  w.saver.save(ids[0]!, "title", "New", w.seen(ids[0]!, "title"), renamed(w));
  await settle();
  for (let i = 0; i < 10; i++) {
    await w.data.actBatch(ids.map((id) => ({ kind: "setStatus", ids: [id], status: "done" })));
    await settle();
    expect(await w.data.undo()).toBe(true);
    await settle();
  }
  expect(refs.length).toBe(200);
  expect(await alive(refs)).toBe(0);
}, 30_000);

it("round 13, finding 6 gone: a held batch keeps nothing of same-title saves on another task", async () => {
  const ws = resetServer();
  const a = ws.run({ kind: "createTask", task: make("A") }).taskId!;
  const b = ws.run({ kind: "createTask", task: make("B") }).taskId!;
  const doc = ws.run({ kind: "createTask", task: make("Row", "z".repeat(8192)) }).taskId!;
  const w = await window("A");
  const c = clientOf(w);
  const refs: WeakRef<object>[] = [];
  let release!: () => void;
  w.data.connect({
    ...c,
    batch: async (ops, wid) => {
      const r = await c.batch(ops, wid);
      await new Promise<void>((done) => (release = done));
      return r;
    },
    run: async (op, wid) => {
      const r = await c.run(op, wid);
      if (op.kind === "updateTask") refs.push(new WeakRef(r.undo[0]!.before as object));
      return r;
    },
  });
  await settle();
  const held = w.data.actBatch([
    { kind: "setPriority", ids: [a], priority: 2 },
    { kind: "setPriority", ids: [b], priority: 2 },
  ]);
  await settle();
  for (let i = 0; i < 145; i++) {
    w.saver.save(doc, "title", "Row", w.seen(doc, "title"), renamed(w));
    await settle();
  }
  expect(refs.length).toBe(145);
  expect(await alive(refs)).toBe(0);
  release();
  await held;
}, 30_000);

it("round 13, finding 7 gone: 251 failed attempts reported by Undo, then a successful retry, leave nothing behind", async () => {
  const id = resetServer().run({ kind: "createTask", task: make("Base") }).taskId!;
  const w = await window("A");
  const c = clientOf(w);
  let up = false;
  w.data.connect({
    ...c,
    run: (op, wid) =>
      op.kind === "updateTask" && !up ? Promise.reject(transport()) : c.run(op, wid),
  });
  await settle();
  w.saver.save(id, "title", "Mine", w.seen(id, "title"), renamed(w));
  await settle();
  for (let i = 0; i < 251; i++) {
    w.saver.retryField(id, "title");
    await settle();
    await w.data.undo();
  }
  up = true;
  w.saver.retryField(id, "title");
  await settle();
  await pause();
  expect(w.saver.draftOf(id, "title")).toBeUndefined();
  expect(w.data.retained()).toEqual({ pending: 0, creating: 0 });
  expect(await w.data.undo()).toBe(false);
  expect(task(id)?.title).toBe("Mine");
});
