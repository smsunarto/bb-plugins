// BBP-291: a store written before subtask ids gets them once (Docs.giveSubtaskIds): every task's subtasks, and every
// copy kept for Recently removed, Restore and Redo, each copy taking the ids its task gave the same text. Nothing else
// about any subtask changes, pages read the ids as a change, and Redo still finds what its undo left.
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { expect, it } from "vitest";
import { rebaseUndo } from "../shared/sync";
import { idsFromVersions, MIGRATIONS } from "./docs";
import { CHANGED_SINCE, STALE_UNDO } from "./undo";
import plugin, { createWorkspace } from "./server";
import type { ChecklistItem } from "../shared/types";

const ID = /^s_[0-9a-f]{16}$/;
const LIVE = "t_00000000000000000001",
  GONE = "t_00000000000000000002",
  BARE = "t_00000000000000000003";

const task = (title: string, checklist: object[]) => ({
  num: 1,
  title,
  notes: "",
  status: "todo",
  priority: 0,
  tags: [],
  length: 60,
  link: "",
  checklist,
  createdAt: 1,
  updatedAt: 1,
});

/** A store at every migration, holding what a server before ids wrote: no subtask has an id. */
function oldStore() {
  const { bb } = createFakePluginHost({ pluginId: "scott-workspace-test" });
  const db = bb.storage.database();
  bb.storage.migrate(db, MIGRATIONS);
  const now = [
    { text: "Same", done: false },
    { text: "Same", done: true, date: "2026-12-04" },
    { text: "Other", done: false, status: "blocked" },
  ];
  const put = db.prepare(
    "INSERT INTO documents (id, tbl, doc, created_at, num, rev, title_rev, notes_rev) VALUES (?, 'tasks', ?, ?, 1, ?, ?, ?)",
  );
  put.run(LIVE, JSON.stringify(task("Live", now)), 1, 7, 7, 7);
  put.run(BARE, JSON.stringify(task("No subtasks", [])), 3, 2, 2, 2);
  const keep = db.prepare(
    "INSERT INTO trash_items (id, tbl, doc, tag_ids, trashed_at, kind, wid, rev, from_rev) VALUES (?, 'tasks', ?, '[]', 1, ?, ?, ?, ?)",
  );
  // An undo wrote over Live (its Redo puts this back over row version 7), and a task went to the trash whole.
  keep.run(
    LIVE,
    JSON.stringify(
      task("Live before", [
        { text: "Other", done: false },
        { text: "Same", done: false },
      ]),
    ),
    "overwritten",
    "wr_7_00000000000000000000",
    7,
    6,
  );
  keep.run(
    GONE,
    JSON.stringify(task("Gone", [{ text: "Kept", done: false }])),
    "trashed",
    null,
    null,
    5,
  );
  db.prepare("INSERT INTO counters (name, value) VALUES ('revision', 7), ('tasks', 3)").run();
  return db;
}

const copies = (db: ReturnType<typeof oldStore>) =>
  (
    db.prepare("SELECT id, doc, rev, kind FROM trash_items ORDER BY seq").all() as {
      id: string;
      doc: string;
      rev: number | null;
      kind: string;
    }[]
  ).map((r) =>
    Object.assign(r, {
      checklist: (JSON.parse(r.doc) as { checklist: ChecklistItem[] }).checklist,
    }),
  );

it("gives every subtask of a store from before ids an id, changing nothing else", () => {
  const db = oldStore();
  const ws = createWorkspace(db);
  const live = ws.snapshot().tasks.find((t) => t._id === LIVE)!;
  expect(live.checklist).toEqual([
    { id: expect.stringMatching(ID), text: "Same", done: false },
    { id: expect.stringMatching(ID), text: "Same", done: true, date: "2026-12-04" },
    { id: expect.stringMatching(ID), text: "Other", done: false, status: "blocked" },
  ]);
  expect(new Set(live.checklist.map((x) => x.id)).size).toBe(3);
  // Its text versions are untouched: a save typed over them still lands.
  expect(live._v).toEqual({ title: "r7", notes: "r7" });
  expect(ws.snapshot().tasks.find((t) => t._id === BARE)!.checklist).toEqual([]);

  const [over, gone] = copies(db);
  // The copy of Live takes the ids Live gave the same texts, in order.
  const byText = (t: string) => live.checklist.filter((x) => x.text === t).map((x) => x.id);
  expect(over!.checklist).toEqual([
    { id: byText("Other")[0], text: "Other", done: false },
    { id: byText("Same")[0], text: "Same", done: false },
  ]);
  expect(gone!.checklist).toEqual([{ id: expect.stringMatching(ID), text: "Kept", done: false }]);
  // Redo of the undo that kept it still writes over what that undo left: the copy follows Live's new row version.
  expect(over!.rev).toBe(ws.docs.rowRev("tasks", LIVE));
});

it("lets pages read the ids as a change, and Restore brings a trashed task back with them", () => {
  const db = oldStore();
  const ws = createWorkspace(db);
  expect(ws.changes(7).tasks.map((t) => t._id)).toEqual([LIVE]);
  const [, gone] = copies(db);
  const item = ws.trash({ q: "Gone" }).items[0]!;
  ws.untrash([{ id: item.id, table: "tasks", seq: item.seq }]);
  expect(ws.snapshot().tasks.find((t) => t._id === GONE)!.checklist).toEqual(gone!.checklist);
});

it("runs once: a second start, and a new store, change nothing", () => {
  const db = oldStore();
  createWorkspace(db);
  const before = {
    tasks: db.prepare("SELECT doc, rev FROM documents ORDER BY id").all(),
    copies: copies(db),
  };
  createWorkspace(db);
  expect({
    tasks: db.prepare("SELECT doc, rev FROM documents ORDER BY id").all(),
    copies: copies(db),
  }).toEqual(before);
  const { bb } = createFakePluginHost({ pluginId: "scott-workspace-test" });
  const fresh = bb.storage.database();
  bb.storage.migrate(fresh, MIGRATIONS);
  const ws = createWorkspace(fresh);
  expect(ws.docs.counter("subtaskIds")).toBe(1);
  const { taskId } = ws.run({
    kind: "createTask",
    task: { ...task("New", [{ text: "Fresh", done: false }]), status: "todo" },
  } as never);
  expect(ws.snapshot().tasks.find((t) => t._id === taskId)!.checklist[0]!.id).toMatch(ID);
});

/** The store as a server before ids left it: every subtask's id dropped, in tasks and kept copies, and not migrated. */
/** `list` as a server before ids wrote it. */
const idless = (list: ChecklistItem[]) =>
  list.map((x) => Object.fromEntries(Object.entries(x).filter(([k]) => k !== "id")));

function dropIds(db: ReturnType<typeof oldStore>): void {
  const strip = (doc: string) => {
    const d = JSON.parse(doc) as { checklist?: ChecklistItem[] };
    if (d.checklist) d.checklist = idless(d.checklist) as ChecklistItem[];
    return JSON.stringify(d);
  };
  for (const [table, key] of [
    ["documents", "id"],
    ["trash_items", "seq"],
  ] as const)
    for (const r of db.prepare(`SELECT ${key} AS k, doc FROM ${table}`).all() as {
      k: string;
      doc: string;
    }[])
      db.prepare(`UPDATE ${table} SET doc = ? WHERE ${key} = ?`).run(strip(r.doc), r.k);
  db.prepare("DELETE FROM counters WHERE name = 'subtaskIds'").run();
}

const fresh = () => {
  const { bb } = createFakePluginHost({ pluginId: "scott-workspace-test" });
  const db = bb.storage.database();
  bb.storage.migrate(db, MIGRATIONS);
  return { db, ws: createWorkspace(db) };
};
const wid = (ws: ReturnType<typeof createWorkspace>, n: number) =>
  `wr_${ws.snapshot().revision}_${String(n).padStart(20, "0")}`;

it("round 4, #3: Redo across the upgrade keeps an untouched subtask's id, from every newer copy of its task", () => {
  const { db, ws } = fresh();
  const id = ws.run({
    kind: "createTask",
    task: { ...task("Card", [{ id: "s_a", text: "A", done: false }]), status: "todo" },
  } as never).taskId!;
  const added = ws.run({
    kind: "updateTask",
    id,
    patch: { subtasks: [{ add: { id: "s_b", text: "B", done: false } }] },
  });
  const titled = ws.run({ kind: "updateTask", id, patch: { title: "Renamed" } });
  const undoTitle = wid(ws, 1);
  rebaseUndo([added.undo], titled.undo, ws.restore(titled.undo, undoTitle).revs);
  const undoAdd = wid(ws, 2);
  ws.restore(added.undo, undoAdd);
  // The server before ids wrote all of that; then the upgrade.
  dropIds(db);
  const up = createWorkspace(db);
  up.redo(undoAdd, wid(up, 3));
  const b = up.snapshot().tasks[0]!.checklist.find((x) => x.text === "B")!.id!;
  up.redo(undoTitle, wid(up, 4));
  const after = up.snapshot().tasks[0]!;
  expect(after.title).toBe("Renamed");
  expect(after.checklist.find((x) => x.text === "B")!.id).toBe(b);
  // A write naming B's id, taken between the two Redos, lands on B.
  up.run({ kind: "updateTask", id, patch: { subtasks: [{ id: b, set: { done: true } }] } });
  expect(up.snapshot().tasks[0]!.checklist.map((x) => `${x.text}${x.done ? "✓" : ""}`)).toEqual([
    "A",
    "B✓",
  ]);
});

it("round 4, #4: an Undo held across the upgrade is refused with a reload message, its text kept in Recently removed", () => {
  const { db, ws } = fresh();
  const id = ws.run({
    kind: "createTask",
    task: {
      ...task("Card", [
        { id: "s_x", text: "Keep", done: false },
        { id: "s_y", text: "Removed text", done: true },
      ]),
      status: "todo",
    },
  } as never).taskId!;
  const del = ws.run({
    kind: "updateTask",
    id,
    patch: { subtasks: [{ id: "s_y", remove: true }] },
  });
  // The page's Undo, as a page before ids held it.
  const held = structuredClone(del.undo) as unknown as { before: { checklist: object[] } }[];
  for (const e of held) e.before.checklist = idless(e.before.checklist as ChecklistItem[]);
  dropIds(db);
  const up = createWorkspace(db);
  const live = up.snapshot().tasks[0]!.checklist[0]!;
  const stale = held as unknown as typeof del.undo;
  expect(() => up.restore(stale)).toThrow(STALE_UNDO);
  expect(() => up.restore(stale)).toThrow(STALE_UNDO);
  // Kept once, however often Undo is pressed; Restore brings the removed text back, the untouched subtask's id kept.
  const kept = up.trash({}).items.filter((x) => x.id === id);
  expect(kept).toHaveLength(1);
  expect(kept[0]!.kind).toBe("replaced");
  up.untrash([{ id, table: "tasks", seq: kept[0]!.seq }]);
  const back = up.snapshot().tasks[0]!.checklist;
  expect(back.map((x) => x.text)).toEqual(["Keep", "Removed text"]);
  expect(back[0]!.id).toBe(live.id);
  expect(back[1]!.id).toMatch(ID);
  // An Undo made after the upgrade gets the plain refusal when something changed since.
  const del2 = up.run({ kind: "updateTask", id, patch: { title: "Other" } });
  up.run({ kind: "updateTask", id, patch: { title: "Later" } });
  expect(() => up.restore(del2.undo)).toThrow(CHANGED_SINCE);
});

it("reads kept copies a page at a time, every copy with subtasks given ids", () => {
  const db = oldStore();
  const keep = db.prepare(
    "INSERT INTO trash_items (id, tbl, doc, tag_ids, trashed_at, kind, wid, rev, from_rev) VALUES (?, 'tasks', ?, '[]', 1, 'trashed', NULL, NULL, 5)",
  );
  for (let i = 0; i < 450; i++)
    keep.run(
      `t_${String(100 + i).padStart(20, "0")}`,
      JSON.stringify(task(`Old ${i}`, i % 3 ? [{ text: `Item ${i}`, done: false }] : [])),
    );
  createWorkspace(db);
  const all = copies(db);
  expect(all.length).toBe(452);
  for (const c of all) for (const x of c.checklist) expect(x.id).toMatch(ID);
  expect(all.filter((c) => c.checklist.length).length).toBe(2 + 300);
});

it("matches a kept copy's subtasks by lookup: 4,000 long labels, none like the task's, in well under a second", () => {
  const live = Array.from({ length: 4000 }, (_, i) => ({
    id: `s_${i}`,
    text: `${"live ".repeat(40)}${i}`,
    done: false,
  }));
  const copy = Array.from({ length: 4000 }, (_, i) => ({
    text: `${"label ".repeat(40)}${i}`,
    done: false,
  }));
  const t0 = performance.now();
  const ids = idsFromVersions([...copy, live[7]!], live);
  expect(performance.now() - t0).toBeLessThan(1000);
  expect(new Set(ids.map((x) => x.id)).size).toBe(4001);
  expect(ids.at(-1)!.id).toBe("s_7");
});

it("round 4, #4: through the RPC, a stale Undo is a conflict with the reload message, and its copy is listed", async () => {
  const { bb, harness } = createFakePluginHost({ pluginId: "scott-workspace-test" });
  const db = bb.storage.database();
  bb.storage.migrate(db, MIGRATIONS);
  const ws = createWorkspace(db);
  const id = ws.run({
    kind: "createTask",
    task: {
      ...task("Card", [
        { id: "s_x", text: "Keep", done: false },
        { id: "s_y", text: "Removed text", done: true },
      ]),
      status: "todo",
    },
  } as never).taskId!;
  const del = ws.run({
    kind: "updateTask",
    id,
    patch: { subtasks: [{ id: "s_y", remove: true }] },
  });
  const held = structuredClone(del.undo) as unknown as { before: { checklist: object[] } }[];
  for (const e of held) e.before.checklist = idless(e.before.checklist as ChecklistItem[]);
  dropIds(db);
  plugin(bb);
  await expect(harness.callRpc("restore", { entries: held })).rejects.toMatchObject({
    code: "conflict",
    message: STALE_UNDO,
  });
  const listed = (await harness.callRpc("trash", {})) as { items: { id: string; kind: string }[] };
  expect(listed.items.filter((x) => x.id === id).map((x) => x.kind)).toEqual(["replaced"]);
});
