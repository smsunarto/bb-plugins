// BBP-250 round 12's repros that still apply, as round 13 left them (its data-loss cases are in round13.test.ts): Undo
// runs only with no write out, so a press during a save does nothing. A save that changed nothing is never a step; it
// moves the steps on its tasks that expected the version it found.
import { afterEach, beforeEach, expect, it, vi } from "vitest";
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
const task = (id: string) =>
  server()
    .snapshot()
    .tasks.find((t) => t._id === id);

for (const early of [true, false])
  it(`round 12, finding 1: a real rename back to my earlier title undoes to the peer's, pressed ${early ? "during (nothing) and after" : "after"} its answer`, async () => {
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
    if (early) expect(await w.data.undo()).toBe(false);
    w.mode = "online";
    await w.release();
    await pause();
    expect(await w.data.undo()).toBe(true);
    expect(task(id)?.title).toBe("Peer");
    expect(task(b)?.priority).toBe(3);
  });

for (const early of [true, false])
  it(`round 12, finding 1: a Keep mine that changed nothing doesn't block the step below it, pressed ${early ? "during (nothing) and after" : "after"} its answer`, async () => {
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
    if (early) expect(await w.data.undo()).toBe(false);
    w.mode = "online";
    await w.release();
    await w.sync();
    expect(await w.data.undo()).toBe(true);
    expect(task(other)?.priority).toBe(0);
  });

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
