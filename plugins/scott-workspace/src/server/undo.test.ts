// Undo reverses only what its action changed, on the server and in the page's optimistic copy alike.
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { describe, expect, it } from "vitest";
import { reorderOps } from "../shared/edits";
import { restoreLocal } from "../shared/sync";
import type { Task } from "../shared/types";
import { MIGRATIONS } from "./docs";
import { createWorkspace } from "./server";

const newTask = {
  title: "Write the brief",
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
  const ws = createWorkspace(db);
  const make = (title: string) =>
    ws.run({ kind: "createTask", task: { ...newTask, title } }).taskId!;
  const task = (id: string) => ws.snapshot().tasks.find((t) => t._id === id);
  return { ws, make, task };
}

describe("undo", () => {
  it("keeps a description written after the status change it undoes", () => {
    const { ws, make, task } = setup();
    const id = make("A");
    const done = ws.run({ kind: "setStatus", ids: [id], status: "done" });
    ws.run({ kind: "updateTask", id, patch: { notes: "Written later" } });
    expect(ws.restore(done.undo).skipped).toBe(0);
    expect(task(id)).toMatchObject({ status: "todo", notes: "Written later" });
    expect(task(id)?.completedAt).toBeUndefined();
  });

  it("leaves a field another window changed since, and says it did", () => {
    const { ws, make, task } = setup();
    const id = make("A");
    const done = ws.run({ kind: "setStatus", ids: [id], status: "done" });
    ws.run({ kind: "setStatus", ids: [id], status: "review" });
    expect(ws.restore(done.undo).skipped).toBe(1);
    expect(task(id)?.status).toBe("review");
  });

  it("removes a day the undone schedule added", () => {
    const { ws, make, task } = setup();
    const id = make("A");
    const s = ws.run({ kind: "schedule", id, day: "2026-12-04", time: null });
    expect(task(id)?.day).toBe("2026-12-04");
    ws.restore(s.undo);
    expect(task(id)).not.toHaveProperty("day");
  });

  it("keeps a new task edited after it was made", () => {
    const { ws, task } = setup();
    const made = ws.run({ kind: "createTask", task: newTask });
    ws.run({ kind: "updateTask", id: made.taskId!, patch: { title: "Renamed" } });
    expect(ws.restore(made.undo).skipped).toBe(1);
    expect(task(made.taskId!)?.title).toBe("Renamed");
  });

  it("brings a deleted task back under its own id", () => {
    const { ws, make, task } = setup();
    const id = make("A");
    const gone = ws.run({ kind: "deleteTask", id });
    ws.restore(gone.undo);
    expect(task(id)?.title).toBe("A");
  });

  it("undoes a drag into another group as one step: rank and status both", () => {
    const { ws, make, task } = setup();
    const a = make("A"),
      b = make("B");
    ws.run({ kind: "setStatus", ids: [b], status: "progress" });
    const snap = ws.snapshot();
    const t = snap.tasks.find((x) => x._id === a)!;
    const group = {
      items: snap.tasks.filter((x) => x.status === "progress"),
      target: { status: "progress" as const },
    };
    const ops = reorderOps(t, b, group);
    const moved = ws.batch(ops as Parameters<typeof ws.batch>[0]);
    expect(moved.undo.filter((e) => e.table === "tasks")).toHaveLength(1);
    expect(task(a)?.status).toBe("progress");
    ws.restore(moved.undo);
    expect(task(a)?.status).toBe("todo");
    expect(task(a)?.rank).toBe(t.rank);
  });

  it("gives the page the same result as the server", () => {
    const { ws, make } = setup();
    const id = make("A");
    const done = ws.run({ kind: "setStatus", ids: [id], status: "done" });
    ws.run({ kind: "updateTask", id, patch: { notes: "Written later" } });
    const local = restoreLocal(done.undo)(ws.snapshot());
    ws.restore(done.undo);
    const pick = (t: Task | undefined) => ({
      status: t?.status,
      notes: t?.notes,
      done: t?.completedAt,
    });
    expect(pick(local.tasks.find((t) => t._id === id))).toEqual(
      pick(ws.snapshot().tasks.find((t) => t._id === id)),
    );
  });
});
