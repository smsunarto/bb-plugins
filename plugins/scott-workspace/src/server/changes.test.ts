// A one-field edit costs the documents it wrote, not the whole store.
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { describe, expect, it } from "vitest";
import { applyChanges } from "../shared/sync";
import { MIGRATIONS } from "./docs";
import { createWorkspace } from "./server";

const newTask = {
  title: "Task",
  status: "todo" as const,
  priority: 0,
  tags: [],
  length: 60,
  notes: "",
  link: "",
};

function setup() {
  const { bb } = createFakePluginHost({ pluginId: "scott-workspace-test" });
  const db = bb.storage.database();
  bb.storage.migrate(db, MIGRATIONS);
  return createWorkspace(db);
}

describe("changes", () => {
  it("sends only the edited task after a status change, however large the store", () => {
    const ws = setup();
    const notes = "x".repeat(2048);
    const ids = Array.from(
      { length: 500 },
      (_, i) => ws.run({ kind: "createTask", task: { ...newTask, title: `T${i}`, notes } }).taskId!,
    );
    const held = ws.snapshot();
    ws.run({ kind: "setStatus", ids: [ids[7]!], status: "done" });
    const ch = ws.changes(held.revision);
    expect(ch.tasks.map((t) => t._id)).toEqual([ids[7]]);
    const full = JSON.stringify(ws.snapshot()).length,
      delta = JSON.stringify(ch).length;
    expect(full).toBeGreaterThan(1_000_000);
    expect(delta).toBeLessThan(5_000);
    expect(applyChanges(held, ch)).toEqual({ ...ws.snapshot(), tasks: expect.any(Array) });
    expect(applyChanges(held, ch)!.tasks.find((t) => t._id === ids[7])?.status).toBe("done");
  });

  it("reports deletions and refuses changes that don't start at the held revision", () => {
    const ws = setup();
    const id = ws.run({ kind: "createTask", task: newTask }).taskId!;
    const held = ws.snapshot();
    ws.run({ kind: "deleteTask", id });
    const ch = ws.changes(held.revision);
    expect(ch.deleted).toEqual([{ id, table: "tasks" }]);
    expect(applyChanges(held, ch)!.tasks).toEqual([]);
    expect(applyChanges({ ...held, revision: held.revision - 1 }, ch)).toBeNull();
  });

  it("brings back an undone deletion as a change, not a deletion", () => {
    const ws = setup();
    const id = ws.run({ kind: "createTask", task: newTask }).taskId!;
    const gone = ws.run({ kind: "deleteTask", id });
    const held = ws.snapshot();
    ws.restore(gone.undo);
    const ch = ws.changes(held.revision);
    expect(ch.deleted).toEqual([]);
    expect(applyChanges(held, ch)!.tasks.map((t) => t._id)).toEqual([id]);
  });

  it("upgrades a store made before revisions were stamped on documents", () => {
    const { bb } = createFakePluginHost({ pluginId: "scott-workspace-test" });
    const db = bb.storage.database();
    bb.storage.migrate(db, MIGRATIONS.slice(0, 1));
    const id = "t_00000000000000000001";
    const fields = { ...newTask, num: 1, checklist: [], createdAt: 1, updatedAt: 1 };
    db.prepare(
      "INSERT INTO documents (id, tbl, doc, created_at, num) VALUES (?, 'tasks', ?, 1, 1)",
    ).run(id, JSON.stringify(fields));
    db.prepare("INSERT INTO counters (name, value) VALUES ('revision', 1), ('tasks', 1)").run();
    bb.storage.migrate(db, MIGRATIONS);
    const ws = createWorkspace(db);
    const held = ws.snapshot();
    expect(held.tasks.map((t) => t._id)).toEqual([id]);
    ws.run({ kind: "setStatus", ids: [id], status: "done" });
    expect(applyChanges(held, ws.changes(held.revision))!.tasks[0]?.status).toBe("done");
  });
});
