// BBP-250 round 17: Redo. Every Undo that lands puts what it wrote over on a redo stack, and Redo (the Undone toast's
// button, ⇧⌘Z) restores it by Undo's rules. The reviewer's three wrong-target sequences (one Undo overwrites another
// task's confirmed title) each end with one Redo putting that title back exactly. Also: a Restore retried after a lost
// reply goes under its first write id, so its Undo does what it says (#6), and the trash list (#7–#10).
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { Client } from "./data";
import type { MenuSpec } from "./store";
import { pause, quota, resetServer, server, settle, storedTexts, window } from "./testing/windows";

const make = (title: string, notes = "") => ({
  title,
  notes,
  status: "todo" as const,
  priority: 0,
  tags: [],
  length: 60,
  link: "",
});
const TYPED = "Only copy of typed B title";

beforeEach(() => void vi.useFakeTimers());
afterEach(() => {
  quota.max = Infinity;
  vi.useRealTimers();
});

type Tab = Awaited<ReturnType<typeof window>>;
type Action = { label: string; run: () => void };
const clientOf = (w: Tab): Client => (w as unknown as { client(): Client }).client();
const title = (id: string) => server().docs.get<{ title: string }>("tasks", id)?.title;

async function setup() {
  const ws = resetServer();
  const a = ws.run({ kind: "createTask", task: make("A") }).taskId!;
  const b = ws.run({ kind: "createTask", task: make("B") }).taskId!;
  const w = await window("A");
  return { ws, a, b, w };
}
async function renameB(w: Tab, b: string) {
  w.actions.renameTitle(b, TYPED, w.seen(b, "title"));
  await pause();
  await w.sync();
  expect(title(b)).toBe(TYPED);
  expect(storedTexts()).not.toContain(TYPED);
}
/** B lost its typed title to one Undo, and one Redo puts it back exactly. */
async function oneRedoPutsBack(w: Tab, b: string) {
  await w.sync();
  expect(title(b)).toBe("B");
  expect(await w.data.redo()).toBe(true);
  await w.sync();
  expect(title(b)).toBe(TYPED);
}

for (const revert of [true, false])
  it(`round 17, finding 1: queued renames (${revert ? "back to First" : "Third"}), Undo overwrites B; one Redo puts B back`, async () => {
    const { ws, a, b, w } = await setup();
    w.mode = "holdReply";
    w.actions.renameTitle(a, "First", w.saver.shownOf(a, "title", "rename"));
    await settle();
    w.mode = "online";
    await renameB(w, b);
    w.actions.renameTitle(a, "Second", w.saver.shownOf(a, "title", "rename"));
    await settle();
    w.actions.renameTitle(a, revert ? "First" : "Third", w.saver.shownOf(a, "title", "rename"));
    await settle();
    await w.release();
    await pause();
    await w.sync();
    await w.data.undo();
    for (let i = 0; i < 3 && ws.docs.get<{ title: string }>("tasks", b)?.title === TYPED; i++) {
      await w.sync();
      await w.data.undo();
    }
    await oneRedoPutsBack(w, b);
  });

it("round 17, finding 2: a storage-refused rename, then Undo overwrites B; one Redo puts B back", async () => {
  const { a, b, w } = await setup();
  const peer = await window("B");
  w.mode = "offline";
  w.type(a, "title", "x".repeat(1000));
  await pause();
  peer.type(a, "title", "Remote");
  await pause();
  await w.reconnect();
  await pause();
  expect(w.saver.draftOf(a, "title")?.conflict).toBe(true);
  await renameB(w, b);
  quota.max = 500;
  w.actions.renameTitle(a, "Replacement", w.saver.shownOf(a, "title", "rename"));
  await pause();
  expect(w.toasts.at(-1)?.[3]).toHaveProperty("label", "Retry");
  expect(await w.data.undo()).toBe(true);
  quota.max = Infinity;
  await oneRedoPutsBack(w, b);
});

for (const landed of [false, true])
  it(`round 17, finding 3: an Undo retried after its restore failed (landed ${landed}) overwrites B; one Redo puts B back`, async () => {
    const { a, b, w } = await setup();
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
    await renameB(w, b);
    await w.data.act({ kind: "setPriority", ids: [a], priority: 3 });
    await settle();
    expect(await w.data.undo()).toBe(false);
    await settle();
    expect(await w.data.undo()).toBe(true);
    await oneRedoPutsBack(w, b);
  });

it("round 17, Redo: the Undone toast's Redo puts back what the Undo took back, and Undo then takes it back again", async () => {
  const { b, w } = await setup();
  await renameB(w, b);
  await w.data.undo();
  await w.sync();
  expect(title(b)).toBe("B");
  const undone = w.toasts.findLast((x) => x[0] === "Undone")!;
  expect((undone[3] as Action).label).toBe("Redo");
  (undone[3] as Action).run();
  await settle();
  await w.sync();
  expect(title(b)).toBe(TYPED);
  expect(w.said().at(-1)).toBe("Redone");
  // Redo is a step of its own: Undo takes it back.
  expect(await w.data.undo()).toBe(true);
  await w.sync();
  expect(title(b)).toBe("B");
});

it("round 17, Redo: two actions on one task walk back and forth: undo, undo, redo, redo, undo, undo", async () => {
  const { a, w } = await setup();
  await w.data.act({ kind: "setPriority", ids: [a], priority: 1 });
  await settle();
  await w.data.act({ kind: "setPriority", ids: [a], priority: 2 });
  await settle();
  const pri = () => server().docs.get<{ priority: number }>("tasks", a)?.priority;
  const step = async (fn: () => Promise<boolean>, want: number) => {
    expect(await fn()).toBe(true);
    await settle();
    await w.sync();
    expect(pri()).toBe(want);
  };
  await step(w.data.undo, 1);
  await step(w.data.undo, 0);
  await step(w.data.redo, 1);
  await step(w.data.redo, 2);
  await step(w.data.undo, 1);
  await step(w.data.undo, 0);
});

it("round 17, Redo: a new action clears the redo stack; a refreshed save doesn't", async () => {
  const { a, b, w } = await setup();
  await renameB(w, b);
  await w.data.undo();
  await settle();
  // The page reads and writes nothing new of the person's: Redo still there.
  await w.sync();
  await w.data.act({ kind: "setPriority", ids: [a], priority: 3 });
  await settle();
  expect(await w.data.redo()).toBe(false);
  expect(w.said().at(-1)).toBe("Nothing to redo");
  expect(title(b)).toBe("B");
});

it("round 17, Redo: refused when a peer changed it since, and does nothing while a save is out", async () => {
  const { b, w } = await setup();
  const peer = await window("B");
  await renameB(w, b);
  await w.data.undo();
  await settle();
  await peer.sync();
  peer.actions.renameTitle(b, "Peer title", peer.seen(b, "title"));
  await pause();
  await w.sync();
  w.mode = "holdReply";
  w.type(b, "notes", "typing");
  await pause();
  expect(await w.data.redo()).toBe(false);
  expect(w.said().at(-1)).toBe("Saving… press Redo again when it's done");
  await w.release();
  await settle();
  w.mode = "online";
  await w.sync();
  expect(await w.data.redo()).toBe(false);
  expect(w.said().at(-1)).toBe("Can't undo: changed since");
  expect(title(b)).toBe("Peer title");
});

it("round 17, Redo: redoing an undone create brings the task back from the trash, leaving no copy there", async () => {
  const ws = resetServer();
  const tag = ws.tag({ kind: "create", name: "team", color: "var(--ansi-2)" }).id!;
  const w = await window("A");
  const id = (await w.data.act({
    kind: "createTask",
    task: { ...make("Made", "only copy"), tags: ["team"] },
  }))!.taskId!;
  await settle();
  await w.data.undo();
  await settle();
  expect(ws.docs.inTrash(id)).toBe(true);
  ws.tag({ kind: "update", id: tag, name: "crew" });
  expect(await w.data.redo()).toBe(true);
  await w.sync();
  expect(ws.docs.inTrash(id)).toBe(false);
  const back = ws.snapshot().tasks.find((t) => t._id === id)!;
  expect([back.notes, back.tags]).toEqual(["only copy", ["crew"]]);
  // Undo of the Redo moves it to the trash again.
  expect(await w.data.undo()).toBe(true);
  await settle();
  expect(ws.docs.inTrash(id)).toBe(true);
});

it("round 17, Redo: an undo answered without what it wrote over (a reply kept before Redo) offers no Redo", async () => {
  const { b, w } = await setup();
  const c = clientOf(w);
  w.data.connect({
    ...c,
    restore: async (entries, wid) => {
      const r = await c.restore(entries, wid);
      delete r.undo;
      return r;
    },
  });
  await settle();
  await renameB(w, b);
  expect(await w.data.undo()).toBe(true);
  expect(w.toasts.findLast((x) => x[0] === "Undone")?.[3]).toBeUndefined();
  expect(await w.data.redo()).toBe(false);
  expect(w.said().at(-1)).toBe("Nothing to redo");
});

it("round 17, #6: a Restore retried after its reply was lost reuses its write id, and its Undo trashes the task again", async () => {
  const ws = resetServer();
  const w = await window("A");
  const x = ws.run({ kind: "createTask", task: make("X", "unique") });
  const t = ws.restore(x.undo).trashed!;
  const c = clientOf(w),
    ids: string[] = [];
  w.data.connect({
    ...c,
    untrash: async (items, wid) => {
      ids.push(wid);
      const r = await c.untrash(items, wid);
      if (ids.length === 1) throw Object.assign(new Error("lost"), { code: "transport_error" });
      return r;
    },
  });
  await settle();
  expect(await w.data.untrash(t)).toBe(false);
  (w.toasts.at(-1)![3] as Action).run();
  await settle();
  await w.sync();
  expect(ids[1]).toBe(ids[0]);
  const restored = w.toasts.at(-1)!;
  expect(restored[0]).toBe("Restored");
  expect(await (restored[1] as () => Promise<boolean>)()).toBe(true);
  await settle();
  expect(ws.snapshot().tasks).toHaveLength(0);
  expect(ws.docs.inTrash(x.taskId!)).toBe(true);
});

it("round 17, #6: a Restore of a copy that's already back records no step and offers no Undo", async () => {
  const ws = resetServer();
  const w = await window("A");
  const x = ws.run({ kind: "createTask", task: make("X", "unique") });
  const t = ws.restore(x.undo).trashed!;
  ws.untrash(t);
  expect(await w.data.untrash(t)).toBe(true);
  expect(w.toasts.at(-1)!.slice(0, 2)).toEqual(["Already restored"]);
  expect(await w.data.undo()).toBe(false);
  expect(ws.snapshot().tasks).toHaveLength(1);
});

/** The trash menu as it's showing now. */
async function trashMenu() {
  const ui = await import("./store");
  const top = ui.getUI().layers.at(-1) as { type: string; spec?: MenuSpec } | undefined;
  return { ui, top };
}

it("round 17, #7: the trash list searches the whole trash on the server, page by page", async () => {
  const ws = resetServer();
  for (let i = 1; i <= 45; i++) {
    const made = ws.run({
      kind: "createTask",
      task: make(`Trashed ${String(i).padStart(2, "0")}`),
    });
    ws.restore(made.undo);
  }
  const w = await window("A");
  w.actions.openTrash();
  await settle();
  const { top } = await trashMenu();
  expect(top?.type).toBe("menu");
  const rows = (q: string) => top!.spec!.items(q).map((r) => r.label);
  // The newest first, a page at a time, with More.
  expect(rows("").slice(0, 2)).toEqual(["WS-45 Trashed 45", "WS-44 Trashed 44"]);
  expect(rows("")).toHaveLength(21);
  expect(rows("").at(-1)).toBe("Show more");
  top!.spec!.items("").at(-1)!.run();
  await settle();
  expect(rows("")).toHaveLength(41);
  // A search the newest page doesn't hold asks the server.
  top!.spec!.onQuery!("Trashed 01");
  await settle();
  expect(rows("Trashed 01")).toEqual(["WS-1 Trashed 01"]);
  top!.spec!.onQuery!("WS-3");
  await settle();
  expect(rows("WS-3")).toEqual(["WS-3 Trashed 03"]);
});

it("round 17, #7: a late answer for an older search never replaces a newer one", async () => {
  const ws = resetServer();
  for (const name of ["Alpha", "Beta"])
    ws.restore(ws.run({ kind: "createTask", task: make(name) }).undo);
  const w = await window("A");
  const c = clientOf(w);
  let hold: (() => void) | undefined;
  w.data.connect({
    ...c,
    trash: async (input) => {
      const r = await c.trash(input);
      if (input?.q === "Alpha") await new Promise<void>((done) => (hold = done));
      return r;
    },
  });
  await settle();
  w.actions.openTrash();
  await settle();
  const { top } = await trashMenu();
  top!.spec!.onQuery!("Alpha");
  await settle();
  top!.spec!.onQuery!("Beta");
  await settle();
  hold!();
  await settle();
  expect(top!.spec!.items("Beta").map((r) => r.label)).toEqual(["WS-2 Beta"]);
});

it("round 17, #8: the trash list opens at once, and a late answer never opens it over another editor or takes Enter", async () => {
  const ws = resetServer();
  ws.restore(ws.run({ kind: "createTask", task: make("Gone", "only copy") }).undo);
  const w = await window("A");
  const c = clientOf(w);
  let hold: (() => void) | undefined;
  w.data.connect({
    ...c,
    trash: async (input) => {
      await new Promise<void>((done) => (hold = done));
      return c.trash(input);
    },
  });
  await settle();
  w.actions.openTrash();
  const { ui, top } = await trashMenu();
  // Open at once, loading: picking the loading row restores nothing.
  expect(top?.type).toBe("menu");
  const loading = top!.spec!.items("");
  expect(loading.map((r) => r.label)).toEqual(["Loading…"]);
  loading[0]!.run();
  // Another editor takes over before the answer comes.
  ui.closeTop();
  w.actions.openQuick();
  const editor = ui.getUI().layers.at(-1);
  hold!();
  await settle();
  expect(ui.getUI().layers.at(-1)).toBe(editor);
  expect(ws.snapshot().tasks).toHaveLength(0);
  expect(ws.docs.recentTrash(10)).toHaveLength(1);
});

it("round 17, #9 and #10: trash rows are touch-sized and carry their full title", async () => {
  const ws = resetServer();
  const long =
    "Quarterly planning review with the whole design team, partners and every regional lead";
  ws.restore(ws.run({ kind: "createTask", task: make(long) }).undo);
  const w = await window("A");
  w.actions.openTrash();
  await settle();
  const { top } = await trashMenu();
  expect(top!.spec!.touch).toBe(true);
  expect(top!.spec!.items("")[0]!.title).toBe(`WS-1 ${long}`);
});
