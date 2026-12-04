// Ported from yoji (https://github.com/firecrawl/yoji) at 62f6881, src/shared/subtasks.test.ts.
// Copyright 2026 Firecrawl. Licensed under the Apache License 2.0; see LICENSE and NOTICE.
// Unchanged apart from this header and formatting.
import { describe, expect, it } from "vitest";
import { applyOp, Draft, type DTask } from "./ops";
import type { ChecklistItem } from "./types";

const task = (checklist: ChecklistItem[]): DTask => ({
  _id: "task",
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
});
const env = { now: 2 };

describe("subtask dates in shared operations", () => {
  it("keeps legacy items undated when editing the parent task", () => {
    const checklist = [
      { id: "s_review", text: "Review", done: false },
      { id: "s_draft", text: "Draft", done: true },
    ];
    const d = new Draft([task(checklist)]);
    applyOp(d, { kind: "updateTask", id: "task", patch: { notes: "Ready" } }, env);
    expect(d.task("task")!.checklist).toEqual(checklist);
    expect(d.task("task")!.checklist.every((item) => !Object.hasOwn(item, "date"))).toBe(true);
  });

  it("records a date edit without changing another item or the undo snapshot", () => {
    const before = [
      { id: "s_review", text: "Review", done: false },
      { id: "s_draft", text: "Draft", done: true, date: "2026-10-13" },
    ];
    const after = [{ ...before[0], date: "2026-10-14" }, before[1]];
    const original = task(before);
    const d = new Draft([original]);
    applyOp(d, { kind: "updateTask", id: "task", patch: { checklist: after } }, env);
    expect(d.task("task")!.checklist).toEqual(after);
    expect(original.checklist).toEqual(before);
    expect(d.changes(env.now)).toEqual([
      {
        table: "tasks",
        id: "task",
        before: expect.objectContaining({ checklist: before }),
        after: expect.objectContaining({ checklist: after, updatedAt: 2 }),
      },
    ]);
  });

  it("keeps dates through subtask completion, reopening, and parent completion", () => {
    const initial = [{ id: "s_review", text: "Review", done: false, date: "2026-10-14" }];
    const d = new Draft([task(initial)]);
    for (const done of [true, false]) {
      applyOp(
        d,
        {
          kind: "updateTask",
          id: "task",
          patch: { checklist: d.task("task")!.checklist.map((item) => ({ ...item, done })) },
        },
        env,
      );
      expect(d.task("task")!.checklist).toEqual([{ ...initial[0], done }]);
    }
    applyOp(d, { kind: "setStatus", ids: ["task"], status: "done" }, env);
    expect(d.task("task")!.checklist).toEqual(initial);
    expect(d.task("task")!.completedAt).toBe(env.now);
  });

  it("clears only the date and retains it in the undo snapshot", () => {
    const before = [{ id: "s_review", text: "Review", done: true, date: "2026-10-14" }];
    const after = [{ id: "s_review", text: "Review", done: true }];
    const d = new Draft([task(before)]);
    applyOp(d, { kind: "updateTask", id: "task", patch: { checklist: after } }, env);
    expect(d.task("task")!.checklist).toEqual(after);
    expect(d.changes(env.now)[0]).toMatchObject({
      before: { checklist: before },
      after: { checklist: after },
    });
  });

  it.each(["2028-02-29", "2026-10-14", "0001-01-01", "9999-12-31"])(
    "accepts the calendar date %s",
    (date) => {
      const d = new Draft([task([])]);
      const checklist = [{ id: "s_review", text: "Review", done: false, date }];
      applyOp(d, { kind: "updateTask", id: "task", patch: { checklist } }, env);
      expect(d.task("task")!.checklist).toEqual(checklist);
    },
  );

  it.each([
    "",
    "tomorrow",
    "2026-1-14",
    "2026-10-14T00:00:00Z",
    "2026-02-29",
    "2026-04-31",
    "2026-13-01",
    "0000-01-01",
  ])("rejects %j before changing the draft", (date) => {
    const d = new Draft([task([{ id: "s_existing", text: "Existing", done: true }])]);
    expect(() =>
      applyOp(
        d,
        {
          kind: "updateTask",
          id: "task",
          patch: {
            title: "Changed",
            checklist: [{ id: "s_review", text: "Review", done: false, date }],
          },
        },
        env,
      ),
    ).toThrow("Subtask dates must be valid dates in YYYY-MM-DD format");
    expect(d.changes(env.now)).toEqual([]);
  });
});
