// BBP-250 round 12: the reviewer's repros, in real tabs (testing/windows.ts). A press chooses its step only once every
// write this page sent has its answer, so the answers have shown which saves changed nothing: it then undoes the newest
// step made before it was pressed. A save that changed nothing is never a step; it moves the steps on its tasks that
// expected the version it found. A press that reaches a save that wasn't confirmed says so and stops there.
import { setImmediate as tick } from "node:timers/promises";
import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { Client } from "./data";
import { closeToast, getUI, holdToast, setUI, toast } from "./store";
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
const NOT_CONFIRMED = "Can't undo: that save wasn't confirmed";

for (const delayed of [true, false])
  it(`round 12, data loss 1: Undo after saving my title again over a peer's undoes that save, not another task's creation (reply ${delayed ? "held" : "prompt"})`, async () => {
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
    const undone = a.data.undo();
    await settle();
    a.mode = "online";
    await a.release();
    expect(await undone).toBe(true);
    expect(task(id)?.title).toBe("Peer");
    expect(task(other)?.notes).toBe("Only copy of the discussion");
  });

for (const landed of [false, true])
  it(`round 12, data loss 2: Undo of a rename that failed with transport_error (${landed ? "landed" : "not landed"}) stops there and keeps the task made before it`, async () => {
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
        return new Promise(
          (_, r) =>
            (reject = () =>
              r(Object.assign(new Error("Failed to fetch"), { code: "transport_error" }))),
        );
      },
    });
    await settle();
    const other = (await a.data.act({
      kind: "createTask",
      task: make("Action items", "Only copy"),
    }))!.taskId!;
    a.saver.save(id, "title", "Typed rename", a.seen(id, "title"), renamed(a));
    await settle();
    const undone = a.data.undo();
    await settle();
    reject();
    await settle();
    expect(await undone).toBe(false);
    expect(a.said()).toContain(NOT_CONFIRMED);
    expect(a.saver.draftOf(id, "title")?.notes).toBe("Typed rename");
    expect(task(other)?.notes).toBe("Only copy");
  });

it("round 12, data loss 2: Undo of a failed rename keeps another task's confirmed title", async () => {
  const ws = resetServer();
  const a = ws.run({ kind: "createTask", task: make("A") }).taskId!;
  const b = ws.run({ kind: "createTask", task: make("B") }).taskId!;
  const w = await window("W");
  w.saver.save(a, "title", "Confirmed text that exists only here", w.seen(a, "title"), renamed(w));
  await pause();
  await w.sync();
  let deliver!: () => void;
  const c = clientOf(w);
  w.data.connect({
    ...c,
    run: (op, wid) =>
      op.kind === "updateTask" && op.id === b
        ? new Promise(
            (_, reject) =>
              (deliver = () =>
                reject(Object.assign(new Error("Lost"), { code: "transport_error" }))),
          )
        : c.run(op, wid),
  });
  await settle();
  w.saver.save(b, "title", "Unconfirmed", w.seen(b, "title"), renamed(w));
  await settle();
  const undone = w.data.undo();
  await settle();
  deliver();
  expect(await undone).toBe(false);
  expect(w.saver.draftOf(b, "title")?.notes).toBe("Unconfirmed");
  expect(task(a)?.title).toBe("Confirmed text that exists only here");
  // The next press undoes the confirmed rename, explicitly.
  expect(await w.data.undo()).toBe(true);
  expect(task(a)?.title).toBe("A");
});

for (const early of [true, false])
  it(`round 12, finding 1: a real rename back to my earlier title undoes to the peer's, pressed ${early ? "before" : "after"} its answer`, async () => {
    const ws = resetServer();
    const id = ws.run({ kind: "createTask", task: make("Base") }).taskId!;
    const b = ws.run({ kind: "createTask", task: make("other") }).taskId!;
    const w = await window("A"),
      peer = await window("B");
    w.saver.save(id, "title", "Mine", w.seen(id, "title"), renamed(w));
    await settle();
    await peer.sync();
    peer.saver.save(id, "title", "Peer", peer.seen(id, "title"));
    await settle();
    await w.sync();
    await w.data.act({ kind: "setPriority", ids: [b], priority: 3 });
    w.mode = "holdReply";
    w.saver.save(id, "title", "Mine", w.seen(id, "title"), renamed(w));
    await settle();
    expect(task(id)?.title).toBe("Mine");
    const u = early ? w.data.undo() : undefined;
    w.mode = "online";
    await w.release();
    await pause();
    expect(await (u ?? w.data.undo())).toBe(true);
    expect(task(id)?.title).toBe("Peer");
    expect(task(b)?.priority).toBe(3);
  });

for (const early of [true, false])
  it(`round 12, finding 1: a Keep mine that changed nothing doesn't block the step below it, pressed ${early ? "before" : "after"} its answer`, async () => {
    const ws = resetServer();
    const id = ws.run({ kind: "createTask", task: make("Base") }).taskId!;
    const other = ws.run({ kind: "createTask", task: make("other") }).taskId!;
    const w = await window("A"),
      peer = await window("B");
    await w.data.act({ kind: "setPriority", ids: [other], priority: 3 });
    w.mode = "holdRequest";
    w.saver.save(id, "title", "Mine", w.seen(id, "title"), renamed(w));
    await settle();
    peer.saver.save(id, "title", "Mine", peer.seen(id, "title"));
    await settle();
    w.mode = "online";
    await w.release();
    await w.sync();
    await pause();
    expect(w.saver.draftOf(id, "title")?.conflict).toBe(true);
    w.mode = "holdReply";
    await w.saver.keepMine(id, "title");
    await settle();
    const u = early ? w.data.undo() : undefined;
    w.mode = "online";
    await w.release();
    await w.sync();
    expect(await (u ?? w.data.undo())).toBe(true);
    expect(task(other)?.priority).toBe(0);
  });

for (const same of [true, false])
  it(`round 12, finding 3: a rename confirmed by Retry under its write id is undoable after the priority undo (${same ? "same" : "another"} row)`, async () => {
    const ws = resetServer();
    const id = ws.run({ kind: "createTask", task: make("Base") }).taskId!;
    const other = ws.run({ kind: "createTask", task: make("other") }).taskId!;
    const w = await window("A");
    const c = clientOf(w);
    let lose!: (e: Error) => void;
    let blocked = false,
      n = 0;
    w.data.connect({
      ...c,
      changes: (v) => (blocked ? Promise.reject(new Error("offline reads")) : c.changes(v)),
      run: async (op, wid) => {
        const r = await c.run(op, wid);
        if (op.kind === "updateTask" && ++n === 1) await new Promise((_, rej) => (lose = rej));
        return r;
      },
    });
    await settle();
    w.saver.save(id, "title", "Mine", w.seen(id, "title"), renamed(w));
    await settle();
    await w.data.act({ kind: "setPriority", ids: [same ? id : other], priority: 3 });
    await w.sync();
    blocked = true;
    lose(new Error("Dropped response"));
    await settle();
    expect(w.saver.draftOf(id, "title")?.failed).toBeTruthy();
    const u = w.data.undo();
    await settle();
    w.saver.retryField(id, "title");
    await settle();
    expect(await u).toBe(true);
    blocked = false;
    await w.sync();
    await pause();
    expect(w.saver.draftOf(id, "title")).toBeUndefined();
    expect(await w.data.undo()).toBe(true);
    expect(task(id)?.title).toBe("Base");
  });

for (const full of [false, true])
  it(`round 12: a title saved as it already was, with no rename before it, takes no step (${full ? "80 steps of history" : "pressed while it's out"})`, async () => {
    const id = resetServer().run({ kind: "createTask", task: make("Base") }).taskId!;
    const w = await window("A");
    for (let i = 0; i < (full ? 80 : 1); i++)
      await w.data.act({ kind: "setPriority", ids: [id], priority: i % 2 === 0 ? 2 : 1 });
    w.mode = "holdReply";
    w.saver.save(id, "title", "Base", w.seen(id, "title"), renamed(w));
    await settle();
    const u = full ? undefined : w.data.undo();
    await settle();
    w.mode = "online";
    await w.release();
    await w.sync();
    await pause();
    if (!full) {
      expect(await u).toBe(true);
      expect(task(id)?.priority).toBe(0);
      return;
    }
    let count = 0;
    while (await w.data.undo()) count++;
    expect(count).toBe(80);
  });

it("round 12, finding 4: an unrelated write that's out keeps nothing past the 80-step history", async () => {
  const ws = resetServer();
  const held = ws.run({ kind: "createTask", task: make("Held") }).taskId!;
  const doc = ws.run({ kind: "createTask", task: make("Row", "z".repeat(8192)) }).taskId!;
  const w = await window("A");
  const c = clientOf(w);
  const refs: WeakRef<object>[] = [];
  let release!: () => void;
  w.data.connect({
    ...c,
    run: async (op, wid) => {
      const r = await c.run(op, wid);
      if (op.kind === "setPriority") await new Promise<void>((done) => (release = done));
      if (op.kind === "updateTask") refs.push(new WeakRef(r.undo[0]!.before as object));
      return r;
    },
  });
  await settle();
  const first = w.data.act({ kind: "setPriority", ids: [held], priority: 2 });
  await settle();
  for (let i = 0; i < 145; i++) {
    w.saver.save(doc, "title", `new ${i}`, w.seen(doc, "title"), renamed(w));
    await settle();
  }
  expect(refs.length).toBe(145);
  setFlagsFromString("--expose_gc");
  const gc = runInNewContext("gc") as () => void;
  for (let i = 0; i < 3; i++) {
    await tick();
    gc();
  }
  expect(refs.filter((r) => r.deref()).length).toBeLessThanOrEqual(80);
  release();
  await first;
}, 30_000);

it("round 12, finding 4: saves on 79 tasks while out subscribe to nothing of each other's", async () => {
  const ws = resetServer();
  const ids = Array.from(
    { length: 79 },
    (_, i) => ws.run({ kind: "createTask", task: make(`task${i}`) }).taskId!,
  );
  const w = await window("many");
  w.mode = "holdReply";
  const spy = vi.spyOn(Promise, "allSettled");
  try {
    for (const id of ids) w.saver.save(id, "title", "Renamed", w.seen(id, "title"), renamed(w));
    await settle();
    expect(spy).not.toHaveBeenCalled();
  } finally {
    spy.mockRestore();
  }
  expect(w.held.length).toBe(79);
  w.mode = "online";
  await w.release();
  await settle();
});

it("round 12, finding 5: 251 saves of the same title are one step", async () => {
  const id = resetServer().run({ kind: "createTask", task: make("Base") }).taskId!;
  const w = await window("fold");
  for (let n = 0; n < 251; n++) {
    w.saver.save(id, "title", "Mine", w.seen(id, "title"), renamed(w));
    await settle();
  }
  expect(await w.data.undo()).toBe(true);
  expect(task(id)?.title).toBe("Base");
  expect(await w.data.undo()).toBe(false);
});

it("round 12, finding 6: the waiting note stays while newer toasts arrive", () => {
  setUI({ toasts: [] });
  const held = holdToast("Waiting for save…");
  for (const msg of ["one", "two", "three", "four"]) toast(msg);
  toast("Waiting for save…");
  vi.advanceTimersByTime(120_000);
  expect(getUI().toasts.map((x) => x.msg)).toContain("Waiting for save…");
  closeToast(held);
  vi.advanceTimersByTime(1_000);
  expect(getUI().toasts.map((x) => x.msg)).not.toContain("Waiting for save…");
});

it("round 12, data loss 2: a press waiting on a save the server refuses ends there, keeping the task made before it", async () => {
  const ws = resetServer();
  const id = ws.run({ kind: "createTask", task: make("A") }).taskId!;
  const w = await window("A"),
    peer = await window("B");
  const other = (await w.data.act({ kind: "createTask", task: make("B", "Only copy") }))!.taskId!;
  w.mode = "holdRequest";
  w.saver.save(id, "title", "Mine", w.seen(id, "title"), renamed(w));
  await settle();
  peer.saver.save(id, "title", "Peer", peer.seen(id, "title"));
  await settle();
  const undone = w.data.undo();
  await settle();
  w.mode = "online";
  await w.release();
  expect(await undone).toBe(false);
  expect(task(other)?.notes).toBe("Only copy");
  expect(task(id)?.title).toBe("Peer");
  // A fresh press undoes the task's creation, explicitly.
  await w.sync();
  expect(await w.data.undo()).toBe(true);
  expect(task(other)).toBeUndefined();
});

it("round 12, data loss 2: a press waiting on an action that fails ends there, keeping the task made before it", async () => {
  const ws = resetServer();
  const id = ws.run({ kind: "createTask", task: make("A") }).taskId!;
  const w = await window("A");
  const c = clientOf(w);
  let fail!: () => void;
  w.data.connect({
    ...c,
    run: (op, wid) =>
      op.kind === "setPriority"
        ? new Promise(
            (_, reject) =>
              (fail = () =>
                reject(Object.assign(new Error("Failed to fetch"), { code: "transport_error" }))),
          )
        : c.run(op, wid),
  });
  await settle();
  const other = (await w.data.act({ kind: "createTask", task: make("B", "Only copy") }))!.taskId!;
  void w.data.act({ kind: "setPriority", ids: [id], priority: 2 });
  await settle();
  const undone = w.data.undo();
  await settle();
  fail();
  expect(await undone).toBe(false);
  expect(task(other)?.notes).toBe("Only copy");
  expect(await w.data.undo()).toBe(true);
  expect(task(other)).toBeUndefined();
});

it("round 12, finding 5: write ids a press reported are kept only while a replay can still answer them", async () => {
  const ws = resetServer();
  const a = ws.run({ kind: "createTask", task: make("A") }).taskId!;
  const b = ws.run({ kind: "createTask", task: make("B") }).taskId!;
  const w = await window("A");
  const c = clientOf(w);
  w.data.connect({
    ...c,
    run: (op, wid) =>
      op.kind === "updateTask"
        ? Promise.reject(Object.assign(new Error("Failed to fetch"), { code: "transport_error" }))
        : c.run(op, wid),
  });
  await settle();
  w.saver.save(a, "title", "First", w.seen(a, "title"), renamed(w));
  await settle();
  expect(await w.data.undo()).toBe(false);
  expect(w.data.retained().told).toBe(1);
  // Past the revisions the server keeps write ids for, no replay can answer the first.
  ws.docs.transaction(() => ws.docs.setCounter("revision", ws.docs.revision() + 50_001));
  await w.sync();
  w.saver.save(b, "title", "Second", w.seen(b, "title"), renamed(w));
  await settle();
  expect(await w.data.undo()).toBe(false);
  expect(w.data.retained().told).toBe(1);
});
