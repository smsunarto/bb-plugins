// BBP-250 round 17, the server: an undo answers what it wrote over (Redo), and a reply kept before that replays; the
// upgrade of a trash from before migration 10 keeps a task's tags, a tag trashed beside it and their order included
// (migration 11), a Restore from before the upgrade takes the copy trashed then, and migration 10 looks tags up by
// index (beforeMigrations), not once per row.
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { expect, it } from "vitest";
import { beforeMigrations, MIGRATIONS } from "./docs";
import plugin, { createWorkspace } from "./server";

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
const stored = (title: string, extra: object = {}) =>
  JSON.stringify({ ...task(title, extra), num: 1, checklist: [], createdAt: 1, updatedAt: 1 });

/** A store at migration 9 (before trash_items), as round 15's server left it. */
function before10() {
  const { bb, harness } = createFakePluginHost({ pluginId: "scott-workspace-test" });
  const db = bb.storage.database();
  bb.storage.migrate(db, MIGRATIONS.slice(0, 10));
  return { bb, harness, db };
}
const tagDoc = (name: string) => JSON.stringify({ name, color: "var(--ansi-2)", order: 0 });

it("round 17, Redo: an undo keeps what it wrote over, and Redo puts the action back", () => {
  const { bb } = createFakePluginHost({ pluginId: "scott-workspace-test" });
  const db = bb.storage.database();
  bb.storage.migrate(db, MIGRATIONS);
  const ws = createWorkspace(db);
  const id = ws.run({ kind: "createTask", task: task("A") }).taskId!;
  const renamed = ws.run({ kind: "updateTask", id, patch: { title: "Typed" } });
  const u1 = `wr_${ws.snapshot().revision}_00000000000000000001`;
  ws.restore(renamed.undo, u1);
  expect(ws.snapshot().tasks[0]!.title).toBe("A");
  const redone = ws.redo(u1, `wr_${ws.snapshot().revision}_00000000000000000002`);
  expect(ws.snapshot().tasks[0]!.title).toBe("Typed");
  // Undo of the Redo, and Redo again.
  const u2 = `wr_${ws.snapshot().revision}_00000000000000000003`;
  ws.restore(redone.undo, u2);
  expect(ws.snapshot().tasks[0]!.title).toBe("A");
  ws.redo(u2);
  expect(ws.snapshot().tasks[0]!.title).toBe("Typed");
});

it("round 17, Redo: a restore reply kept before Redo (no `undo`) replays through the contract", async () => {
  const { bb, harness } = createFakePluginHost({ pluginId: "scott-workspace-test" });
  plugin(bb);
  const db = bb.storage.database();
  const ws = createWorkspace(db);
  const made = ws.run({ kind: "createTask", task: task("A") });
  const change = ws.run({ kind: "setPriority", ids: [made.taskId!], priority: 3 });
  const wid = `wr_${ws.snapshot().revision}_00000000000000000002`;
  ws.restore(change.undo, wid);
  db.prepare("UPDATE writes SET result = json_remove(result, '$.undo') WHERE wid = ?").run(wid);
  const replayed = (await harness.callRpc("restore", { entries: change.undo, wid })) as object;
  expect(replayed).not.toHaveProperty("undo");
  expect(replayed).toHaveProperty("revs");
});

it("round 17, #4: a task trashed with its tag before the upgrade comes back linked, its tags in their order", () => {
  const { bb, db } = before10();
  const put = db.prepare(
    "INSERT INTO documents (id, tbl, doc, created_at, rev) VALUES (?, 'tags', ?, ?, 1)",
  );
  // Live tags whose store order is the reverse of the task's.
  put.run("g_00000000000000000003", tagDoc("home"), 1);
  put.run("g_00000000000000000002", tagDoc("work"), 2);
  const trash = db.prepare("INSERT INTO trash (id, tbl, doc, trashed_at) VALUES (?, ?, ?, ?)");
  trash.run("g_00000000000000000001", "tags", tagDoc("team"), 1);
  trash.run(
    "t_00000000000000000001",
    "tasks",
    stored("Old", { tags: ["work", "team", "home"] }),
    2,
  );
  bb.storage.migrate(db, MIGRATIONS);
  const ws = createWorkspace(db);
  expect(ws.docs.trashed("t_00000000000000000001")?.tagIds).toEqual([
    "g_00000000000000000002",
    "g_00000000000000000001",
    "g_00000000000000000003",
  ]);
  ws.untrash([
    { table: "tasks", id: "t_00000000000000000001" },
    { table: "tags", id: "g_00000000000000000001" },
  ]);
  expect(ws.snapshot().tasks[0]!.tags).toEqual(["work", "team", "home"]);
  expect(ws.docs.recentTrash(10)).toEqual([]);
});

it("round 17, #5: a Restore from before the upgrade, naming only the id, takes the copy trashed then", () => {
  const { bb, db } = before10();
  db.prepare("INSERT INTO trash (id, tbl, doc, trashed_at) VALUES (?, 'tasks', ?, 1)").run(
    "t_00000000000000000001",
    stored("Original A", { notes: "first copy" }),
  );
  bb.storage.migrate(db, MIGRATIONS);
  const ws = createWorkspace(db);
  // A second copy under that id, trashed after the upgrade (a collision from before it).
  ws.docs.transaction(() => {
    ws.docs.insert(
      "tasks",
      JSON.parse(stored("B", { notes: "second copy" })),
      "t_00000000000000000001",
    );
    ws.docs.trash("tasks", "t_00000000000000000001", []);
  });
  ws.untrash([{ table: "tasks", id: "t_00000000000000000001" }]);
  expect(ws.snapshot().tasks.map((t) => t.notes)).toEqual(["first copy"]);
  expect(ws.docs.recentTrash(10).map((r) => r.name)).toEqual(["B"]);
});

it("round 17, #11: migration 10 looks a trashed task's tags up by index, not once per row", () => {
  const { bb, db } = before10();
  const put = db.prepare(
    "INSERT INTO documents (id, tbl, doc, created_at, rev) VALUES (?, 'tags', ?, ?, 1)",
  );
  for (let i = 0; i < 254; i++) put.run(`g_${String(i).padStart(20, "0")}`, tagDoc(`tag${i}`), i);
  const trash = db.prepare(
    "INSERT INTO trash (id, tbl, doc, trashed_at) VALUES (?, 'tasks', ?, ?)",
  );
  for (let i = 0; i < 400; i++)
    trash.run(`t_${String(i).padStart(20, "0")}`, stored(`T${i}`, { notes: "n".repeat(8192) }), i);
  beforeMigrations(db);
  const insert = MIGRATIONS[10]!
    .split("INSERT INTO trash_items")[1]!
    .split("DROP TABLE trash;")[0]!;
  db.exec(MIGRATIONS[10]!.split("INSERT INTO trash_items")[0]!);
  const plan = (
    db.prepare(`EXPLAIN QUERY PLAN INSERT INTO trash_items${insert}`).all() as { detail: string }[]
  ).map((r) => r.detail);
  expect(plan.some((d) => d.includes("USING INDEX documents_tag_names"))).toBe(true);
  db.exec("DROP TABLE trash_items");
  // And the upgrade runs to the end, every row kept.
  bb.storage.migrate(db, MIGRATIONS);
  expect(createWorkspace(db).docs.searchTrash({ limit: 1000 }).items).toHaveLength(400);
});

it("round 17, #11: beforeMigrations does nothing on a new store or one past migration 10", () => {
  const fresh = createFakePluginHost({ pluginId: "scott-workspace-test" }).bb.storage.database();
  beforeMigrations(fresh);
  const { bb } = createFakePluginHost({ pluginId: "scott-workspace-test" });
  const db = bb.storage.database();
  bb.storage.migrate(db, MIGRATIONS);
  beforeMigrations(db);
  bb.storage.migrate(db, MIGRATIONS);
  expect(createWorkspace(db).snapshot().tasks).toEqual([]);
});

it("round 17, #7: the trash search pages through every copy and matches words and numbers", () => {
  const { bb } = createFakePluginHost({ pluginId: "scott-workspace-test" });
  const db = bb.storage.database();
  bb.storage.migrate(db, MIGRATIONS);
  const ws = createWorkspace(db);
  for (let i = 1; i <= 25; i++)
    ws.restore(ws.run({ kind: "createTask", task: task(`Item ${i} of the plan`) }).undo);
  const first = ws.docs.searchTrash({ limit: 20 });
  expect([first.items.length, first.more]).toEqual([20, true]);
  const rest = ws.docs.searchTrash({ limit: 20, before: first.items.at(-1)!.seq });
  expect([rest.items.length, rest.more]).toEqual([5, false]);
  expect(ws.docs.searchTrash({ q: "WS-2", limit: 20 }).items.map((r) => r.num)).toEqual([2]);
  expect(ws.docs.searchTrash({ q: "plan 25", limit: 20 }).items.map((r) => r.num)).toEqual([25]);
  expect(ws.docs.searchTrash({ q: "nothing like it", limit: 20 }).items).toEqual([]);
});
