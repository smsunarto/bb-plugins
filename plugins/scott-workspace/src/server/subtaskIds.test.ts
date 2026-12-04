// BBP-291: a store written before subtask ids gets them once (Docs.giveSubtaskIds): every task's subtasks, and every
// copy kept for Recently removed, Restore and Redo, each copy taking the ids its task gave the same text. Nothing else
// about any subtask changes, pages read the ids as a change, and Redo still finds what its undo left.
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { expect, it } from "vitest";
import { MIGRATIONS } from "./docs";
import { createWorkspace } from "./server";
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
