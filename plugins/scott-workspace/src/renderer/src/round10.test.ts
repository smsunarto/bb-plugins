// BBP-250 round 10's lost-reply repros, as round 13 left them: Undo runs only with no write out, a save whose reply
// was lost is dropped by the Undo that reaches it, and Retry resends it under its write id, adding no step.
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

for (const again of [false, true])
  it(`round 10, coded lost reply (${again ? "resave" : "first save"}): Undo waits for the loss, then runs; Retry lands under its write id`, async () => {
    // The reviewer's lost-coded repro. bb's transport_error is no answer: the save may have landed. Round 13: a press
    // while it's out does nothing; Retry resends it under its write id, so the server answers with what landed.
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
    expect(await w.data.undo()).toBe(false);
    lose();
    await settle();
    expect(await w.data.undo()).toBe(true);
    expect(row().priority).toBe(0);
    w.saver.retryField(id, "title");
    await settle();
    await w.sync();
    await pause();
    expect(w.saver.draftOf(id, "title")).toBeUndefined();
    expect(row().title).toBe("Mine");
    // The lost save is dropped, saying Retry saved it (round 14); a resave's rename, confirmed before it, then undoes.
    expect(await w.data.undo()).toBe(false);
    expect(w.said().at(-1)).toBe("That change can't be undone");
    expect(row().title).toBe("Mine");
    // Resave: the rename below it is refused as changed since, keeping "Mine". Retry's answer, the version the lost
    // resave moved the task to, came after the priority's undo had moved it on, so the server can't vouch for the step.
    if (again) {
      expect(await w.data.undo()).toBe(false);
      expect(w.said().at(-1)).toMatch(/changed since/i);
      expect(row().title).toBe("Mine");
    }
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

it("round 10, lost reply: typing a new title after a lost reply resends it first; Undo undoes the new title, then drops the lost one", async () => {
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
  expect(await w.data.undo()).toBe(false);
  // Round 14: its resend landed, so Undo says the change can't be undone.
  expect(w.said().at(-1)).toBe("That change can't be undone");
  expect(row().title).toBe("Mine");
});
