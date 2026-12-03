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

  it("saves when the field is still at the revision it was typed over, and the reply names the revision it left", () => {
    const { ws, make, task } = setup();
    const id = make("base");
    const v0 = task(id)._v!.notes;
    const r = ws.run(
      { kind: "updateTask", id, patch: { notes: "first" }, from: { notes: [v0] } },
      "w_first0001",
    );
    expect(task(id)._v!.notes).toBe(`r${r.versions![id]!.notes}`);
    ws.run({
      kind: "updateTask",
      id,
      patch: { notes: "second" },
      from: { notes: [task(id)._v!.notes] },
    });
    expect(task(id).notes).toBe("second");
  });

  it("round 2: a write id is never a version, so a save naming its own earlier write is refused", () => {
    const { ws, make, task } = setup();
    const id = make("base");
    const v0 = task(id)._v!.notes;
    ws.run(
      { kind: "updateTask", id, patch: { notes: "first" }, from: { notes: [v0] } },
      "w_unanswer1",
    );
    expect(() =>
      ws.run({
        kind: "updateTask",
        id,
        patch: { notes: "second" },
        from: { notes: [v0, "w_unanswer1"] },
      }),
    ).toThrow(/changed in another window/);
    expect(task(id).notes).toBe("first");
  });

  it("a save of the text already there raises the field's own revision, so a late request can't land (finding 2's server rule; its repro: round2.test.ts)", () => {
    const { ws, make, task } = setup();
    const id = make("Base");
    const v0 = task(id)._v!.title;
    // B saves "Base" over the field while A's "First", typed over the same revision, is still on its way.
    ws.run(
      { kind: "updateTask", id, patch: { title: "Base" }, from: { title: [v0] } },
      "w_bsavesbase",
    );
    // The field's own number rises, not a writer tag beside it.
    expect(task(id)._v!.title).toBe(`r${Number(v0.slice(1)) + 1}`);
    expect(() =>
      ws.run(
        { kind: "updateTask", id, patch: { title: "First" }, from: { title: [v0] } },
        "w_latefirst",
      ),
    ).toThrow(/changed in another window/);
    expect(task(id).title).toBe("Base");
  });

  it("round 2, finding 3: a resent run, batch or restore gets its first run's result back and writes nothing", () => {
    const { ws, make, task } = setup();
    const id = make("base");
    const made = ws.run(
      { kind: "createTask", task: { ...newTask, title: "Made" } },
      "w_create0001",
    );
    expect(
      ws.run({ kind: "createTask", task: { ...newTask, title: "Made" } }, "w_create0001"),
    ).toEqual(made);
    expect(ws.snapshot().tasks.filter((t) => t.title === "Made")).toHaveLength(1);
    const v0 = task(id)._v!.notes;
    const saved = ws.run(
      { kind: "updateTask", id, patch: { notes: "first" }, from: { notes: [v0] } },
      "w_save000001",
    );
    const bulk = ws.batch([{ kind: "setPriority", ids: [id], priority: 2 }], "w_batch00001");
    const first = ws.restore(bulk.undo, "w_restore001");
    // A peer edits the row; the resent requests still get what their first runs did.
    ws.run({
      kind: "updateTask",
      id,
      patch: { notes: "peer" },
      from: { notes: [task(id)._v!.notes] },
    });
    expect(
      ws.run(
        { kind: "updateTask", id, patch: { notes: "first" }, from: { notes: [v0] } },
        "w_save000001",
      ),
    ).toEqual(saved);
    expect(ws.batch([{ kind: "setPriority", ids: [id], priority: 2 }], "w_batch00001")).toEqual(
      bulk,
    );
    expect(ws.restore(bulk.undo, "w_restore001")).toEqual(first);
    expect(task(id).notes).toBe("peer");
  });

  it("refuses the replay of a write whose result was too large to keep, rather than answer it with a later revision", () => {
    const { ws, make } = setup();
    const ids = Array.from({ length: 300 }, () => make("x".repeat(400)));
    const ops = ids.map((id) => ({ kind: "updateTask" as const, id, patch: { priority: 3 } }));
    ws.batch(ops, "w_bigbatch01");
    expect(() => ws.batch(ops, "w_bigbatch01")).toThrow(/no longer known/);
  });

  it("round 1, finding 8: a write id used twice runs once, and the second request gets the first one's result", () => {
    const { ws, make, task } = setup();
    const id = make("base");
    const v0 = task(id)._v!.notes;
    const first = ws.run(
      { kind: "updateTask", id, patch: { notes: "first" }, from: { notes: [v0] } },
      "w_reusedid1",
    );
    const v1 = task(id)._v!.notes;
    // The same write id again, for a different write: applied once already, so nothing is written.
    const replay = ws.run(
      { kind: "updateTask", id, patch: { notes: "other" }, from: { notes: [v1] } },
      "w_reusedid1",
    );
    expect(replay).toEqual(first);
    expect(task(id).notes).toBe("first");
    // A peer's later write gets a new, higher revision.
    ws.run(
      { kind: "updateTask", id, patch: { notes: "peer" }, from: { notes: [v1] } },
      "w_peerwrite",
    );
    expect(Number(task(id)._v!.notes.slice(1))).toBeGreaterThan(Number(v1.slice(1)));
    expect(() =>
      ws.run({
        kind: "updateTask",
        id,
        patch: { notes: "stale" },
        from: { notes: [v1, "w_reusedid1"] },
      }),
    ).toThrow(/changed in another window/);
  });

  it("compares versions, not text: the same text written back later is a change", () => {
    const { ws, make, task } = setup();
    const id = make("base");
    const v0 = task(id)._v!.notes;
    ws.run({ kind: "updateTask", id, patch: { notes: "first" }, from: { notes: [v0] } });
    const v1 = task(id)._v!.notes;
    ws.run({ kind: "updateTask", id, patch: { notes: "base" }, from: { notes: [v1] } });
    expect(task(id)._v!.notes).not.toBe(v0);
    expect(() =>
      ws.run({ kind: "updateTask", id, patch: { notes: "mine" }, from: { notes: [v0] } }),
    ).toThrow(/changed in another window/);
    expect(task(id).notes).toBe("base");
  });

  it("moves a field's version only when its text changes", () => {
    const { ws, make, task } = setup();
    const id = make("base");
    const v = task(id)._v!;
    ws.run({ kind: "setStatus", ids: [id], status: "done" });
    ws.run({ kind: "updateTask", id, patch: { title: "Renamed" }, from: { title: [v.title] } });
    expect(task(id)._v!.notes).toBe(v.notes);
    expect(task(id)._v!.title).not.toBe(v.title);
  });

  it("refuses a save to a task that's gone instead of answering that it saved (BBP-250 finding 1)", async () => {
    const { bb, harness } = createFakePluginHost({ pluginId: "scott-workspace-test" });
    plugin(bb);
    const { taskId, undo } = (await harness.callRpc("run", {
      op: { kind: "createTask", task: { ...newTask, title: "base" } },
    })) as { taskId: string; undo: unknown[] };
    const snap = (await harness.callRpc("snapshot", null)) as {
      tasks: { _id: string; _v: { notes: string } }[];
    };
    const v = snap.tasks.find((t) => t._id === taskId)!._v.notes;
    await harness.callRpc("restore", { entries: undo });
    await expect(
      harness.callRpc("run", {
        op: { kind: "updateTask", id: taskId, patch: { notes: "typed" }, from: { notes: [v] } },
      }),
    ).rejects.toMatchObject({ code: "not_found" });
  });

  it("names the write that deleted a task in what changed", () => {
    const { ws, make } = setup();
    const id = make();
    const at = ws.snapshot().revision;
    ws.run({ kind: "deleteTask", id }, "w_deleter01");
    expect(ws.changes(at).deleted).toEqual([{ id, table: "tasks", wid: "w_deleter01" }]);
  });

  it("answers the page with a conflict refusal", async () => {
    const { bb, harness } = createFakePluginHost({ pluginId: "scott-workspace-test" });
    plugin(bb);
    const { taskId } = (await harness.callRpc("run", {
      op: { kind: "createTask", task: { ...newTask, title: "base" } },
    })) as { taskId: string };
    const snap = (await harness.callRpc("snapshot", null)) as {
      tasks: { _id: string; _v: { title: string } }[];
    };
    const v = snap.tasks.find((t) => t._id === taskId)!._v.title;
    await harness.callRpc("run", {
      op: { kind: "updateTask", id: taskId, patch: { title: "B" }, from: { title: [v] } },
    });
    await expect(
      harness.callRpc("run", {
        op: { kind: "updateTask", id: taskId, patch: { title: "A" }, from: { title: [v] } },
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
