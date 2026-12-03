// BBP-250 round 19, the server: Redo links a task's tags by the ids its copy kept, never by name, and refuses (keeping
// the copy) when one is gone (#2). Before migration 11, each tag id migration 10 recorded is kept one by one; a missing
// one is left out rather than relinked by name to a different tag (#3). Round 20 (#3): a name migration 10 recorded no
// id for links only the one tag that held it when the task was trashed, by revision, never the first by id.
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

/**
 * A store at migration 10 with tags (id, name, made at, last revision) live and copies (task names, tag ids) trashed, then
 * upgraded. Copy i was trashed at revision 10 + i; a trashed tag (id, name, trashed at revision) after them, at 20.
 */
function upgradedStore(
  live: [string, string, number?, number?][],
  copies: [string[], string[]][],
  trashedTags: [string, string, number?][] = [],
) {
  const { bb } = createFakePluginHost({ pluginId: "scott-workspace-test" });
  const db = bb.storage.database();
  bb.storage.migrate(db, MIGRATIONS.slice(0, 11));
  const tomb = db.prepare(
    "INSERT OR REPLACE INTO tombstones (id, tbl, rev, created_at) VALUES (?, ?, ?, ?)",
  );
  for (const [id, name, made = 1, rev = made] of live)
    db.prepare(
      "INSERT INTO documents (id, tbl, doc, created_at, rev) VALUES (?, 'tags', ?, ?, ?)",
    ).run(id, tagDoc(name), made, rev);
  for (const [id, name, gone = 20] of trashedTags) {
    db.prepare("INSERT INTO trash_items (id, tbl, doc, trashed_at) VALUES (?, 'tags', ?, ?)").run(
      id,
      tagDoc(name),
      gone,
    );
    tomb.run(id, "tags", gone, gone);
  }
  copies.forEach(([names, ids], i) => {
    const id = `t_0000000000000000000${i + 1}`;
    db.prepare(
      "INSERT INTO trash_items (id, tbl, doc, tag_ids, trashed_at) VALUES (?, 'tasks', ?, ?, ?)",
    ).run(id, stored(names), JSON.stringify(ids), 10 + i);
    tomb.run(id, "tasks", 10 + i, 10 + i);
  });
  plugin(bb);
  return createWorkspace(db);
}
const upgraded = (...args: Parameters<typeof upgradedStore>) => {
  const ws = upgradedStore(...args);
  return args[1].map((_, i) => ws.docs.trashed(`t_0000000000000000000${i + 1}`)?.tagIds);
};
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
        [g(5), "late", 30],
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
    { id: g(1), name: "a", gone: 0, rev: 1, at: 1 },
    { id: g(2), name: "b", gone: 0, rev: 1, at: 1 },
  ];
  expect(keptTagIds(["a", "b"], [g(2), g(1)], tags)).toEqual([g(2), g(1)]);
  expect(keptTagIds(["a", "a"], [g(1), g(1)], tags)).toEqual([g(1)]);
  expect(keptTagIds([], [], tags)).toEqual([]);
});

// Round 20, #3, the reviewer's repros: the copy's alpha has no recorded id (migration 10 found no live alpha).
it("round 20, #3: a tag trashed after the task and restored before the upgrade links back", () => {
  // alpha (g1) made at 1, trashed after the task (10) and restored at 15: its revision moved, its making didn't.
  expect(
    upgraded(
      [
        [g(1), "alpha", 1, 15],
        [g(2), "beta"],
      ],
      [[["alpha", "beta"], [g(2)]]],
    ),
  ).toEqual([[g(1), g(2)]]);
});

for (const order of ["earlier id first", "later id first"] as const)
  it(`round 20, #3: of two trashed tags named alpha, the one trashed after the task links (${order})`, () => {
    // The earlier alpha went at 5, before the task (10); the later one held the name until 12. Ids decide nothing.
    const [earlier, later] = order === "earlier id first" ? [g(1), g(2)] : [g(2), g(1)];
    const ws = upgradedStore(
      [],
      [[["alpha"], []]],
      [
        [earlier, "alpha", 5],
        [later, "alpha", 12],
      ],
    );
    const id = "t_00000000000000000001";
    expect(ws.docs.trashed(id)?.tagIds).toEqual([later]);
    const kept = ws.docs.searchTrash({ limit: 20 }).items;
    ws.untrash(
      ["alpha", "T"].map((name) => {
        const x = kept.find((k) => k.name === name && (name === "T" || k.id === later))!;
        return { table: x.table, id: x.id, seq: x.seq };
      }),
    );
    expect(ws.docs.get<{ tags: string[] }>("tasks", id)?.tags).toEqual(["alpha"]);
  });

it("round 20, #3: a name two tags could have held, or only one made after the task, is left out", () => {
  expect(
    upgraded(
      [[g(5), "late", 30]],
      [
        [["alpha"], []],
        [["late"], []],
      ],
      [
        [g(1), "alpha", 12],
        [g(2), "alpha", 14],
      ],
    ),
  ).toEqual([[], []]);
});

it("round 20, #3: one tag trashed twice (two trash rows, one id) is one candidate, not two", () => {
  expect(
    upgraded(
      [],
      [[["alpha"], []]],
      [
        [g(1), "alpha", 12],
        [g(1), "alpha", 14],
      ],
    ),
  ).toEqual([[g(1)]]);
});
