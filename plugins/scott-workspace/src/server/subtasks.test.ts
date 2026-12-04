// Ported from yoji (https://github.com/firecrawl/yoji) at 62f6881, convex/subtasks.test.ts.
// Copyright 2026 Firecrawl. Licensed under the Apache License 2.0; see LICENSE and NOTICE.
// Changed for bb; PORTING.md says how. Runs against the SQLite store instead of convex-test; edits name subtasks by id.
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { describe, expect, it } from "vitest";
import type { ChecklistItem, TaskFields } from "../shared/types";
import { rebaseUndo } from "../shared/sync";
import { MIGRATIONS } from "./docs";
import { createWorkspace } from "./server";

const legacy = [
  { id: "s_review", text: "Review", done: false },
  { id: "s_draft", text: "Draft", done: true },
];

function setup(checklist: ChecklistItem[] = legacy) {
  const { bb } = createFakePluginHost({ pluginId: "scott-workspace-test" });
  const db = bb.storage.database();
  bb.storage.migrate(db, MIGRATIONS);
  const ws = createWorkspace(db);
  const id = ws.docs.transaction(() =>
    ws.docs.insert<TaskFields>("tasks", {
      num: 12,
      title: "Prepare release",
      notes: "",
      status: "todo",
      priority: 0,
      tags: [],
      length: 60,
      link: "",
      checklist,
      createdAt: 1,
      updatedAt: 1,
    }),
  );
  return { ws, id };
}

describe("persisted subtask dates", () => {
  it("reads and edits existing checklist documents without migrating them", () => {
    const { ws, id } = setup();
    expect(ws.snapshot().tasks[0]!.checklist).toEqual(legacy);
    ws.run({ kind: "updateTask", id, patch: { notes: "Keep existing items" } });
    const saved = ws.snapshot().tasks[0]!;
    expect(saved).toMatchObject({ _id: id, num: 12, checklist: legacy });
    expect(saved.checklist.every((item) => !Object.hasOwn(item, "date"))).toBe(true);
    expect(saved).not.toHaveProperty("subtasks");
  });

  it("adds and edits one date while preserving sibling items, with undo for both edits", () => {
    const { ws, id } = setup();
    const dated = [{ ...legacy[0]!, date: "2026-10-14" }, legacy[1]!];
    const added = ws.run({
      kind: "updateTask",
      id,
      patch: { subtasks: [{ id: "s_review", set: { date: "2026-10-14" } }] },
    });
    expect(ws.snapshot().tasks[0]!.checklist).toEqual(dated);

    const changed = [{ ...dated[0]!, date: "2026-10-16" }, dated[1]!];
    const edited = ws.run({
      kind: "updateTask",
      id,
      patch: { subtasks: [{ id: "s_review", set: { date: "2026-10-16" } }] },
    });
    expect(ws.snapshot().tasks[0]!.checklist).toEqual(changed);
    rebaseUndo([added.undo], edited.undo, ws.restore(edited.undo).revs);
    expect(ws.snapshot().tasks[0]!.checklist).toEqual(dated);
    ws.restore(added.undo);
    expect(ws.snapshot().tasks[0]!.checklist).toEqual(legacy);
  });

  it("retains the date when completing a subtask and undoing completion", () => {
    const dated = [{ id: "s_review", text: "Review", done: false, date: "2026-10-14" }];
    const { ws, id } = setup(dated);
    const completed = [{ ...dated[0]!, done: true }];
    const result = ws.run({
      kind: "updateTask",
      id,
      patch: { subtasks: [{ id: "s_review", set: { done: true } }] },
    });
    expect(ws.snapshot().tasks[0]!.checklist).toEqual(completed);
    ws.restore(result.undo);
    expect(ws.snapshot().tasks[0]!.checklist).toEqual(dated);
  });

  it("clears a completed subtask date and restores it on undo", () => {
    const dated = [
      { id: "s_review", text: "Review", done: true, date: "2026-10-14" },
      { id: "s_draft", text: "Draft", done: false, date: "2026-10-15" },
    ];
    const { ws, id } = setup(dated);
    const cleared = [{ id: "s_review", text: "Review", done: true }, dated[1]!];
    const result = ws.run({
      kind: "updateTask",
      id,
      patch: { subtasks: [{ id: "s_review", set: { date: null } }] },
    });
    const saved = ws.snapshot().tasks[0]!.checklist;
    expect(saved).toEqual(cleared);
    expect(saved[0]).not.toHaveProperty("date");
    ws.restore(result.undo);
    expect(ws.snapshot().tasks[0]!.checklist).toEqual(dated);
  });

  it("restores dated items after deleting their parent task", () => {
    const checklist = [
      { id: "s_dated", text: "Review", done: true, date: "2026-10-14" },
      ...legacy,
    ];
    const { ws, id } = setup(checklist);
    const result = ws.run({ kind: "deleteTask", id });
    expect(ws.snapshot().tasks).toEqual([]);
    // Workspace: a restored task keeps its id (yoji's Convex gave it a new one).
    ws.restore(result.undo);
    expect(ws.snapshot().tasks[0]).toMatchObject({ _id: id, num: 12, checklist });
  });

  it.each([null, 20261014, "2026-02-30", "10/14/2026"])(
    "rejects invalid date %j without altering existing items",
    (date) => {
      const { ws, id } = setup();
      expect(() =>
        ws.run({
          kind: "updateTask",
          id,
          patch: {
            subtasks: [{ add: { id: "s_new", text: "Review", done: false, date: date as string } }],
          },
        }),
      ).toThrow();
      expect(ws.snapshot().tasks[0]!.checklist).toEqual(legacy);
    },
  );
});

describe("creating tasks", () => {
  // Workspace: undo keeps the number used, so no later task can share it (yoji gave it back).
  it("numbers new tasks from the counter, and undo doesn't give the number back", () => {
    const { ws } = setup();
    const next = ws.snapshot().nextNum;
    const r = ws.run({
      kind: "createTask",
      task: {
        title: "New",
        status: "todo",
        priority: 0,
        tags: [],
        length: 60,
        notes: "",
        link: "",
      },
    });
    const snap = ws.snapshot();
    expect(snap.tasks.find((t) => t._id === r.taskId)).toMatchObject({ num: next, title: "New" });
    expect(snap.nextNum).toBe(next + 1);
    ws.restore(r.undo);
    expect(ws.snapshot()).toMatchObject({
      nextNum: next + 1,
      tasks: [expect.objectContaining({ num: 12 })],
    });
  });

  it("raises the revision on every write", () => {
    const { ws, id } = setup();
    const before = ws.snapshot().revision;
    const r = ws.run({ kind: "setStatus", ids: [id], status: "blocked" });
    expect(r.revision).toBeGreaterThan(before);
    expect(ws.snapshot().revision).toBe(r.revision);
  });
});
