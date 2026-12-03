// BBP-250 round 14: every save the person submits (Enter, a click, Keep mine) is on the undo history from that moment,
// and out until it finishes, the read Keep mine starts with included. A confirmed write makes it a step; any other
// outcome but an explicit refusal leaves it on top as a barrier: the next press says so, removes only it, and stops.
// The reviewer's round-14 repros, in real tabs (testing/windows.ts).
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
const NOT_CONFIRMED = "Can't undo: that save wasn't confirmed";
const LANDED = "That change can't be undone";
const coded = (code: string, message = "Response incomplete") =>
  Object.assign(new Error(message), { code });

for (const code of ["invalid_response", "transport_error"])
  it(`round 14, finding 1: a rename whose answer is unreadable (${code}) is a barrier; the task made before it stays`, async () => {
    const ws = resetServer();
    const id = ws.run({ kind: "createTask", task: make("A") }).taskId!;
    const w = await window("A");
    const c = clientOf(w);
    let release!: () => void;
    w.data.connect({
      ...c,
      run: async (op, wid) => {
        const r = await c.run(op, wid);
        if (op.kind === "updateTask")
          await new Promise((_, reject) => (release = () => reject(coded(code))));
        return r;
      },
    });
    await settle();
    const other = (await w.data.act({ kind: "createTask", task: make("B", "Only copy") }))!.taskId!;
    w.actions.renameTitle(id, "New A", w.seen(id, "title"));
    await settle();
    release();
    await settle();
    expect(w.saver.draftOf(id, "title")?.notes).toBe("New A");
    expect(await w.data.undo()).toBe(false);
    expect(w.said()).toContain(NOT_CONFIRMED);
    expect(task(other)?.notes).toBe("Only copy");
    expect(task(id)?.title).toBe("New A");
    // The press after that may undo the older step: B's creation, explicitly.
    expect(await w.data.undo()).toBe(true);
    expect(task(other)).toBeUndefined();
  });

for (const landed of [true, false])
  it(`round 14, finding 2: a second rename submitted behind one that loses its reply is a barrier of its own (first landed ${landed})`, async () => {
    const ws = resetServer();
    const id = ws.run({ kind: "createTask", task: make("Base") }).taskId!;
    const w = await window("A");
    const c = clientOf(w);
    let lose!: (e: Error) => void;
    let count = 0;
    w.data.connect({
      ...c,
      run: async (op, wid) => {
        if (op.kind !== "updateTask") return c.run(op, wid);
        if (++count > 1) throw coded("transport_error", "offline");
        if (landed) await c.run(op, wid);
        return new Promise((_, r) => (lose = r));
      },
    });
    await settle();
    w.saver.save(id, "title", "First", w.seen(id, "title"), renamed(w));
    await settle();
    const b = (await w.data.act({ kind: "createTask", task: make("Meeting", "Only copy") }))!
      .taskId!;
    w.saver.save(id, "title", "Second", w.saver.shownOf(id, "title", "rename"), renamed(w));
    await settle();
    // Both submissions are out: a press does nothing.
    expect(await w.data.undo()).toBe(false);
    lose(coded("transport_error", "Dropped response"));
    await settle();
    expect(w.saver.draftOf(id, "title")).toMatchObject({
      notes: "Second",
      failed: expect.any(String),
    });
    expect(await w.data.undo()).toBe(false);
    expect(w.said().at(-1)).toBe(NOT_CONFIRMED);
    expect(task(b)?.notes).toBe("Only copy");
  });

for (const early of [true, false])
  it(`round 14, finding 3: Keep mine is out from the click, its read included (pressed ${early ? "during the read" : "after it"})`, async () => {
    const ws = resetServer();
    const id = ws.run({ kind: "createTask", task: make("Base") }).taskId!;
    const a = await window("A"),
      b = await window("B");
    const shown = a.seen(id, "title");
    const c = clientOf(a);
    let gate = false;
    let allow!: () => void;
    a.data.connect({
      ...c,
      changes: async (since) => {
        const r = await c.changes(since);
        if (gate) {
          gate = false;
          await new Promise<void>((done) => (allow = done));
        }
        return r;
      },
    });
    await settle();
    b.actions.renameTitle(id, "Peer", b.seen(id, "title"));
    await pause();
    await a.sync();
    a.actions.renameTitle(id, "Mine", shown);
    await pause();
    expect(a.saver.draftOf(id, "title")?.conflict).toBe(true);
    const other = (await a.data.act({ kind: "createTask", task: make("Other", "Only copy") }))!
      .taskId!;
    await a.sync();
    gate = true;
    const keep = a.saver.keepMine(id, "title");
    await settle();
    if (early) expect(await a.data.undo()).toBe(false);
    allow();
    await keep;
    await pause();
    expect(task(id)?.title).toBe("Mine");
    expect(task(other)?.notes).toBe("Only copy");
    // After the save, Undo undoes Keep mine: the peer's title comes back.
    expect(await a.data.undo()).toBe(true);
    expect(task(id)?.title).toBe("Peer");
    expect(task(other)?.notes).toBe("Only copy");
  });

it("round 14, finding 4: a press while a write is out leaves the latest action's toast Undo in place", async () => {
  const id = resetServer().run({ kind: "createTask", task: make("A") }).taskId!;
  const w = await window("A");
  w.mode = "holdReply";
  const p = w.data.act({ kind: "setPriority", ids: [id], priority: 3 }, "Priority changed");
  await settle();
  const before = w.invalidated;
  expect(await w.data.undo()).toBe(false);
  expect(w.invalidated).toBe(before);
  w.mode = "online";
  await w.release();
  await p;
  await settle();
  const own = w.toasts.find((x) => x[0] === "Priority changed")?.[1] as () => unknown;
  await own();
  expect(task(id)?.priority).toBe(0);
});

it("round 14, finding 5: Undo after a failed rename that Retry then saved says the change can't be undone", async () => {
  const id = resetServer().run({ kind: "createTask", task: make("Base") }).taskId!;
  const w = await window("A");
  w.mode = "offline";
  w.saver.save(id, "title", "Mine", w.seen(id, "title"), renamed(w));
  await settle();
  expect(w.saver.draftOf(id, "title")?.failed).toBeTruthy();
  w.mode = "online";
  w.saver.retryField(id, "title");
  await settle();
  expect(w.saver.draftOf(id, "title")).toBeUndefined();
  expect(task(id)?.title).toBe("Mine");
  expect(await w.data.undo()).toBe(false);
  expect(w.said().at(-1)).toBe(LANDED);
  expect(task(id)?.title).toBe("Mine");
});

it("round 14, finding 6: a write with no saves that changed nothing reads no history", async () => {
  const ws = resetServer();
  const ids = Array.from(
    { length: 41 },
    (_, i) => ws.run({ kind: "createTask", task: make(`T${i}`) }).taskId!,
  );
  const w = await window("A");
  const rows = ids.slice(0, 40);
  for (let i = 0; i < 20; i++)
    await w.data.act({ kind: "setStatus", ids: rows, status: i % 2 ? "todo" : "done" });
  await settle();
  const get = vi.spyOn(Map.prototype, "get");
  let lookups = 0;
  try {
    await w.data.act({ kind: "setPriority", ids: [ids[40]!], priority: 2 });
    await settle();
    lookups = get.mock.calls.filter(
      ([k]) => typeof k === "string" && k.startsWith("tasks:") && k.includes("@"),
    ).length;
  } finally {
    get.mockRestore();
  }
  expect(lookups).toBe(0);
});

// A submission waiting for a send that can't come ends as a barrier, so Undo never stays "Saving…".
const BUSY = "Saving… press Undo again when it's done";

it("round 14: a rename submitted behind a held one, then the task deleted here, doesn't hold Undo", async () => {
  const id = resetServer().run({ kind: "createTask", task: make("Base") }).taskId!;
  const w = await window("A");
  w.mode = "holdReply";
  w.saver.save(id, "title", "First", w.seen(id, "title"), renamed(w));
  await settle();
  w.saver.save(id, "title", "Second", w.saver.shownOf(id, "title", "rename"), renamed(w));
  w.mode = "online";
  await w.data.act({ kind: "deleteTask", id });
  await w.release();
  await pause();
  expect(task(id)).toBeUndefined();
  expect(await w.data.undo()).toBe(true);
  expect(w.said()).not.toContain(BUSY);
  expect(task(id)?.title).toBe("First");
});

it("round 14: a rename of a task whose create fails doesn't hold Undo", async () => {
  resetServer();
  const w = await window("A");
  const c = clientOf(w);
  let fail!: () => void;
  w.data.connect({
    ...c,
    run: async (op, wid) => {
      if (op.kind === "createTask")
        return new Promise((_, reject) => (fail = () => reject(coded("conflict", "refused"))));
      return c.run(op, wid);
    },
  });
  await settle();
  const made = w.data.act({ kind: "createTask", task: make("New") });
  await settle();
  const id = w.data.getModel().tasks.find((t) => t.title === "New")!._id;
  w.saver.save(id, "title", "Renamed", w.seen(id, "title"), renamed(w));
  await settle();
  expect(await w.data.undo()).toBe(false);
  expect(w.said().at(-1)).toBe(BUSY);
  fail();
  await made;
  await pause();
  expect(await w.data.undo()).toBe(false);
  expect(w.said().at(-1)).toBe(NOT_CONFIRMED);
  expect(await w.data.undo()).toBe(false);
  expect(w.said().at(-1)).not.toBe(BUSY);
});

it("round 14: a rename submitted behind a held one, then the task deleted in another tab, doesn't hold Undo", async () => {
  const id = resetServer().run({ kind: "createTask", task: make("Base") }).taskId!;
  const w = await window("A"),
    peer = await window("B");
  await w.data.act({ kind: "setPriority", ids: [id], priority: 2 });
  w.mode = "holdReply";
  w.saver.save(id, "title", "First", w.seen(id, "title"), renamed(w));
  await settle();
  w.saver.save(id, "title", "Second", w.saver.shownOf(id, "title", "rename"), renamed(w));
  await peer.sync();
  await peer.data.act({ kind: "deleteTask", id });
  w.mode = "online";
  await w.release();
  await w.sync();
  await pause();
  expect(await w.data.undo()).toBe(false);
  expect(w.said().at(-1)).toBe(NOT_CONFIRMED);
  expect(await w.data.undo()).toBe(false);
  expect(w.said()).not.toContain(BUSY);
});
