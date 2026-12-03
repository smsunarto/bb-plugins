// BBP-250's migrations on a store written before them: every task gets field versions named after its row revision,
// and the project and tag index holds what existing tasks name, so undo's checks see them.
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { expect, it } from "vitest";
import { Docs, MIGRATIONS, WRITES_KEPT } from "./docs";
import { createWorkspace } from "./server";

/** The migrations that shipped before BBP-250. */
const BEFORE = 3;

it("upgrades a store written before versions", () => {
  const { bb } = createFakePluginHost({ pluginId: "scott-workspace-test" });
  const db = bb.storage.database();
  bb.storage.migrate(db, MIGRATIONS.slice(0, BEFORE));
  const task = (title: string, extra: object = {}) =>
    JSON.stringify({
      num: 1,
      title,
      notes: "",
      status: "todo",
      priority: 0,
      tags: [],
      length: 60,
      link: "",
      checklist: [],
      createdAt: 1,
      updatedAt: 1,
      ...extra,
    });
  const put = db.prepare(
    "INSERT INTO documents (id, tbl, doc, created_at, num, rev) VALUES (?, 'tasks', ?, ?, 1, ?)",
  );
  put.run("t_00000000000000000001", task("Tagged", { tags: ["work", "home"] }), 1, 4);
  put.run(
    "t_00000000000000000002",
    task("In a project", { project: "p_00000000000000000001" }),
    2,
    0,
  );
  db.prepare("INSERT INTO counters (name, value) VALUES ('revision', 4), ('tasks', 1)").run();

  bb.storage.migrate(db, MIGRATIONS);
  const ws = createWorkspace(db);
  const v = Object.fromEntries(ws.snapshot().tasks.map((t) => [t._id, t._v]));
  expect(v).toEqual({
    t_00000000000000000001: { title: "r4", notes: "r4" },
    t_00000000000000000002: { title: "r0", notes: "r0" },
  });
  expect(ws.docs.anyTaskNames(new Set(), new Set(["work"]))).toBe(true);
  expect(ws.docs.anyTaskNames(new Set(), new Set(["unused"]))).toBe(false);
  expect(ws.docs.anyTaskNames(new Set(["p_00000000000000000001"]), new Set())).toBe(true);
  // A save typed over the backfilled version lands.
  ws.run({
    kind: "updateTask",
    id: "t_00000000000000000001",
    patch: { title: "Renamed" },
    from: { title: ["r4"] },
  });
  expect(ws.snapshot().tasks.find((t) => t._id === "t_00000000000000000001")?.title).toBe(
    "Renamed",
  );
});

it("doesn't rewrite a task's project and tag index when a write leaves them as they were (round 1, finding 10)", () => {
  const { bb } = createFakePluginHost({ pluginId: "scott-workspace-test" });
  const db = bb.storage.database();
  bb.storage.migrate(db, MIGRATIONS);
  const ws = createWorkspace(db);
  const id = ws.run({
    kind: "createTask",
    task: { title: "T", status: "todo", priority: 0, tags: ["a"], length: 60, notes: "", link: "" },
  }).taskId!;
  const v = ws.snapshot().tasks[0]!._v!.notes;
  db.exec(`CREATE TEMP TABLE ref_writes (n INTEGER);
    CREATE TEMP TRIGGER ref_deleted AFTER DELETE ON task_refs BEGIN INSERT INTO ref_writes VALUES (1); END;
    CREATE TEMP TRIGGER ref_added AFTER INSERT ON task_refs BEGIN INSERT INTO ref_writes VALUES (1); END;`);
  const writes = () =>
    (db.prepare("SELECT count(*) AS n FROM ref_writes").get() as { n: number }).n;
  ws.run({ kind: "updateTask", id, patch: { notes: "only notes" }, from: { notes: [v] } });
  expect(writes()).toBe(0);
  ws.run({ kind: "updateTask", id, patch: { tags: [] } });
  expect(writes()).toBeGreaterThan(0);
});

it("keeps the project and tag index in step with every task write", () => {
  const { bb } = createFakePluginHost({ pluginId: "scott-workspace-test" });
  const db = bb.storage.database();
  bb.storage.migrate(db, MIGRATIONS);
  const ws = createWorkspace(db);
  for (const name of ["a", "b"]) ws.tag({ kind: "create", name, color: "var(--ansi-4)" });
  const id = ws.run({
    kind: "createTask",
    task: { title: "T", status: "todo", priority: 0, tags: ["a"], length: 60, notes: "", link: "" },
  }).taskId!;
  const has = (tag: string) => ws.docs.anyTaskNames(new Set(), new Set([tag]));
  expect(has("a")).toBe(true);
  ws.run({ kind: "updateTask", id, patch: { tags: ["b"] } });
  expect([has("a"), has("b")]).toEqual([false, true]);
  const gone = ws.run({ kind: "deleteTask", id });
  expect(has("b")).toBe(false);
  ws.restore(gone.undo);
  expect(has("b")).toBe(true);
});

it("round 2, finding 4: a write id a v4 store kept beside a field can't stand for its version after migrating", () => {
  // The reviewer's repro, pinned to version 4 (migrations 0–4).
  const { bb } = createFakePluginHost({ pluginId: "review" });
  const db = bb.storage.database();
  bb.storage.migrate(db, MIGRATIONS.slice(0, 5));
  db.prepare(
    "INSERT INTO documents (id, tbl, doc, created_at, num, rev, title_ver, notes_ver) VALUES (?, 'tasks', ?, 100, 1, 6, ?, ?)",
  ).run(
    "t_00000000000000000001",
    JSON.stringify({ title: "Base", notes: "" }),
    "w_00000000000000000001",
    "r4",
  );
  db.prepare("INSERT INTO counters (name, value) VALUES ('revision', 6)").run();
  bb.storage.migrate(db, MIGRATIONS);
  const ws = createWorkspace(db);
  expect(
    db
      .prepare("SELECT title_wid, notes_wid FROM documents WHERE id = ?")
      .get("t_00000000000000000001"),
  ).toEqual({ title_wid: null, notes_wid: null });
  const save = (from: string) => () =>
    ws.run({
      kind: "updateTask",
      id: "t_00000000000000000001",
      patch: { title: "Mine" },
      from: { title: [from] },
    });
  // The old alias names no version. The id itself can't be used again either: migration 8 moved the revision past the
  // window, so an id from before reads as too old to tell whether it ran.
  expect(save("w_00000000000000000001")).toThrow(/changed in another window/);
  expect(() =>
    ws.run(
      { kind: "updateTask", id: "t_00000000000000000001", patch: { notes: "n" } },
      "w_00000000000000000001",
    ),
  ).toThrow(/no longer known/);
  expect(save("w_00000000000000000001")).toThrow(/changed in another window/);
  expect(save("r6")).not.toThrow();
});

it("round 2, finding 4: a write a version-5 store applied is refused on replay, not answered with a later revision", () => {
  const { bb } = createFakePluginHost({ pluginId: "review" });
  const db = bb.storage.database();
  bb.storage.migrate(db, MIGRATIONS.slice(0, 6));
  // As 8afd34c8a stored them: a task whose title names its writer beside its revision, and the write id with no result.
  const id = "t_00000000000000000005";
  const doc = {
    title: "Base",
    status: "todo",
    priority: 0,
    tags: [],
    length: 60,
    notes: "",
    link: "",
  };
  db.prepare(
    "INSERT INTO documents (id, tbl, doc, created_at, num, rev, title_rev, notes_rev, title_wid) VALUES (?, 'tasks', ?, 1, 1, 1, 1, 1, 'w_v5writer01')",
  ).run(id, JSON.stringify({ ...doc, num: 1, checklist: [], createdAt: 1, updatedAt: 1 }));
  db.prepare("INSERT INTO counters (name, value) VALUES ('revision', 1)").run();
  db.prepare("INSERT INTO writes (wid, rev) VALUES ('w_v5writer01', 1)").run();
  bb.storage.migrate(db, MIGRATIONS);
  const ws = createWorkspace(db);
  expect(db.prepare("SELECT title_wid FROM documents WHERE id = ?").get(id)).toEqual({
    title_wid: null,
  });
  expect(() =>
    ws.run(
      { kind: "updateTask", id, patch: { title: "Again" }, from: { title: ["r1"] } },
      "w_v5writer01",
    ),
  ).toThrow(/no longer known/);
});

it("round 2, finding 9: forgets write ids once they fall out of the window, however far each transaction moves the revision", () => {
  // The reviewer's repro; claimWrite now takes the result it keeps.
  const { bb } = createFakePluginHost({ pluginId: "review" });
  const db = bb.storage.database();
  bb.storage.migrate(db, MIGRATIONS);
  const docs = new Docs(db);
  docs.transaction(() => docs.setCounter("revision", 3));
  for (let n = 0; n < 26001; n++)
    docs.transaction(() => {
      docs.claimWrite("w_" + n.toString(16).padStart(20, "0"), {});
      docs.setCounter("revision", docs.revision() + 2);
    });
  const rev = docs.revision();
  expect(
    db.prepare("SELECT COUNT(*) AS n FROM writes WHERE rev < ?").get(rev - WRITES_KEPT),
  ).toMatchObject({ n: 0 });
  expect(db.prepare("SELECT COUNT(*) AS n FROM writes").get()).toMatchObject({ n: 25000 });
}, 60_000); // 26,001 transactions: about 3 s alone, over 13 s beside the pre-push hook's other suites
