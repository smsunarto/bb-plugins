// Ported from yoji (https://github.com/firecrawl/yoji) at 62f6881, src/shared/tasksModel.test.ts.
// Copyright 2026 Firecrawl. Licensed under the Apache License 2.0; see LICENSE and NOTICE.
// Changed for bb; PORTING.md says how.
import { describe, expect, it } from "vitest";
import { Model } from "./model";
import { DEFAULT_TAGS, type Status, type Task } from "./types";
import {
  allHidden,
  flatRows,
  groups,
  hiddenStatuses,
  listRows,
  movedSubtask,
  subtaskProgress,
  subtaskStatus,
  toggledSubtask,
  visibleTasks,
  withSubtaskStatus,
} from "./tasksModel";

const now = Date.now();
const T = (num: number, f: Partial<Task> = {}): Task => ({
  _id: "t" + num,
  _creationTime: 0,
  num,
  title: "Task " + num,
  notes: "",
  status: "todo",
  priority: 0,
  tags: [],
  length: 60,
  link: "",
  checklist: [],
  createdAt: num,
  updatedAt: num,
  ...f,
});
const tags = DEFAULT_TAGS.map((t, i) => ({ ...t, _id: "g" + i, _creationTime: 0 }));
const m = new Model({
  tasks: [
    T(1, { priority: 2, tags: ["brand"], title: "b" }),
    T(2, { priority: 1, title: "a" }),
    T(3, { status: "done", completedAt: now - 2 * 864e5 }),
    T(4, { status: "done", completedAt: now - 30 * 864e5 }),
    T(5, { status: "canceled" }),
    T(6, { status: "review", tags: ["website"] }),
  ],
  sessions: [],
  tags,
  nextNum: 7,
});
const view = {
  tag: null,
  group: "status" as const,
  order: "when" as const,
  hidden: [] as Status[],
  showEmpty: false,
};
const ids = (ts: Task[]) => ts.map((t) => t.num);

describe("task view options", () => {
  it("shows every status unless it is hidden, and lists hidden statuses that hold tasks", () => {
    expect(ids(visibleTasks(m, view))).toEqual([1, 2, 3, 4, 5, 6]);
    expect(ids(visibleTasks(m, { ...view, hidden: ["done"] }))).toEqual([1, 2, 5, 6]);
    expect(hiddenStatuses(m, { ...view, hidden: ["done", "backlog"] })).toEqual([
      { status: "done", name: "Done", n: 2 },
    ]);
  });

  it("says when every task here sits in a hidden status", () => {
    const every: Status[] = ["todo", "review", "done", "canceled"];
    expect(allHidden(m, { ...view, hidden: every })).toBe(true);
    expect(groups(m, { ...view, hidden: every })).toEqual([]);
    expect(allHidden(m, { ...view, hidden: ["done", "canceled"] })).toBe(false);
    expect(allHidden(m, { ...view, tag: "website", hidden: ["review"] })).toBe(true);
    expect(allHidden(m, { ...view, tag: "nothing", hidden: every })).toBe(false);
  });

  it("groups by priority with urgent first and drop targets for each group", () => {
    const gs = groups(m, { ...view, group: "priority" });
    expect(gs.map((g) => [g.name, ids(g.items)])).toEqual([
      ["Urgent", [2]],
      ["High", [1]],
      ["No priority", [6]],
      ["Done", [3, 4]],
      ["Canceled", [5]],
    ]);
    expect(gs[0].target).toEqual({ priority: 1 });
  });

  it("groups by first tag, keeps empty groups when asked, and orders by title", () => {
    const gs = groups(m, { ...view, group: "tag", order: "title", showEmpty: true });
    expect(gs.map((g) => g.name)).toEqual([
      "website",
      "brand",
      "social",
      "docs",
      "No tag",
      "Done",
      "Canceled",
    ]);
    expect(ids(gs[4].items)).toEqual([2]);
    expect(gs[4].target).toEqual({ tag: null });
  });

  it("drops the group of a hidden status, even with empty groups shown", () => {
    expect(groups(m, view).map((g) => g.key)).toContain("s-canceled");
    expect(
      groups(m, { ...view, hidden: ["canceled"], showEmpty: true }).map((g) => g.key),
    ).not.toContain("s-canceled");
    expect(
      groups(m, { ...view, group: "priority", hidden: ["done"], showEmpty: true }).map(
        (g) => g.key,
      ),
    ).not.toContain("done");
  });

  it("puts every task in one group with no grouping, and board ignores collapsed groups for J/K", () => {
    expect(
      groups(m, { ...view, group: "none", order: "priority" }).map((g) => ids(g.items)),
    ).toEqual([[2, 1, 6], [3, 4], [5]]);
    const collapsed = { "s-todo": true };
    expect(flatRows(m, { ...view, collapsed, layout: "list" })).not.toContain("t1");
    expect(flatRows(m, { ...view, collapsed, layout: "board" })).toContain("t1");
  });
});

describe("projects", () => {
  const pm = new Model({
    tasks: [T(1, { project: "p1" }), T(2, { project: "p2" }), T(3), T(4, { project: "gone" })],
    sessions: [],
    tags,
    projects: [
      { _id: "p1", _creationTime: 0, name: "Site", color: "c", order: 0, createdAt: 0 },
      { _id: "p2", _creationTime: 0, name: "Brand", color: "c", order: 1, createdAt: 0 },
    ],
    nextNum: 5,
  });
  it("scopes the view to one project", () => {
    expect(ids(visibleTasks(pm, { ...view, project: "p1" }))).toEqual([1]);
  });
  it("groups by project, with missing projects under No project", () => {
    expect(
      groups(pm, { ...view, project: null, group: "project" }).map((g) => [g.name, ids(g.items)]),
    ).toEqual([
      ["Site", [1]],
      ["Brand", [2]],
      ["No project", [3, 4]],
    ]);
  });
  it("filters by project, where an empty id means no project", () => {
    const filters = { status: [], prio: [], tags: [], projects: ["p2", ""], date: [] };
    expect(ids(visibleTasks(pm, { ...view, filters })).sort()).toEqual([2, 3, 4]);
  });
});

describe("subtasks", () => {
  it("counts done subtasks and the share of the ring to fill", () => {
    expect(subtaskProgress([])).toEqual({ done: 0, total: 0, ratio: 0 });
    expect(
      subtaskProgress([{ done: true }, { done: false }, { done: true }, { done: true }]),
    ).toEqual({ done: 3, total: 4, ratio: 0.75 });
    expect(subtaskProgress([{ done: true }, { done: true }]).ratio).toBe(1);
  });

  it("gives subtasks a status: Done and Canceled finish them, ticking resets to Todo or Done", () => {
    const it0 = { text: "Draft", done: false };
    expect(subtaskStatus(it0)).toBe("todo");
    expect(subtaskStatus({ done: true })).toBe("done");
    const prog = withSubtaskStatus(it0, "progress");
    expect(prog).toEqual({ text: "Draft", done: false, status: "progress" });
    expect(subtaskStatus(prog)).toBe("progress");
    const canceled = withSubtaskStatus(prog, "canceled");
    expect(canceled.done).toBe(true);
    expect(subtaskStatus(canceled)).toBe("canceled");
    expect(toggledSubtask(prog)).toEqual({ text: "Draft", done: true });
    expect(toggledSubtask(canceled)).toEqual({ text: "Draft", done: false });
  });

  it("moves a subtask to a slot counted before the move", () => {
    expect(movedSubtask(["a", "b", "c", "d"], 3, 0)).toEqual(["d", "a", "b", "c"]);
    expect(movedSubtask(["a", "b", "c", "d"], 0, 4)).toEqual(["b", "c", "d", "a"]);
    expect(movedSubtask(["a", "b", "c", "d"], 1, 3)).toEqual(["a", "c", "b", "d"]);
  });

  it("keeps J/K on tasks: nested subtask rows are not stops", () => {
    const nested = new Model({
      tasks: [
        T(1, {
          checklist: [
            { text: "Draft", done: false },
            { text: "Ship", done: true, date: "2026-10-14" },
          ],
        }),
        T(2),
      ],
      sessions: [],
      tags,
      nextNum: 3,
    });
    expect(flatRows(nested, { ...view, collapsed: {}, layout: "list" })).toEqual(["t1", "t2"]);
  });

  it("lists subtask rows after their task for ⇧-click ranges, unless subtasks are hidden or the task is folded", () => {
    const nested = new Model({
      tasks: [
        T(1, {
          checklist: [
            { id: "s_draft", text: "Draft", done: false },
            { id: "s_ship", text: "Ship", done: true },
          ],
        }),
        T(2, { checklist: [{ id: "s_review", text: "Review", done: false }] }),
      ],
      sessions: [],
      tags,
      nextNum: 3,
    });
    const v = { ...view, collapsed: {}, layout: "list" as const, showSubtasks: true, folded: {} };
    expect(listRows(nested, v)).toEqual(["t1", "t1:s_draft", "t1:s_ship", "t2", "t2:s_review"]);
    expect(listRows(nested, { ...v, folded: { t1: true } })).toEqual(["t1", "t2", "t2:s_review"]);
    expect(listRows(nested, { ...v, showSubtasks: false })).toEqual(["t1", "t2"]);
    expect(listRows(nested, { ...v, layout: "board" })).toEqual(["t1", "t2"]);
  });
});
