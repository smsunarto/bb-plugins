// BBP-250 round 10: Undo runs only on settled state. A press waits until every write this page sent has its answer
// (saves, same-text resaves, earlier undos), then undoes with the versions those answers left. The reviewer's round-10
// repros, as round 11 left them: a same-title resave folds into its rename, and a lost reply no longer holds Undo
// (its cases are in round11.test.ts).
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { Client } from "./data";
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

const row = () => server().snapshot().tasks[0]!;
type Tab = Awaited<ReturnType<typeof window>>;
const renamed = (w: Tab) => ({
  sent: (p: Parameters<typeof w.data.undoable>[0]) => w.data.undoable(p, "Renamed"),
});
const clientOf = (w: Tab): Client => (w as unknown as { client(): Client }).client();
/** Reads that can't reach the server, so the saver doesn't send a failed save again until a test says so. */
const readsDown = { on: false };
const reads = (c: Client) => ({
  snapshot: () => (readsDown.on ? Promise.reject(new Error("Server unreachable")) : c.snapshot()),
  changes: (since: number) =>
    readsDown.on ? Promise.reject(new Error("Server unreachable")) : c.changes(since),
});
beforeEach(() => void (readsDown.on = false));

it("round 10, finding 1: undoes the rename after a priority undo whose reply came late", async () => {
  // The reviewer's late-restore repro: the first rename reply and the priority undo's reply are both held.
  const id = resetServer().run({ kind: "createTask", task: make("Base") }).taskId!;
  const w = await window("A");
  const c = clientOf(w);
  let finishRename!: () => void, finishRestore!: () => void;
  let saves = 0,
    restores = 0;
  w.data.connect({
    ...c,
    run: async (op, wid) => {
      if (op.kind === "updateTask" && op.patch.title && ++saves === 1) {
        const r = await c.run(op, wid);
        await new Promise<void>((resolve) => (finishRename = resolve));
        return r;
      }
      return c.run(op, wid);
    },
    restore: async (entries, wid) => {
      const r = await c.restore(entries, wid);
      if (++restores === 1) await new Promise<void>((resolve) => (finishRestore = resolve));
      return r;
    },
  });
  await settle();
  w.saver.save(id, "title", "Mine", w.seen(id, "title"), renamed(w));
  await settle();
  w.saver.save(id, "title", "Mine", w.saver.shownOf(id, "title", "rename"), renamed(w));
  await w.data.act({ kind: "setPriority", ids: [id], priority: 3 });
  const restored = w.data.undo();
  await settle();
  // Waiting for the rename's answer: nothing undone yet.
  expect(row().priority).toBe(3);
  finishRename();
  await settle();
  await pause();
  expect(saves).toBe(2);
  // The resave changed nothing; its undo, on the way to the priority's, is the restore whose reply is held.
  finishRestore();
  expect(await restored).toBe(true);
  expect(row().priority).toBe(0);
  await w.sync();
  expect(w.saver.draftOf(id, "title")).toBeUndefined();
  expect(await w.data.undo()).toBe(true);
  expect(row()).toMatchObject({ title: "Base", priority: 0 });
});

it("round 10, overlap: a bulk undo waits for 79 held actions and copies nothing for them", async () => {
  // The reviewer's 79-pending repro, counting the page's revision-pair insertions during the undo.
  const ws = resetServer();
  const ids = Array.from(
    { length: 479 },
    (_, i) => ws.run({ kind: "createTask", task: make(`task ${i}`) }).taskId!,
  );
  const w = await window("perf");
  w.mode = "holdReply";
  const outstanding = ids
    .slice(0, 79)
    .map((id) => w.data.act({ kind: "setPriority", ids: [id], priority: 2 }));
  await settle();
  expect(w.held.length).toBe(79);
  w.mode = "online";
  expect(await w.data.act({ kind: "setStatus", ids: ids.slice(79), status: "done" })).toBeTruthy();
  const set = vi.spyOn(Map.prototype, "set");
  let calls: unknown[][];
  try {
    const undone = w.data.undo();
    await settle();
    await w.release();
    await Promise.all(outstanding);
    expect(await undone).toBe(true);
  } finally {
    calls = [...set.mock.calls];
    set.mockRestore();
  }
  const pairs = calls.filter(
    ([k, v]) =>
      typeof k === "string" &&
      k.startsWith("tasks:") &&
      (typeof (v as { from?: unknown } | null)?.from === "number" ||
        (typeof v === "number" && k.includes("@"))),
  ).length;
  // One lookup for the 400 tasks the undo put back; nothing kept or copied per held action.
  expect(pairs).toBe(400);
  expect(ws.snapshot().tasks.filter((t) => t.status === "done")).toHaveLength(0);
}, 60_000);

for (const again of [false, true])
  it(`round 10, coded lost reply (${again ? "resave" : "first save"}): Undo runs; the saver's own conflict stays as before`, async () => {
    // The reviewer's lost-coded repro. A transport error bb reports with a code ends the save's step (a refusal, as the
    // saver treats it), so Undo doesn't wait; Retry then asks about the tab's own saved title, as on every head.
    const id = resetServer().run({ kind: "createTask", task: make("Base") }).taskId!;
    const w = await window("A");
    const c = clientOf(w);
    let lose!: () => void;
    let sends = 0;
    w.data.connect({
      ...c,
      ...reads(c),
      run: async (op, wid) => {
        if (op.kind === "updateTask" && op.patch.title) {
          const seq = ++sends;
          const actual = await c.run(op, wid);
          if (seq === (again ? 2 : 1))
            return new Promise((_, reject) => {
              lose = () =>
                reject(
                  Object.assign(new Error("Disconnected before reply"), {
                    code: "transport_error",
                  }),
                );
            });
          return actual;
        }
        return c.run(op, wid);
      },
    });
    await settle();
    if (again) w.mode = "holdReply";
    w.saver.save(id, "title", "Mine", w.seen(id, "title"), renamed(w));
    await settle();
    if (again) {
      w.saver.save(id, "title", "Mine", w.saver.shownOf(id, "title", "rename"), renamed(w));
      w.mode = "online";
      await w.release();
      await w.sync();
      await pause();
    }
    await w.data.act({ kind: "setPriority", ids: [id], priority: 3 });
    const first = w.data.undo();
    await settle();
    lose();
    expect(await first).toBe(true);
    expect(row().priority).toBe(0);
    w.saver.retryField(id, "title");
    await settle();
    await w.sync();
    await pause();
    expect(w.saver.draftOf(id, "title")?.conflict).toBe(true);
    expect(row().title).toBe("Mine");
  });

it("round 10, lost reply: a save that keeps failing with no answer neither holds Undo nor makes it send again", async () => {
  const id = resetServer().run({ kind: "createTask", task: make("Base") }).taskId!;
  const w = await window("A");
  const c = clientOf(w);
  let sends = 0;
  w.data.connect({
    ...c,
    run: (op, wid) =>
      op.kind === "updateTask" && op.patch.title
        ? (++sends, Promise.reject(new Error("Disconnected before reply")))
        : c.run(op, wid),
  });
  await settle();
  w.saver.save(id, "title", "Mine", w.seen(id, "title"), renamed(w));
  await settle();
  const before = sends;
  void w.data.undo();
  for (let i = 0; i < 20; i++) await settle();
  expect(sends - before).toBeLessThanOrEqual(1);
});

it("round 10, lost reply: typing a new title after a lost reply resends it first, and Undo walks both back", async () => {
  const id = resetServer().run({ kind: "createTask", task: make("Base") }).taskId!;
  const w = await window("A");
  const c = clientOf(w);
  let lose!: () => void;
  let sends = 0;
  w.data.connect({
    ...c,
    ...reads(c),
    run: async (op, wid) => {
      if (op.kind === "updateTask" && op.patch.title && ++sends === 1) {
        await c.run(op, wid);
        return new Promise(
          (_, reject) => (lose = () => reject(new Error("Disconnected before reply"))),
        );
      }
      return c.run(op, wid);
    },
  });
  await settle();
  w.saver.save(id, "title", "Mine", w.seen(id, "title"), renamed(w));
  await settle();
  readsDown.on = true;
  lose();
  await settle();
  w.saver.save(id, "title", "Other", w.saver.shownOf(id, "title", "rename"), renamed(w));
  await settle();
  await pause();
  readsDown.on = false;
  await w.sync();
  await pause();
  expect(row().title).toBe("Other");
  expect(await w.data.undo()).toBe(true);
  expect(row().title).toBe("Mine");
  expect(await w.data.undo()).toBe(true);
  expect(row().title).toBe("Base");
});
