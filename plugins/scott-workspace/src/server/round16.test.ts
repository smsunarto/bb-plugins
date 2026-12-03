// BBP-250 round 16, the server's trash: it never loses a copy (an id in the trash is taken; a second copy under one id
// gets a row of its own; a Restore that can't put a copy back under its id refuses and keeps it), Restore links tags by
// id and puts projects and tags back before tasks, reads the tags table at most once and never for an untagged task,
// and a restore reply kept before undo trashed anything still replays through the contract.
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { expect, it, vi } from "vitest";
import { MIGRATIONS } from "./docs";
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

function workspace() {
  const { bb } = createFakePluginHost({ pluginId: "scott-workspace-test" });
  const db = bb.storage.database();
  bb.storage.migrate(db, MIGRATIONS);
  return createWorkspace(db);
}

const ID = "t_00000000000000000001";

it("round 16, fix 2: a create naming an id in the trash is refused, and the trashed copy restores as it was", () => {
  const ws = workspace();
  const made = ws.run({ kind: "createTask", id: ID, task: task("original", { notes: "first" }) });
  const { trashed } = ws.restore(made.undo);
  expect(() =>
    ws.run({ kind: "createTask", id: ID, task: task("replacement", { notes: "second" }) }),
  ).toThrow("A task with that id is in the trash");
  ws.untrash(trashed!);
  expect(ws.snapshot().tasks.map((t) => t.notes)).toEqual(["first"]);
  expect(ws.docs.inTrash(ID)).toBe(false);
});

it("round 16, fix 2: two copies trashed under one id both stay; a Restore that can't put one back refuses and keeps it", () => {
  const ws = workspace();
  // No write the page makes can trash a second copy under an id whose first is still there (a create naming it is
  // refused); the store does it directly here, as a collision would.
  const first = ws.run({ kind: "createTask", id: ID, task: task("one", { notes: "first copy" }) });
  const a = ws.restore(first.undo).trashed!;
  const doc = { ...ws.docs.trashed<object>(ID)!.fields, notes: "second copy" };
  const seq = ws.docs.transaction(() => {
    ws.docs.insert("tasks", doc, ID);
    return ws.docs.trash("tasks", ID, [])!;
  });
  const b = [{ table: "tasks" as const, id: ID, seq }];
  // Both copies are in the trash, each in a row of its own.
  expect(ws.docs.trashed<{ notes: string }>(ID, b[0]!.seq)?.fields.notes).toBe("second copy");
  expect(ws.docs.trashed<{ notes: string }>(ID, a[0]!.seq)?.fields.notes).toBe("first copy");
  ws.untrash(a);
  expect(ws.snapshot().tasks.map((t) => t.notes)).toEqual(["first copy"]);
  // The other copy can't go back under the id the first holds now: refused, and it stays in the trash.
  expect(() => ws.untrash(b)).toThrow("Can't restore");
  expect(ws.docs.trashed<{ notes: string }>(ID, b[0]!.seq)?.fields.notes).toBe("second copy");
  expect(ws.snapshot().tasks.map((t) => t.notes)).toEqual(["first copy"]);
  // Restoring a copy that's already back is a no-op, not a refusal.
  expect(ws.untrash(a).undo).toEqual([]);
});

for (const reuse of [false, true])
  it(`round 16, fix 4: a tag renamed while its task is in the trash stays linked (old name reused: ${reuse})`, () => {
    const ws = workspace();
    const tag = ws.tag({ kind: "create", name: "original", color: "var(--ansi-2)" }).id!;
    const a = ws.run({ kind: "createTask", task: task("A", { tags: ["original"] }) });
    const { trashed } = ws.restore(a.undo);
    ws.tag({ kind: "update", id: tag, name: "renamed" });
    if (reuse) ws.tag({ kind: "create", name: "original", color: "var(--ansi-1)" });
    ws.untrash(trashed!);
    expect(ws.snapshot().tasks[0]!.tags).toEqual(["renamed"]);
  });

it("round 16, fix 4: a task and the tag it names, trashed by one undo, come back linked", () => {
  const ws = workspace();
  const tag = ws.tag({ kind: "create", name: "team", color: "var(--ansi-2)" });
  const t = ws.run({ kind: "createTask", task: task("A", { tags: ["team"] }) });
  // The task first, then the tag: each undo trashes one, and Restore takes them in either order.
  const x = ws.restore(t.undo).trashed!;
  const y = ws.restore(tag.undo).trashed!;
  ws.untrash([...x, ...y]);
  expect(ws.snapshot().tasks[0]!.tags).toEqual(["team"]);
});

for (const taskFirst of [true, false])
  it(`round 16, fix 4: a batch Restore puts projects back before tasks (task listed first: ${taskFirst})`, () => {
    const ws = workspace();
    const p = ws.project({ kind: "create", name: "My project", color: "var(--ansi-1)" });
    const a = ws.run({ kind: "createTask", task: task("A", { project: p.id }) });
    const x = ws.restore(a.undo).trashed!,
      y = ws.restore(p.undo).trashed!;
    ws.untrash(taskFirst ? [...x, ...y] : [...y, ...x]);
    expect(ws.snapshot().projects[0]!._id).toBe(p.id);
    expect(ws.snapshot().tasks[0]!.project).toBe(p.id);
  });

it("round 16, fix 6: Restore reads no tags for untagged tasks, and reads them once for a batch of tagged ones", () => {
  const ws = workspace();
  ws.tag({ kind: "create", name: "team", color: "var(--ansi-2)" });
  const untagged = ws.batch(
    Array.from({ length: 5 }, (_, i) => ({ kind: "createTask" as const, task: task(`u${i}`) })),
  );
  const tagged = ws.batch(
    Array.from({ length: 5 }, (_, i) => ({
      kind: "createTask" as const,
      task: task(`t${i}`, { tags: ["team"] }),
    })),
  );
  const u = ws.restore(untagged.undo).trashed!;
  const t = ws.restore(tagged.undo).trashed!;
  const all = vi.spyOn(ws.docs, "all");
  const tagReads = () => all.mock.calls.filter(([table]) => table === "tags").length;
  ws.untrash(u);
  expect(tagReads()).toBe(0);
  ws.untrash(t);
  expect(tagReads()).toBe(1);
  expect(ws.snapshot().tasks.filter((x) => x.tags.includes("team"))).toHaveLength(5);
});

it("round 16, fix 5: a restore reply kept before undo trashed anything replays through the contract", async () => {
  const { bb, harness } = createFakePluginHost({ pluginId: "scott-workspace-test" });
  plugin(bb);
  const db = bb.storage.database();
  const ws = createWorkspace(db);
  const made = ws.run({ kind: "createTask", task: task("A") });
  const change = ws.run({ kind: "setPriority", ids: [made.taskId!], priority: 3 });
  const wid = `wr_${ws.snapshot().revision}_00000000000000000001`;
  ws.restore(change.undo, wid);
  // As round 14's server kept it: no `trashed`.
  db.prepare("UPDATE writes SET result = json_remove(result, '$.trashed') WHERE wid = ?").run(wid);
  const replayed = (await harness.callRpc("restore", { entries: change.undo, wid })) as object;
  expect(replayed).not.toHaveProperty("trashed");
  expect(replayed).toHaveProperty("revs");
});

it("round 16, fix 3: the trash lists its latest copies, newest first, through the contract", async () => {
  const { bb, harness } = createFakePluginHost({ pluginId: "scott-workspace-test" });
  plugin(bb);
  const ws = createWorkspace(bb.storage.database());
  const a = ws.run({ kind: "createTask", task: task("First task") });
  const tag = ws.tag({ kind: "create", name: "team", color: "var(--ansi-2)" });
  ws.restore(a.undo);
  ws.restore(tag.undo);
  const { items } = (await harness.callRpc("trash", null)) as {
    items: { table: string; name: string; num: number | null }[];
  };
  expect(items.map((i) => [i.table, i.name, i.num])).toEqual([
    ["tags", "team", null],
    ["tasks", "First task", 1],
  ]);
});

it("round 16, migration 10: trashed copies from before keep every field, and name their tags by id", () => {
  const { bb } = createFakePluginHost({ pluginId: "scott-workspace-test" });
  const db = bb.storage.database();
  bb.storage.migrate(db, MIGRATIONS.slice(0, 10));
  const before = createWorkspace(db);
  const tag = before.tag({ kind: "create", name: "team", color: "var(--ansi-2)" }).id!;
  const doc = JSON.stringify({
    ...task("Old", { tags: ["team", "gone"] }),
    num: 1,
    checklist: [],
    createdAt: 1,
    updatedAt: 1,
  });
  db.prepare("INSERT INTO trash (id, tbl, doc, trashed_at) VALUES (?, 'tasks', ?, 1)").run(ID, doc);
  bb.storage.migrate(db, MIGRATIONS);
  const ws = createWorkspace(db);
  expect(ws.docs.trashed(ID)?.tagIds).toEqual([tag]);
  ws.tag({ kind: "update", id: tag, name: "crew" });
  ws.untrash([{ table: "tasks", id: ID }]);
  const back = ws.snapshot().tasks[0]!;
  expect([back.title, back.notes, back.tags]).toEqual(["Old", "kept", ["crew"]]);
});
