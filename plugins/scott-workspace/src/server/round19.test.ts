// BBP-250 round 19, the server: Redo links a task's tags by the ids its copy kept, never by name, and refuses (keeping
// the copy) when one is gone (#2). Before migration 11, each tag id migration 10 recorded is kept one by one; a missing
// one is left out rather than relinked by name to a different tag (#3).
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { expect, it } from "vitest";
import { keptTagIds, MIGRATIONS } from "./docs";
import plugin, { createWorkspace } from "./server";
import { REDO_CHANGED } from "./undo";

const task = (title: string, tags: string[] = []) => ({
  title,
  notes: "kept",
  tags,
  priority: 0,
  status: "todo" as const,
  length: 60,
  link: "",
});
let n = 0;
const wid = () => `wr_1_${String(++n).padStart(20, "0")}`;
function store() {
  const { bb } = createFakePluginHost({ pluginId: "scott-workspace-test" });
  const db = bb.storage.database();
  bb.storage.migrate(db, MIGRATIONS);
  return createWorkspace(db);
}
const color = "var(--ansi-1)";
const tagsOf = (ws: ReturnType<typeof store>, id: string) =>
  ws.docs.get<{ tags: string[] }>("tasks", id)?.tags;

for (const reuse of [false, true])
  it(`round 19, #2: Redo of a tag assignment follows the tag's rename${reuse ? ", not a new tag with its old name" : ""}`, () => {
    const ws = store();
    const a = ws.tag({ kind: "create", name: "alpha", color }).id!;
    const id = ws.run({ kind: "createTask", task: task("T") }).taskId!;
    const assign = ws.run({ kind: "updateTask", id, patch: { tags: ["alpha"] } });
    const u = wid();
    ws.restore(assign.undo, u);
    ws.tag({ kind: "update", id: a, name: "beta" });
    if (reuse) ws.tag({ kind: "create", name: "alpha", color });
    ws.redo(u);
    expect(tagsOf(ws, id)).toEqual(["beta"]);
  });

it("round 19, #2: Redo refuses when a tag it links is gone, and keeps the copy", () => {
  const ws = store();
  const a = ws.tag({ kind: "create", name: "alpha", color }).id!;
  const id = ws.run({ kind: "createTask", task: task("T") }).taskId!;
  const assign = ws.run({ kind: "updateTask", id, patch: { title: "Typed", tags: ["alpha"] } });
  const u = wid();
  ws.restore(assign.undo, u);
  ws.tag({ kind: "remove", id: a });
  ws.tag({ kind: "create", name: "alpha", color });
  expect(() => ws.redo(u, wid())).toThrow(REDO_CHANGED);
  expect(ws.docs.keptBy(u)).toHaveLength(1);
  expect(ws.docs.get<{ title: string }>("tasks", id)?.title).toBe("T");
});

it("round 19, #2: Redo of an undone create links its tags by id too, and refuses when one is gone", () => {
  const ws = store();
  const a = ws.tag({ kind: "create", name: "alpha", color }).id!;
  const b = ws.tag({ kind: "create", name: "bravo", color }).id!;
  const made = ws.run({ kind: "createTask", task: task("T", ["alpha", "bravo"]) });
  const u = wid();
  ws.restore(made.undo, u);
  ws.tag({ kind: "update", id: a, name: "renamed" });
  ws.tag({ kind: "create", name: "alpha", color });
  ws.redo(u);
  expect(tagsOf(ws, made.taskId!)).toEqual(["renamed", "bravo"]);
  // Once more, with bravo gone.
  const u2 = wid();
  const again = ws.run({ kind: "createTask", task: task("U", ["bravo"]) });
  ws.restore(again.undo, u2);
  ws.tag({ kind: "remove", id: b });
  expect(() => ws.redo(u2, wid())).toThrow(REDO_CHANGED);
  expect(ws.docs.keptBy(u2)).toHaveLength(1);
});

const tagDoc = (name: string) => JSON.stringify({ name, color, order: 0 });
const stored = (tags: string[]) =>
  JSON.stringify({ ...task("T", tags), num: 1, checklist: [], createdAt: 1, updatedAt: 1 });

/** A store at migration 10 with tags (id, name) live and copies (task names, tag ids) trashed, then upgraded. */
function upgraded(
  live: [string, string][],
  copies: [string[], string[]][],
  trashedTags: [string, string][] = [],
) {
  const { bb } = createFakePluginHost({ pluginId: "scott-workspace-test" });
  const db = bb.storage.database();
  bb.storage.migrate(db, MIGRATIONS.slice(0, 11));
  for (const [id, name] of live)
    db.prepare(
      "INSERT INTO documents (id, tbl, doc, created_at, rev) VALUES (?, 'tags', ?, 1, 1)",
    ).run(id, tagDoc(name));
  for (const [id, name] of trashedTags)
    db.prepare("INSERT INTO trash_items (id, tbl, doc, trashed_at) VALUES (?, 'tags', ?, 1)").run(
      id,
      tagDoc(name),
    );
  copies.forEach(([names, ids], i) =>
    db
      .prepare(
        "INSERT INTO trash_items (id, tbl, doc, tag_ids, trashed_at) VALUES (?, 'tasks', ?, ?, 2)",
      )
      .run(`t_0000000000000000000${i + 1}`, stored(names), JSON.stringify(ids)),
  );
  plugin(bb);
  const ws = createWorkspace(db);
  return copies.map((_, i) => ws.docs.trashed(`t_0000000000000000000${i + 1}`)?.tagIds);
}
const g = (i: number) => `g_0000000000000000000${i}`;

it("round 19, #3: every valid id is kept; a missing one is left out, even when a tag has its name now", () => {
  // aaa (g1) renamed bbb; ccc (g2) deleted; a new aaa (g3) and ccc (g4) took the old names.
  expect(
    upgraded(
      [
        [g(1), "bbb"],
        [g(3), "aaa"],
        [g(4), "ccc"],
      ],
      [
        [
          ["aaa", "ccc"],
          [g(1), g(2)],
        ],
        [["aaa"], [g(1)]],
        [["ccc"], [g(2)]],
      ],
    ),
  ).toEqual([[g(1)], [g(1)], []]);
});

it("round 19, #3: a list migration 10 cut short links a tag trashed beside the task, never a new live one", () => {
  // work (g2) and home (g3) live; team (g1) in the trash; a new live "late" (g5) took a name migration 10 had no tag for.
  expect(
    upgraded(
      [
        [g(3), "home"],
        [g(2), "work"],
        [g(5), "late"],
      ],
      [
        [
          ["work", "team", "home", "late"],
          [g(2), g(3)],
        ],
      ],
      [[g(1), "team"]],
    ),
  ).toEqual([[g(2), g(1), g(3)]]);
});

it("round 19, #3: keptTagIds keeps order and drops duplicates", () => {
  const tags = [
    { id: g(1), name: "a", gone: 0 },
    { id: g(2), name: "b", gone: 0 },
  ];
  expect(keptTagIds(["a", "b"], [g(2), g(1)], tags)).toEqual([g(2), g(1)]);
  expect(keptTagIds(["a", "a"], [g(1), g(1)], tags)).toEqual([g(1)]);
  expect(keptTagIds([], [], tags)).toEqual([]);
});
