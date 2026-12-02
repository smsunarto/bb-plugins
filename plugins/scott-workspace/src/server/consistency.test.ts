// Writes that two windows race, and the store's first start: a typed save refuses to replace text it wasn't typed
// over, deleted default tags stay deleted, ties list the same way however a window got its documents, and an id named
// twice counts and runs once.
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { describe, expect, it } from "vitest";
import { withinTaskLimit, TASK_LIMIT } from "../shared/limits";
import { applyChanges, restoreLocal } from "../shared/sync";
import { workspaceRpcContract } from "./contract";
import { MIGRATIONS } from "./docs";
import plugin, { createWorkspace } from "./server";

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
  const ws = createWorkspace(db);
  const make = (notes = "base") =>
    ws.run({ kind: "createTask", task: { ...newTask, notes } }).taskId!;
  const task = (id: string) => ws.snapshot().tasks.find((t) => t._id === id)!;
  return { ws, db, make, task };
}

describe("a typed save racing another window", () => {
  it("refuses, writing nothing, when the task no longer holds what was typed over", () => {
    const { ws, make, task } = setup();
    const id = make("base");
    ws.run({ kind: "updateTask", id, patch: { notes: "from B" } });
    const rev = ws.snapshot().revision;
    expect(() =>
      ws.run({ kind: "updateTask", id, patch: { notes: "base-local" }, from: { notes: ["base"] } }),
    ).toThrow(/changed in another window/);
    expect(task(id).notes).toBe("from B");
    expect(ws.snapshot().revision).toBe(rev);
  });

  it("saves when the task holds one of the values it was typed over", () => {
    const { ws, make, task } = setup();
    const id = make("base");
    ws.run({ kind: "updateTask", id, patch: { notes: "first" }, from: { notes: ["base"] } });
    ws.run({
      kind: "updateTask",
      id,
      patch: { notes: "second" },
      from: { notes: ["base", "first"] },
    });
    expect(task(id).notes).toBe("second");
  });

  it("answers the page with a conflict refusal", async () => {
    const { bb, harness } = createFakePluginHost({ pluginId: "scott-workspace-test" });
    plugin(bb);
    const { taskId } = (await harness.callRpc("run", {
      op: { kind: "createTask", task: { ...newTask, title: "base" } },
    })) as { taskId: string };
    await harness.callRpc("run", {
      op: { kind: "updateTask", id: taskId, patch: { title: "B" }, from: { title: ["base"] } },
    });
    await expect(
      harness.callRpc("run", {
        op: { kind: "updateTask", id: taskId, patch: { title: "A" }, from: { title: ["base"] } },
      }),
    ).rejects.toMatchObject({ code: "conflict" });
  });
});

describe("default tags", () => {
  it("are seeded once: deleting them all stays that way across restarts", () => {
    const { ws, db } = setup();
    expect(ws.snapshot().tags.length).toBeGreaterThan(0);
    for (const g of ws.snapshot().tags) ws.tag({ kind: "remove", id: g._id });
    expect(createWorkspace(db).snapshot().tags).toEqual([]);
  });
});

describe("ties", () => {
  it("list the same way from a snapshot, a run of changes and an undo", () => {
    const { ws, make } = setup();
    const ids = [make(), make(), make()];
    const fresh = ws.snapshot();
    // Same creation time for all three, held in another order, as a window that built its list another way would.
    const same = fresh.tasks.map((t) => ({ ...t, _creationTime: 1 }));
    const held = { ...fresh, tasks: [...same].reverse() };
    const done = ws.run({ kind: "setStatus", ids: [ids[1]!], status: "done" });
    const ch = ws.changes(fresh.revision);
    ch.tasks = ch.tasks.map((t) => ({ ...t, _creationTime: 1 }));
    const viaChanges = applyChanges(held, ch)!.tasks.map((t) => t._id);
    const viaUndo = restoreLocal(done.undo)(held).tasks.map((t) => t._id);
    const sorted = [...ids].sort();
    expect(viaChanges).toEqual(sorted);
    expect(viaUndo).toEqual(sorted);
  });
});

describe("an id named twice", () => {
  it("is changed once and counted once, and a list of ids stays bounded however it repeats", () => {
    const { ws, make, task } = setup();
    const id = make();
    expect(
      withinTaskLimit([{ kind: "setPriority", ids: Array(TASK_LIMIT).fill(id), priority: 2 }]),
    ).toBe(true);
    expect(
      workspaceRpcContract.run.input["~standard"].validate({
        op: { kind: "setPriority", ids: Array(TASK_LIMIT + 1).fill(id), priority: 2 },
      }),
    ).toHaveProperty("issues");
    const r = ws.run({ kind: "setStatus", ids: [id, id, id], status: "done" });
    expect(r.undo).toHaveLength(1);
    expect(task(id).status).toBe("done");
    ws.restore(r.undo);
    expect(task(id).status).toBe("todo");
  });
});
