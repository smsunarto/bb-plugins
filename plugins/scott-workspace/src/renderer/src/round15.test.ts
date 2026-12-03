// BBP-250 round 15 (Safe Undo): undoing a create never deletes. The task goes to the trash, the toast says "Moved to
// trash" with Restore, and Restore puts it back with every field. The reviewer's round-15 sequences that let one Undo
// reach an unrelated creation (known limits) end with that task in the trash, restorable with its notes, in real tabs
// (testing/windows.ts). Also: a delayed Keep mine never saves a newer, unsubmitted draft (#4), and a Keep mine of a blank
// draft never leaves Undo saying "Saving…" (#5).
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { Client } from "./data";
import { pause, quota, resetServer, server, settle, window } from "./testing/windows";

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
afterEach(() => {
  quota.max = Infinity;
  vi.useRealTimers();
});

type Tab = Awaited<ReturnType<typeof window>>;
const clientOf = (w: Tab): Client => (w as unknown as { client(): Client }).client();
const task = (id: string) =>
  server()
    .snapshot()
    .tasks.find((t) => t._id === id);
const BUSY = "Saving… press Undo again when it's done";
type Action = { label: string; run: () => void };

/** The task is out of every view and in the trash; the toast's Restore puts it back with its notes and every field. */
async function inTrashThenRestore(w: Tab, id: string, notes: string): Promise<void> {
  const before = server().docs.trashed<Record<string, unknown>>(id);
  expect(task(id)).toBeUndefined();
  expect(before?.fields.notes).toBe(notes);
  const note = w.toasts.findLast((x) => x[0] === "Moved to trash");
  const restore = note?.[3] as Action | undefined;
  expect(restore?.label).toBe("Restore");
  restore!.run();
  await settle();
  await w.sync();
  const back = task(id)!;
  expect(back.notes).toBe(notes);
  const { _id, _creationTime, ...fields } = back as unknown as Record<string, unknown>;
  void _id;
  void _creationTime;
  for (const [k, v] of Object.entries(before!.fields)) expect(fields[k]).toEqual(v);
  expect(server().docs.trashed(id)).toBeNull();
}

it("round 15, Safe Undo: undoing a create moves the task to the trash; Restore brings it back, and ⌘Z trashes it again", async () => {
  resetServer();
  const w = await window("A");
  const id = (await w.data.act({ kind: "createTask", task: make("Plan", "Only copy") }))!.taskId!;
  await w.data.act({ kind: "setPriority", ids: [id], priority: 3 });
  expect(await w.data.undo()).toBe(true);
  expect(await w.data.undo()).toBe(true);
  expect(w.said().at(-1)).toBe("Moved to trash");
  await inTrashThenRestore(w, id, "Only copy");
  expect(task(id)?.num).toBe(1);
  // Restore is an action of its own: ⌘Z moves the task to the trash again.
  expect(await w.data.undo()).toBe(true);
  expect(task(id)).toBeUndefined();
  expect(server().docs.trashed(id)).not.toBeNull();
});

it("round 15, Safe Undo: undoing a bulk create trashes every task, and one Restore brings them all back", async () => {
  resetServer();
  const w = await window("A");
  await w.data.actMany([
    { kind: "createTask", task: make("One", "n1") },
    { kind: "createTask", task: make("Two", "n2") },
  ]);
  const ids = server()
    .snapshot()
    .tasks.map((t) => t._id);
  expect(ids).toHaveLength(2);
  await settle();
  while (server().snapshot().tasks.length) {
    expect(await w.data.undo()).toBe(true);
    await settle();
  }
  const notes = w.toasts.filter((x) => x[0] === "Moved 2 to trash");
  // One action made both: one undo, one toast and one Restore for both (round 16: the toast counts them).
  expect(notes).toHaveLength(1);
  (notes[0]![3] as Action).run();
  await settle();
  await w.sync();
  expect(
    server()
      .snapshot()
      .tasks.map((t) => t.notes)
      .sort(),
  ).toEqual(["n1", "n2"]);
});

it("round 15, Safe Undo: a restored task naming a project deleted since keeps every other field", async () => {
  resetServer();
  const w = await window("A");
  const project = (await w.data.projectAct({
    kind: "create",
    name: "Work",
    color: "var(--ansi-1)",
  }))!;
  const id = (await w.data.act({
    kind: "createTask",
    task: { ...make("In it", "kept"), project },
  }))!.taskId!;
  expect(await w.data.undo()).toBe(true);
  expect(task(id)).toBeUndefined();
  server().run({ kind: "setPriority", ids: [], priority: 0 });
  server().project({ kind: "remove", id: project });
  (w.toasts.findLast((x) => x[0] === "Moved to trash")![3] as Action).run();
  await settle();
  await w.sync();
  expect(task(id)).toMatchObject({ title: "In it", notes: "kept" });
  expect(task(id)?.project).toBeUndefined();
});

it("round 15, Safe Undo: undoing a project or tag create trashes it too", async () => {
  resetServer();
  const w = await window("A");
  const project = (await w.data.projectAct({
    kind: "create",
    name: "Work",
    color: "var(--ansi-1)",
  }))!;
  expect(await w.data.undo()).toBe(true);
  expect(server().snapshot().projects).toHaveLength(0);
  expect(server().docs.trashed(project)?.table).toBe("projects");
  const tag = (await w.data.tagAct({ kind: "create", name: "urgent", color: "var(--ansi-3)" })).id!;
  expect(await w.data.undo()).toBe(true);
  expect(server().docs.trashed(tag)?.table).toBe("tags");
});

// The reviewer's round-15 sequences (known limits): one Undo may reach the unrelated creation, which goes to the trash.

async function titleConflict(field: "title" | "notes", long = false) {
  const ws = resetServer();
  const id = ws.run({ kind: "createTask", task: make("Base") }).taskId!;
  const a = await window("A"),
    b = await window("B");
  a.mode = "offline";
  a.type(id, field, long ? "x".repeat(1000) : "Mine");
  await pause();
  b.type(id, field, "Remote");
  await pause();
  await a.reconnect();
  await pause();
  expect(a.saver.draftOf(id, field)?.conflict).toBe(true);
  const other = (await a.data.act({ kind: "createTask", task: make("Meeting", "Only copy") }))!
    .taskId!;
  return { a, id, other };
}

for (const field of ["title", "notes"] as const)
  // Fixed in round 16: the Keep mine is its own step, so Undo puts back the other window's text and the meeting stays.
  it(`round 15, known limit 1 (fixed in round 16): Keep mine on the task page (${field}), then Undo puts back the other window's text`, async () => {
    const { a, id, other } = await titleConflict(field);
    await a.saver.keepMine(id, field);
    await pause();
    await a.sync();
    expect(task(id)?.[field]).toBe("Mine");
    await a.data.undo();
    await a.sync();
    expect(task(id)?.[field]).toBe("Remote");
    expect(task(other)?.notes).toBe("Only copy");
  });

for (const revert of [true, false])
  it(`round 15, known limit 2: several renames behind a held one (${revert ? "back to First" : "Third"}), then Undo: the meeting is in the trash, restorable`, async () => {
    const id = resetServer().run({ kind: "createTask", task: make("Base") }).taskId!;
    const a = await window("A");
    a.mode = "holdReply";
    a.actions.renameTitle(id, "First", a.saver.shownOf(id, "title", "rename"));
    await settle();
    a.mode = "online";
    const b = (await a.data.act({ kind: "createTask", task: make("Meeting", "Only copy") }))!
      .taskId!;
    a.actions.renameTitle(id, "Second", a.saver.shownOf(id, "title", "rename"));
    await settle();
    a.actions.renameTitle(id, revert ? "First" : "Third", a.saver.shownOf(id, "title", "rename"));
    await settle();
    await a.release();
    await pause();
    await a.sync();
    for (let i = 0; i < 3 && task(b); i++) await a.data.undo();
    await inTrashThenRestore(a, b, "Only copy");
  });

it("round 15, known limit 3: a rename storage refused, then Undo: the meeting is in the trash, restorable", async () => {
  const { a, id, other } = await titleConflict("title", true);
  quota.max = 500;
  a.actions.renameTitle(id, "Replacement", a.saver.shownOf(id, "title", "rename"));
  await pause();
  quota.max = Infinity;
  await a.data.undo();
  await inTrashThenRestore(a, other, "Only copy");
});

for (const landed of [false, true])
  it(`round 15, scope note: an undo whose reply is lost (applied ${landed}), then another press: the meeting is in the trash, restorable`, async () => {
    const ws = resetServer();
    const id = ws.run({ kind: "createTask", task: make("A") }).taskId!;
    const w = await window("A");
    const c = clientOf(w);
    let n = 0;
    w.data.connect({
      ...c,
      restore: async (entries, wid) => {
        if (++n === 1) {
          if (landed) await c.restore(entries, wid);
          throw Object.assign(new Error("Lost restore response"), { code: "transport_error" });
        }
        return c.restore(entries, wid);
      },
    });
    await settle();
    const other = (await w.data.act({ kind: "createTask", task: make("B", "Only copy") }))!.taskId!;
    await w.data.act({ kind: "setPriority", ids: [id], priority: 3 });
    await settle();
    expect(await w.data.undo()).toBe(false);
    await settle();
    await w.data.undo();
    await inTrashThenRestore(w, other, "Only copy");
  });

it("round 15, #4: a delayed Keep mine never saves a newer draft typed after the old one was discarded", async () => {
  const ws = resetServer();
  const id = ws.run({ kind: "createTask", task: make("Base") }).taskId!;
  const a = await window("A"),
    b = await window("B");
  const shown = a.seen(id, "title");
  b.actions.renameTitle(id, "Peer", b.seen(id, "title"));
  await pause();
  await a.sync();
  a.actions.renameTitle(id, "Old mine", shown);
  await pause();
  expect(a.saver.draftOf(id, "title")?.conflict).toBe(true);
  const c = clientOf(a);
  let release!: () => void;
  let hold = false;
  a.data.connect({
    ...c,
    changes: async (since) => {
      const r = await c.changes(since);
      if (hold) {
        hold = false;
        await new Promise<void>((done) => (release = done));
      }
      return r;
    },
  });
  await settle();
  hold = true;
  const kept = a.saver.keepMine(id, "title");
  await settle();
  a.saver.discard(id, "title");
  a.saver.edit(id, "title", "Replacement not submitted", a.saver.shownOf(id, "title", "rename"), {
    editing: true,
  });
  release();
  await kept;
  await pause();
  expect(task(id)?.title).toBe("Peer");
  expect(a.saver.draftOf(id, "title")?.notes).toBe("Replacement not submitted");
  // Its submission ended: Undo isn't held.
  await a.data.undo();
  expect(a.said().at(-1)).not.toBe(BUSY);
});

it("round 15, #5: Keep mine of a blank adopted rename leaves Undo free", async () => {
  const id = resetServer().run({ kind: "createTask", task: make("Base") }).taskId!;
  const a = await window("A", false);
  a.saver.edit(id, "title", "   ", a.seen(id, "title"), { editing: true });
  const b = await window("B", false);
  await b.data.act({ kind: "setPriority", ids: [id], priority: 3 });
  await settle();
  expect(b.saver.draftOf(id, "title")?.conflict).toBe(true);
  await b.saver.keepMine(id, "title");
  await pause();
  expect(b.saver.draftOf(id, "title")?.invalid).toBe(true);
  for (let i = 0; i < 3; i++) {
    await b.data.undo();
    await vi.advanceTimersByTimeAsync(5000);
  }
  expect(b.said()).not.toContain(BUSY);
  expect(task(id)?.priority).toBe(0);
});
