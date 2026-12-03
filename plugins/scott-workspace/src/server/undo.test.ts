// Undo is all or nothing: it runs only while everything it would put back is as the action left it, it never gives a
// task number back, and it can't leave what a normal write couldn't make.
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { describe, expect, it, vi } from "vitest";
import { reorderOps } from "../shared/edits";
import { rebaseUndo, restoreLocal } from "../shared/sync";
import type { TaskFields } from "../shared/types";
import { RESTORE_LIMIT } from "../shared/limits";
import { workspaceRpcContract } from "./contract";
import { MIGRATIONS } from "./docs";
import { createWorkspace } from "./server";
import { CHANGED_SINCE } from "./undo";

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
  const make = (title: string, extra: Partial<typeof newTask & { project: string }> = {}) =>
    ws.run({ kind: "createTask", task: { ...newTask, title, ...extra } }).taskId!;
  const task = (id: string) => ws.snapshot().tasks.find((t) => t._id === id);
  /** The whole store, to show a refused undo wrote nothing. */
  const store = () => {
    const { revision: _r, ...rest } = ws.snapshot();
    void _r;
    return rest;
  };
  return { ws, db, make, task, store };
}

describe("undo", () => {
  it("walks back two actions on one task, one undo at a time", () => {
    const { ws, make, task } = setup();
    const id = make("A");
    const done = ws.run({ kind: "setStatus", ids: [id], status: "done" });
    const noted = ws.run({ kind: "updateTask", id, patch: { notes: "Later" } });
    rebaseUndo([done.undo], noted.undo, ws.restore(noted.undo).revs);
    expect(task(id)).toMatchObject({ status: "done", notes: "" });
    ws.restore(done.undo);
    expect(task(id)).toMatchObject({ status: "todo", notes: "" });
    expect(task(id)?.completedAt).toBeUndefined();
  });

  it("refuses, writing nothing, when the task changed since, here or in another window", () => {
    const { ws, make, store } = setup();
    const id = make("A");
    const done = ws.run({ kind: "setStatus", ids: [id], status: "done" });
    ws.run({ kind: "updateTask", id, patch: { notes: "Written later" } });
    const before = store();
    expect(() => ws.restore(done.undo)).toThrow(CHANGED_SINCE);
    expect(store()).toEqual(before);
  });

  it("refuses the whole bulk undo when one of its tasks changed since", () => {
    const { ws, make, task } = setup();
    const a = make("A"),
      b = make("B");
    const bulk = ws.batch([{ kind: "setStatus", ids: [a, b], status: "done" }]);
    ws.run({ kind: "updateTask", id: b, patch: { title: "B, renamed" } });
    expect(() => ws.restore(bulk.undo)).toThrow(CHANGED_SINCE);
    expect(task(a)?.status).toBe("done");
  });

  it("never gives a task number back", () => {
    const { ws, task } = setup();
    const made = ws.run({ kind: "createTask", task: newTask });
    ws.restore(made.undo);
    expect(task(made.taskId!)).toBeUndefined();
    const next = ws.run({ kind: "createTask", task: newTask }).taskId!;
    expect(task(next)?.num).toBe(2);
    expect(ws.snapshot().nextNum).toBe(3);
  });

  it("refuses to undo a create edited in another window, and the next task gets a new number", () => {
    const { ws, task } = setup();
    const made = ws.run({ kind: "createTask", task: newTask });
    ws.run({ kind: "updateTask", id: made.taskId!, patch: { title: "From B" } });
    expect(() => ws.restore(made.undo)).toThrow(CHANGED_SINCE);
    const next = ws.run({ kind: "createTask", task: newTask }).taskId!;
    expect(new Set([task(made.taskId!)?.num, task(next)?.num]).size).toBe(2);
  });

  it("won't bring back a deleted tag whose name another window has taken", () => {
    const { ws } = setup();
    const tag = ws.snapshot().tags[0]!;
    const gone = ws.tag({ kind: "remove", id: tag._id });
    ws.tag({ kind: "create", name: tag.name, color: tag.color });
    expect(() => ws.restore(gone.undo)).toThrow(CHANGED_SINCE);
    expect(ws.snapshot().tags.filter((g) => g.name === tag.name)).toHaveLength(1);
  });

  it("won't remove a project a task was added to since", () => {
    const { ws, make } = setup();
    const made = ws.project({ kind: "create", name: "Launch", color: "var(--ansi-4)" });
    const id = make("A", { project: made.id! });
    expect(() => ws.restore(made.undo)).toThrow(CHANGED_SINCE);
    expect(ws.snapshot().projects.map((p) => p._id)).toContain(made.id);
    expect(ws.snapshot().tasks.find((t) => t._id === id)?.project).toBe(made.id);
  });

  it("won't put a task back into a project deleted since", () => {
    const { ws, make, task } = setup();
    const p = ws.project({ kind: "create", name: "Launch", color: "var(--ansi-4)" }).id!;
    const id = make("A", { project: p });
    const out = ws.run({ kind: "updateTask", id, patch: { project: null } });
    ws.project({ kind: "remove", id: p });
    expect(() => ws.restore(out.undo)).toThrow(CHANGED_SINCE);
    expect(task(id)?.project).toBeUndefined();
  });

  it("refuses an action too big to undo before it lands", () => {
    const { ws, store } = setup();
    const p = ws.project({ kind: "create", name: "Big", color: "var(--ansi-4)" }).id!;
    ws.docs.transaction(() => {
      for (let i = 0; i < RESTORE_LIMIT; i++)
        ws.docs.insert<TaskFields>("tasks", {
          ...newTask,
          num: 100 + i,
          project: p,
          checklist: [],
          createdAt: 1,
          updatedAt: 1,
        });
    });
    const before = store();
    expect(() => ws.project({ kind: "remove", id: p })).toThrow(/at most 10000/);
    expect(store()).toEqual(before);
  });

  it("reads only the tasks it puts back when undoing a change to one task", () => {
    const { ws, make } = setup();
    const ids = Array.from({ length: 50 }, (_, i) => make(`T${i}`));
    const r = ws.run({ kind: "setPriority", ids: [ids[7]!], priority: 2 });
    const all = vi.spyOn(ws.docs, "all");
    ws.restore(r.undo);
    expect(all.mock.calls.map(([table]) => table)).not.toContain("tasks");
    all.mockRestore();
  });

  it("takes ids only in the shape the store reads", () => {
    const { ws, make } = setup();
    const id = make("A");
    const done = ws.run({ kind: "setStatus", ids: [id], status: "done" });
    const forged = [{ ...done.undo[0]!, id: "x_not-a-task" }];
    const parsed = workspaceRpcContract.restore.input["~standard"].validate({ entries: forged });
    expect("issues" in parsed && parsed.issues?.length).toBeTruthy();
  });

  it("takes tag and project names only as a normal write would store them", () => {
    const { ws } = setup();
    const tag = ws.snapshot().tags[0]!;
    const { _id, _creationTime, ...fields } = tag;
    void _creationTime;
    const valid = (before: object, table = "tags", id = _id) =>
      !(
        "issues" in
        workspaceRpcContract.restore.input["~standard"].validate({
          entries: [{ table, id, before, beforeRev: 0, afterRev: 1 }],
        })
      );
    expect(valid(fields)).toBe(true);
    expect(valid({ ...fields, name: "Has Spaces" })).toBe(false);
    expect(valid({ ...fields, name: "x".repeat(33) })).toBe(false);
    const p = ws.project({ kind: "create", name: "Launch", color: "var(--ansi-4)" }).id!;
    const proj = { name: "Launch", color: "var(--ansi-4)", order: 0, createdAt: 1 };
    expect(valid(proj, "projects", p)).toBe(true);
    expect(valid({ ...proj, name: "  " }, "projects", p)).toBe(false);
  });

  it("brings a deleted task back under its own id and creation time", () => {
    const { ws, make } = setup();
    const id = make("A");
    const was = ws.snapshot().tasks.find((t) => t._id === id)!;
    const gone = ws.run({ kind: "deleteTask", id });
    ws.restore(gone.undo);
    const back = ws.snapshot().tasks.find((t) => t._id === id)!;
    expect(fields(back)).toEqual(fields(was));
    expect(back._creationTime).toBe(was._creationTime);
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
    const moved = ws.batch(reorderOps(t, b, group) as Parameters<typeof ws.batch>[0]);
    expect(moved.undo.filter((e) => e.table === "tasks")).toHaveLength(1);
    ws.restore(moved.undo);
    expect(task(a)?.status).toBe("todo");
    expect(task(a)?.rank).toBe(t.rank);
  });

  it("gives the page the same documents as the server", () => {
    const { ws, make } = setup();
    const id = make("A");
    const done = ws.run({ kind: "setStatus", ids: [id], status: "done" });
    const local = restoreLocal(done.undo)(ws.snapshot());
    ws.restore(done.undo);
    expect(local.tasks).toEqual(ws.snapshot().tasks.map(fields));
  });

  it("compares row versions: a change set back by hand since still refuses", () => {
    const { ws, make } = setup();
    const id = make("A");
    const done = ws.run({ kind: "setStatus", ids: [id], status: "done" });
    ws.run({ kind: "setPriority", ids: [id], priority: 2 });
    ws.run({ kind: "setPriority", ids: [id], priority: 0 });
    expect(() => ws.restore(done.undo)).toThrow(CHANGED_SINCE);
  });

  it("checks an unused tag's undone creation without reading any task (BBP-250 finding 10)", () => {
    const { ws, make } = setup();
    for (let i = 0; i < 50; i++) make(`T${i}`);
    const made = ws.tag({ kind: "create", name: "unused", color: "var(--ansi-4)" });
    const all = vi.spyOn(ws.docs, "all");
    ws.restore(made.undo);
    expect(all.mock.calls.map(([table]) => table)).not.toContain("tasks");
    all.mockRestore();
    expect(ws.snapshot().tags.map((g) => g.name)).not.toContain("unused");
  });

  it("still refuses to remove a tag a task took since, found by the existence query", () => {
    const { ws, make } = setup();
    const made = ws.tag({ kind: "create", name: "fresh", color: "var(--ansi-4)" });
    const id = make("A");
    ws.run({ kind: "updateTask", id, patch: { tags: ["fresh"] } });
    make("mentions fresh in text", { notes: '"fresh"' });
    expect(() => ws.restore(made.undo)).toThrow(CHANGED_SINCE);
  });

  it("doesn't mistake a title or description quoting a tag for a task using it", () => {
    const { ws, make } = setup();
    const made = ws.tag({ kind: "create", name: "quoted", color: "var(--ansi-4)" });
    make("quoted");
    expect(() => ws.restore(made.undo)).not.toThrow();
  });
});

/** A task's stored fields, without its id, creation time and versions. */
function fields<T extends object>(t: T) {
  const { _rev, _v, _w, ...rest } = t as T & { _rev?: unknown; _v?: unknown; _w?: unknown };
  void _rev;
  void _v;
  void _w;
  return rest;
}
