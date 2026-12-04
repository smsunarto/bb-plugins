// Ported from yoji (https://github.com/firecrawl/yoji) at 62f6881, convex/tasksBatch.test.ts.
// Copyright 2026 Firecrawl. Licensed under the Apache License 2.0; see LICENSE and NOTICE.
// Changed for bb; PORTING.md says how. Runs against the SQLite store instead of convex-test. Sessions are gone, so the
// cases about solo and named sessions check the same bulk edits on tasks scheduled on a day.
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { describe, expect, it } from "vitest";
import type { TaskFields } from "../shared/types";
import { workspaceRpcContract } from "./contract";
import { MIGRATIONS } from "./docs";
import { createWorkspace } from "./server";

const base = {
  notes: "",
  status: "todo" as const,
  priority: 0,
  tags: [],
  length: 60,
  link: "",
  checklist: [],
  createdAt: 1,
  updatedAt: 1,
};

function setup() {
  const { bb } = createFakePluginHost({ pluginId: "scott-workspace-test" });
  const db = bb.storage.database();
  bb.storage.migrate(db, MIGRATIONS);
  const ws = createWorkspace(db);
  const ids = ws.docs.transaction(() => ({
    a: ws.docs.insert<TaskFields>("tasks", {
      ...base,
      num: 1,
      title: "On a day",
      day: "2026-11-16",
    }),
    b: ws.docs.insert<TaskFields>("tasks", {
      ...base,
      num: 2,
      title: "Also on a day",
      day: "2026-11-16",
    }),
    c: ws.docs.insert<TaskFields>("tasks", {
      ...base,
      num: 3,
      title: "On a day",
      day: "2026-11-17",
      due: "2026-11-20",
    }),
    d: ws.docs.insert<TaskFields>("tasks", {
      ...base,
      num: 4,
      title: "With subtasks",
      checklist: [
        { id: "s_one", text: "One", done: false },
        { id: "s_two", text: "Two", done: false, date: "2026-11-18" },
        { id: "s_three", text: "Three", done: false },
      ],
    }),
  }));
  return { ws, ...ids };
}

type WS = ReturnType<typeof createWorkspace>;
const state = (ws: WS) => ({
  tasks: ws.docs
    .all<TaskFields>("tasks")
    .map(({ _creationTime: _c, updatedAt: _u, ...rest }) => rest)
    .sort((x, y) => x.num - y.num),
});

const byNum = (tasks: ReturnType<typeof state>["tasks"], num: number) =>
  tasks.find((x) => x.num === num)!;

/** The documents with ids dropped, since undo brings a deleted task back under a new id. */
const shape = (ws: WS) => ({ tasks: state(ws).tasks.map(({ _id: _i, ...x }) => x) });

describe("tasks:batch, the bulk actions on picked rows", () => {
  it("moves every task to a day the way a single date change does", () => {
    const { ws, a, b, c } = setup();
    ws.batch(
      [a, b, c].map((id) => ({ kind: "schedule" as const, id, day: "2026-11-27", time: null })),
    );
    const after = state(ws);
    for (const n of [1, 2, 3]) expect(byNum(after.tasks, n)).toMatchObject({ day: "2026-11-27" });

    const single = setup();
    for (const id of [single.a, single.b, single.c])
      single.ws.run({ kind: "schedule", id, day: "2026-11-27", time: null });
    expect(shape(single.ws).tasks.map((t) => t.day)).toEqual(shape(ws).tasks.map((t) => t.day));
  });

  it("undoes the whole bulk date change in one restore", () => {
    const { ws, a, b, c } = setup();
    const before = shape(ws);
    const r = ws.batch(
      [a, b, c].map((id) => ({ kind: "schedule" as const, id, day: "2026-11-27", time: null })),
    );
    ws.restore(r.undo);
    expect(shape(ws)).toEqual(before);
  });

  it("clears dates on tasks and picked subtasks together, and undo brings them back", () => {
    const { ws, b, c, d } = setup();
    const before = state(ws);
    const r = ws.batch([
      { kind: "unschedule", id: b },
      { kind: "unschedule", id: c },
      { kind: "updateTask", id: c, patch: { due: null } },
      {
        kind: "updateTask",
        id: d,
        patch: {
          checklist: [
            { id: "s_one", text: "One", done: false },
            { id: "s_two", text: "Two", done: false },
            { id: "s_three", text: "Three", done: false },
          ],
        },
      },
    ]);
    const after = state(ws);
    expect(byNum(after.tasks, 2).day).toBeUndefined();
    expect([byNum(after.tasks, 3).day, byNum(after.tasks, 3).due]).toEqual([undefined, undefined]);
    expect(byNum(after.tasks, 4).checklist[1]).toEqual({ id: "s_two", text: "Two", done: false });
    expect(r.undo.filter((e) => e.table === "tasks")).toHaveLength(3);
    ws.restore(r.undo);
    expect(state(ws)).toEqual(before);
  });

  it("sets status, priority, project, owner and tags across tasks in one call, with one undo entry per document", () => {
    const { ws, a, b, c, d } = setup();
    const before = state(ws);
    const owner = { id: "U1", name: "Sam Rivera" };
    const r = ws.batch([
      { kind: "setStatus", ids: [a, b], status: "progress" },
      { kind: "setPriority", ids: [a, b, c], priority: 2 },
      ...[a, b, c].map((id) => ({
        kind: "updateTask" as const,
        id,
        patch: { project: "p1", owner, tags: ["brand"] },
      })),
      {
        kind: "updateTask",
        id: d,
        patch: {
          checklist: [
            { id: "s_one", text: "One", done: false, status: "progress" as const, owner },
            { id: "s_two", text: "Two", done: false, date: "2026-11-18" },
            { id: "s_three", text: "Three", done: false },
          ],
        },
      },
    ]);
    const after = state(ws);
    for (const n of [1, 2])
      expect(byNum(after.tasks, n)).toMatchObject({
        status: "progress",
        priority: 2,
        project: "p1",
        owner,
        tags: ["brand"],
      });
    expect(byNum(after.tasks, 3)).toMatchObject({ status: "todo", priority: 2, project: "p1" });
    expect(byNum(after.tasks, 4).checklist[0]).toEqual({
      id: "s_one",
      text: "One",
      done: false,
      status: "progress",
      owner,
    });
    expect(new Set(r.undo.map((e) => e.id)).size).toBe(r.undo.length);
    ws.restore(r.undo);
    expect(state(ws)).toEqual(before);
  });

  it("deletes picked tasks and drops picked subtasks of other tasks, and undo restores them all", () => {
    const { ws, a, c, d } = setup();
    const before = shape(ws);
    const r = ws.batch([
      { kind: "deleteTask", id: a },
      { kind: "deleteTask", id: c },
      {
        kind: "updateTask",
        id: d,
        patch: { checklist: [{ id: "s_two", text: "Two", done: false, date: "2026-11-18" }] },
      },
    ]);
    const after = state(ws);
    expect(after.tasks.map((x) => x.num)).toEqual([2, 4]);
    expect(byNum(after.tasks, 4).checklist).toEqual([
      { id: "s_two", text: "Two", done: false, date: "2026-11-18" },
    ]);
    // Workspace: deleted tasks come back under their own ids, so nothing needs remapping.
    ws.restore(r.undo);
    expect(shape(ws)).toEqual(before);
    expect(state(ws).tasks.map((x) => x._id)).toEqual(expect.arrayContaining([a, c]));
  });

  it("refuses a bulk edit over the limit before it writes anything", () => {
    const { a } = setup();
    const ops = Array.from({ length: 401 }, () => ({
      kind: "setPriority" as const,
      ids: [a],
      priority: 1,
    }));
    const parsed = workspaceRpcContract.batch.input["~standard"].validate({ ops });
    expect(parsed).toMatchObject({
      issues: [expect.objectContaining({ message: expect.stringMatching(/at most 400/) })],
    });
    // Workspace: the limit counts tasks too, so one op naming 401 tasks is refused like 401 ops.
    const many = Array.from({ length: 401 }, (_, i) => `t_${String(i).padStart(20, "0")}`);
    expect(
      workspaceRpcContract.batch.input["~standard"].validate({
        ops: [{ kind: "setPriority", ids: many, priority: 1 }],
      }),
    ).toMatchObject({
      issues: [expect.objectContaining({ message: expect.stringMatching(/at most 400/) })],
    });
  });

  it("refuses a calendar time, since this plugin has no sessions", () => {
    const { a } = setup();
    const parsed = workspaceRpcContract.run.input["~standard"].validate({
      op: { kind: "schedule", id: a, day: "2026-11-27", time: 600 },
    });
    expect("issues" in parsed && parsed.issues?.length).toBeTruthy();
  });

  it("writes nothing when one op in a batch throws", () => {
    const { ws, a, d } = setup();
    const before = state(ws);
    expect(() =>
      ws.batch([
        { kind: "setStatus", ids: [a], status: "done" },
        {
          kind: "updateTask",
          id: d,
          patch: { checklist: [{ id: "s_one", text: "One", done: false, date: "2026-02-30" }] },
        },
      ]),
    ).toThrow();
    expect(state(ws)).toEqual(before);
  });
});
