// BBP-250 round 18, the server: every undo keeps what it writes over in the trash table under its write id, in the same
// transaction, and Redo restores from there by that id, needing nothing the page held. A Redo refused or failed keeps
// the copies, and Recently removed lists the replaced versions with Restore. Migration 11 keeps a valid tag id (#3).
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { expect, it } from "vitest";
import { MIGRATIONS } from "./docs";
import plugin, { createWorkspace } from "./server";
import { REDO_CHANGED } from "./undo";

const task = (title: string, extra: object = {}) => ({
  title,
  notes: "kept",
  tags: [] as string[],
  priority: 0,
  status: "todo" as const,
  length: 60,
  link: "",
  ...extra,
});
let n = 0;
const wid = () => `wr_1_${String(++n).padStart(20, "0")}`;

function store() {
  const { bb } = createFakePluginHost({ pluginId: "scott-workspace-test" });
  const db = bb.storage.database();
  bb.storage.migrate(db, MIGRATIONS);
  return createWorkspace(db);
}
const titleOf = (ws: ReturnType<typeof store>, id: string) =>
  ws.docs.get<{ title: string }>("tasks", id)?.title;

it("round 18, 1: an undo keeps what it wrote over, in its own transaction; Recently removed lists it as replaced", () => {
  const ws = store();
  const id = ws.run({ kind: "createTask", task: task("A") }).taskId!;
  const typed = ws.run({ kind: "updateTask", id, patch: { title: "Typed" } });
  const u = wid();
  ws.restore(typed.undo, u);
  const [copy] = ws.docs.keptBy(u);
  expect(copy).toMatchObject({ kind: "overwritten", id, fields: { title: "Typed" } });
  expect(ws.trash().items).toMatchObject([{ id, name: "Typed", kind: "replaced" }]);
  // A refused undo keeps nothing.
  const u2 = wid();
  expect(() => ws.restore(typed.undo, u2)).toThrow();
  expect(ws.docs.keptBy(u2)).toEqual([]);
});

it("round 18, 1: Redo needs no reply kept for replays: one too big to keep (a null result) loses nothing", () => {
  const { bb } = createFakePluginHost({ pluginId: "scott-workspace-test" });
  const db = bb.storage.database();
  bb.storage.migrate(db, MIGRATIONS);
  const ws = createWorkspace(db);
  const id = ws.run({ kind: "createTask", task: task("B", { notes: "x".repeat(70_000) }) }).taskId!;
  const typed = ws.run({ kind: "updateTask", id, patch: { title: "Typed" } });
  const u = `wr_${ws.snapshot().revision}_00000000000000000001`;
  ws.restore(typed.undo, u);
  // As a reply over the 64 KiB cap is kept: no result, so a resend of the undo is refused.
  db.prepare("UPDATE writes SET result = NULL WHERE wid = ?").run(u);
  expect(() => ws.restore(typed.undo, u)).toThrow("no longer known");
  ws.redo(u);
  expect(titleOf(ws, id)).toBe("Typed");
});

it("round 18, 2: a Redo refused by a peer edit keeps the copy, and Restore brings it back, the peer's version kept", () => {
  const ws = store();
  const id = ws.run({ kind: "createTask", task: task("B") }).taskId!;
  const typed = ws.run({ kind: "updateTask", id, patch: { title: "Typed" } });
  const u = wid();
  ws.restore(typed.undo, u);
  ws.run({ kind: "setPriority", ids: [id], priority: 3 });
  expect(() => ws.redo(u, wid())).toThrow(REDO_CHANGED);
  const [copy] = ws.docs.keptBy(u);
  expect(copy?.fields.title).toBe("Typed");
  ws.untrash([{ table: "tasks", id, seq: copy!.seq }]);
  expect(titleOf(ws, id)).toBe("Typed");
  // The peer's version (priority 3) is a replaced copy in turn.
  const peer = ws.trash().items.find((x) => x.kind === "replaced")!;
  expect(ws.docs.copy(peer.seq)?.fields).toMatchObject({ title: "B", priority: 3 });
});

it("round 18: Restore puts a copy back only under the id it was kept for", () => {
  const ws = store();
  const x = ws.run({ kind: "createTask", task: task("X") }).taskId!;
  const y = ws.run({ kind: "createTask", task: task("Y") }).taskId!;
  ws.restore(ws.run({ kind: "updateTask", id: y, patch: { title: "Typed Y" } }).undo, wid());
  const seq = ws.trash().items.find((r) => r.id === y)!.seq;
  expect(ws.untrash([{ table: "tasks", id: x, seq }]).undo).toEqual([]);
  expect(ws.untrash([{ table: "projects", id: y, seq }]).undo).toEqual([]);
  expect([titleOf(ws, x), titleOf(ws, y)]).toEqual(["X", "Y"]);
});

it("round 18: the lookups a save and an undo make on the kept copies use an index", () => {
  const ws = store();
  const plan = (sql: string) =>
    (ws.docs.db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all() as { detail: string }[])
      .map((r) => r.detail)
      .join("; ");
  expect(
    plan(
      "UPDATE trash_items SET rev = 1 WHERE tbl = 'tasks' AND id = 'x' AND rev = 2 AND kind != 'trashed'",
    ),
  ).toMatch(/USING (COVERING )?INDEX trash_items_by_id/);
  expect(
    plan(
      "SELECT seq FROM trash_items WHERE tbl = 'tasks' AND id = 'x' AND rev = 2 AND kind = 'trashed' ORDER BY seq DESC LIMIT 1",
    ),
  ).toMatch(/USING (COVERING )?INDEX trash_items_by_id/);
  expect(plan("SELECT seq FROM trash_items WHERE wid = 'w' ORDER BY seq")).toMatch(
    /USING (COVERING )?INDEX trash_items_by_wid/,
  );
});

it("round 18, 2: Redo with nothing kept is refused; a Redo used up can't run twice", () => {
  const ws = store();
  expect(() => ws.redo(wid())).toThrow("Nothing to redo");
  const id = ws.run({ kind: "createTask", task: task("A") }).taskId!;
  const u = wid();
  ws.restore(ws.run({ kind: "updateTask", id, patch: { title: "Typed" } }).undo, u);
  ws.redo(u);
  expect(() => ws.redo(u, wid())).toThrow("Nothing to redo");
  expect(titleOf(ws, id)).toBe("Typed");
});

it("round 18: a save of the same text after the undo doesn't block Redo", () => {
  const ws = store();
  const id = ws.run({ kind: "createTask", task: task("A") }).taskId!;
  const u = wid();
  ws.restore(ws.run({ kind: "updateTask", id, patch: { title: "Typed" } }).undo, u);
  const v = ws.docs.fieldVersions(id)!;
  ws.run({ kind: "updateTask", id, patch: { title: "A" }, from: { title: [`r${v.title}`] } });
  ws.redo(u);
  expect(titleOf(ws, id)).toBe("Typed");
});

it("round 18: two undos redo in turn, and an undo of a Redo is redone again", () => {
  const ws = store();
  const id = ws.run({ kind: "createTask", task: task("A") }).taskId!;
  const one = ws.run({ kind: "updateTask", id, patch: { title: "One" } });
  const two = ws.run({ kind: "updateTask", id, patch: { title: "Two" } });
  const u2 = wid(),
    u1 = wid();
  const r2 = ws.restore(two.undo, u2);
  for (const e of one.undo) e.afterRev = r2.revs[0]!;
  ws.restore(one.undo, u1);
  expect(titleOf(ws, id)).toBe("A");
  const back = ws.redo(u1);
  expect(titleOf(ws, id)).toBe("One");
  ws.redo(u2);
  expect(titleOf(ws, id)).toBe("Two");
  // Undo of the first Redo is refused now (Two is over it); the copies chain the other way.
  expect(() => ws.restore(back.undo, wid())).toThrow();
});

it("round 18: undo a rename and then the create; two Redos bring the task back and rename it", () => {
  const ws = store();
  const made = ws.run({ kind: "createTask", task: task("A") });
  const id = made.taskId!;
  const renamed = ws.run({ kind: "updateTask", id, patch: { title: "Typed" } });
  const u1 = wid(),
    u2 = wid();
  const r1 = ws.restore(renamed.undo, u1);
  for (const e of made.undo) e.afterRev = r1.revs[0]!;
  ws.restore(made.undo, u2);
  expect(titleOf(ws, id)).toBeUndefined();
  ws.redo(u2);
  expect(titleOf(ws, id)).toBe("A");
  ws.redo(u1);
  expect(titleOf(ws, id)).toBe("Typed");
});

it("round 18: Redo of an undone delete moves it to the trash; undoing that brings it back with no copy left", () => {
  const ws = store();
  const id = ws.run({ kind: "createTask", task: task("Gone") }).taskId!;
  const del = ws.run({ kind: "deleteTask", id });
  const u = wid();
  ws.restore(del.undo, u);
  expect(titleOf(ws, id)).toBe("Gone");
  // The task the undo put back is the live one: not listed.
  expect(ws.trash().items).toEqual([]);
  const redone = ws.redo(u);
  expect(titleOf(ws, id)).toBeUndefined();
  expect(ws.docs.inTrash(id)).toBe(true);
  ws.restore(redone.undo, wid());
  expect(titleOf(ws, id)).toBe("Gone");
  expect(ws.docs.inTrash(id)).toBe(false);
});

it("round 18: Redo of an undone tag rename renames it on its tasks again; Restore of the replaced tag does too", () => {
  const ws = store();
  const tag = ws.tag({ kind: "create", name: "alpha", color: "var(--ansi-2)" }).id!;
  const id = ws.run({ kind: "createTask", task: task("T", { tags: ["alpha"] }) }).taskId!;
  const renamed = ws.tag({ kind: "update", id: tag, name: "beta" });
  const u = wid();
  ws.restore(renamed.undo, u);
  expect(ws.snapshot().tasks[0]!.tags).toEqual(["alpha"]);
  const redone = ws.redo(u);
  expect(ws.snapshot().tasks[0]!.tags).toEqual(["beta"]);
  ws.restore(redone.undo, wid());
  expect(ws.snapshot().tasks[0]!.tags).toEqual(["alpha"]);
  // From the list instead: the tag's replaced version (beta), retagging the task.
  const replaced = ws.trash().items.find((x) => x.table === "tags" && x.name === "beta")!;
  ws.untrash([{ table: "tags", id: tag, seq: replaced.seq }]);
  expect(ws.docs.get<{ name: string }>("tags", tag)?.name).toBe("beta");
  expect(ws.docs.get<{ tags: string[] }>("tasks", id)?.tags).toEqual(["beta"]);
});

it("round 18: Restore of a replaced task drops a tag and project gone since, and is undone like any write", () => {
  const ws = store();
  const tag = ws.tag({ kind: "create", name: "alpha", color: "var(--ansi-2)" }).id!;
  const id = ws.run({ kind: "createTask", task: task("T") }).taskId!;
  const tagged = ws.run({ kind: "updateTask", id, patch: { title: "Typed", tags: ["alpha"] } });
  ws.restore(tagged.undo, wid());
  ws.tag({ kind: "remove", id: tag });
  const seq = ws.trash().items.find((x) => x.kind === "replaced")!.seq;
  const put = ws.untrash([{ table: "tasks", id, seq }]);
  expect(ws.docs.get<{ title: string; tags: string[] }>("tasks", id)).toMatchObject({
    title: "Typed",
    tags: [],
  });
  ws.restore(put.undo, wid());
  expect(titleOf(ws, id)).toBe("T");
});

it("round 18, 3: migration 11 keeps a v10 copy's valid tag ids", () => {
  const { bb } = createFakePluginHost({ pluginId: "scott-workspace-test" });
  const db = bb.storage.database();
  bb.storage.migrate(db, MIGRATIONS.slice(0, 11));
  const put = db.prepare(
    "INSERT INTO documents (id, tbl, doc, created_at, rev) VALUES (?, 'tags', ?, ?, 1)",
  );
  const tagDoc = (name: string) => JSON.stringify({ name, color: "var(--ansi-2)", order: 0 });
  // Tag 1 was "alpha" when its task was trashed and is "beta" now; tag 2 took the name "alpha".
  put.run("g_00000000000000000001", tagDoc("beta"), 1);
  put.run("g_00000000000000000002", tagDoc("alpha"), 2);
  const doc = (tags: string[]) =>
    JSON.stringify({ ...task("T", { tags }), num: 1, checklist: [], createdAt: 1, updatedAt: 1 });
  const trash = db.prepare(
    "INSERT INTO trash_items (id, tbl, doc, tag_ids, trashed_at) VALUES (?, 'tasks', ?, ?, 1)",
  );
  trash.run("t_00000000000000000001", doc(["alpha"]), '["g_00000000000000000001"]');
  // One id names a tag that's gone everywhere: round 19 keeps the valid one and leaves the missing one out, never
  // relinking "alpha" to the tag that took the name.
  trash.run(
    "t_00000000000000000002",
    doc(["alpha", "gamma"]),
    '["g_00000000000000000001","g_00000000000000000009"]',
  );
  plugin(bb);
  const ws = createWorkspace(db);
  expect(ws.docs.trashed("t_00000000000000000001")?.tagIds).toEqual(["g_00000000000000000001"]);
  expect(ws.docs.trashed("t_00000000000000000002")?.tagIds).toEqual(["g_00000000000000000001"]);
  ws.untrash([{ table: "tasks", id: "t_00000000000000000001" }]);
  expect(ws.docs.get<{ tags: string[] }>("tasks", "t_00000000000000000001")?.tags).toEqual([
    "beta",
  ]);
  expect(db.prepare("SELECT 1 FROM sqlite_master WHERE name = 'm12_keep'").get()).toBeUndefined();
});

it("round 18, 3: migration 12 on a store already at 11 changes no document and no copy", () => {
  const { bb } = createFakePluginHost({ pluginId: "scott-workspace-test" });
  const db = bb.storage.database();
  bb.storage.migrate(db, MIGRATIONS.slice(0, 12));
  db.prepare(
    "INSERT INTO documents (id, tbl, doc, created_at, rev) VALUES ('g_00000000000000000001', 'tags', ?, 1, 1)",
  ).run(JSON.stringify({ name: "beta", color: "var(--ansi-2)", order: 0 }));
  db.prepare(
    "INSERT INTO trash_items (id, tbl, doc, tag_ids, trashed_at) VALUES ('t_00000000000000000001', 'tasks', ?, '[\"g_00000000000000000001\"]', 1)",
  ).run(JSON.stringify({ ...task("T", { tags: ["alpha"] }), num: 1 }));
  const rows = () => db.prepare("SELECT seq, id, tbl, doc, tag_ids FROM trash_items").all();
  const docs = () => db.prepare("SELECT * FROM documents").all();
  const [was, wasDocs] = [rows(), docs()];
  plugin(bb);
  expect([rows(), docs()]).toEqual([was, wasDocs]);
  expect(db.prepare("SELECT kind FROM trash_items").all()).toEqual([{ kind: "trashed" }]);
});
